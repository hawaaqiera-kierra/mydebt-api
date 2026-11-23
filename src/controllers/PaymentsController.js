const express = require('express');
const { pool } = require('../config/db');
const {
  toDebtorId,
  serverError,
  isDateString,
  toAmount,
  isValidProvider,
  dueDateInMonth,
  formatDate,
  parseLocalDate,
  firstDueDateFor,
  countElapsedInstallments,
  syncScheduledPayment,
  currentMonthDebtFor,
  totalMonthlyDebtFor,
  calculateDTI,
  calculatePaymentPriority,
  currentMonthPaidTotalFor,
  incomeAfterExpensesFor,
  round2,
  PTPTN_DURATIONS,
  MONTHLY_DURATIONS,
  DEBT_POLICIES,
  BNPL_PROVIDERS,
  DEFAULT_POLICY,
  policyFor,
  policyForDebt,
  durationOptionsFor,
  isDurationAllowed,
  rateForPlan,
  addMonths,
  freeOptionForDebt,
  bnplPolicyValues,
  calculateLateCharge,
  debtNumbersError,
} = require('../services/domain');

const router = express.Router();

router.post('/debts/:id/payments', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    if (!Number.isInteger(debtId) || debtId <= 0) return res.status(400).json({ error: 'Invalid debt.' });

    const amount = toAmount(req.body.amount);
    const paymentDate = req.body.paymentDate ? String(req.body.paymentDate) : formatDate(new Date());
    const paymentStatus = req.body.paymentStatus ? String(req.body.paymentStatus) : 'completed';
    const paymentTime = req.body.paymentTime ? String(req.body.paymentTime) : new Date().toTimeString().slice(0, 8);

    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0.' });
    if (paymentStatus !== 'completed') {
      return res.status(400).json({ error: 'Only completed payments can be logged.' });
    }
    if (!isDateString(paymentDate)) return res.status(400).json({ error: 'Payment date must be a valid date (YYYY-MM-DD).' });
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(paymentTime)) {
      return res.status(400).json({ error: 'Payment time must be a valid time (HH:MM or HH:MM:SS).' });
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (parseLocalDate(paymentDate) > today) {
      return res.status(400).json({ error: 'Payment date cannot be in the future.' });
    }

    await connection.beginTransaction();
    const [rows] = await connection.query(
      'SELECT * FROM debts WHERE debtID = ? AND debtorID = ? AND status = ? FOR UPDATE',
      [debtId, debtorId, 'active']
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Debt not found.' });
    }
    const debt = rows[0];
    // Add the inherited type/provider fields needed for the late-fee policy.
    const [typeRows] = await connection.query(
      'SELECT debtType, bnplType, lateCharge FROM debt_details WHERE debtID = ? LIMIT 1',
      [debtId]
    );
    Object.assign(debt, typeRows[0] || {});
    const currentRemaining = Number(debt.remainingAmount);
    if (amount > currentRemaining + 0.001) {
      await connection.rollback();
      return res.status(400).json({ error: 'Amount exceeds remaining balance.' });
    }

    // A debt can only be logged once per calendar month. Pending/overdue rows
    // are scheduled by the backend and become completed when the user pays.
    const [completedPayment] = await connection.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ?
          AND paymentStatus = 'completed'
          AND YEAR(paymentDate) = YEAR(?)
          AND MONTH(paymentDate) = MONTH(?)
        LIMIT 1`,
      [debtId, paymentDate, paymentDate]
    );
    if (completedPayment.length) {
      await connection.rollback();
      return res.status(409).json({
        error: 'A payment has already been logged for this debt this month.',
        code: 'PAYMENT_ALREADY_LOGGED',
      });
    }

    const [scheduledPayment] = await connection.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ?
          AND paymentStatus IN ('pending', 'overdue')
        ORDER BY scheduledDate ASC, paymentID ASC
        LIMIT 1`,
      [debtId]
    );

    const preview = calculateLateCharge(debt, { amount, paymentDate });
    const late = preview.isLate;
    const penalty = late ? preview.lateFee : 0;
    const totalAmount = round2(amount + penalty);

    let paymentId;
    if (scheduledPayment.length) {
      await connection.query(
        `UPDATE payments
            SET amount = ?, paymentDate = ?, paymentTime = ?, paymentStatus = 'completed'
          WHERE paymentID = ?`,
        [totalAmount, paymentDate, paymentTime, scheduledPayment[0].paymentID]
      );
      paymentId = scheduledPayment[0].paymentID;
    } else {
      const [result] = await connection.query(
        'INSERT INTO payments (debtID, amount, paymentDate, paymentTime, paymentStatus) VALUES (?, ?, ?, ?, ?)',
        [debtId, totalAmount, paymentDate, paymentTime, paymentStatus]
      );
      paymentId = result.insertId;
    }
    const remaining = Math.max(0, Math.round((currentRemaining - amount) * 100) / 100);
    const status = remaining <= 0 ? 'paid' : 'active';
    await connection.query('UPDATE debts SET remainingAmount = ?, status = ? WHERE debtID = ?', [remaining, status, debtId]);
    await connection.commit();

    const [history] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtId]
    );
    const chargeRate = Math.round((Number(debt.interestRate) / 100) * 10000) / 10000;

    res.json({
      ok: true,
      debt: {
        ...debt,
        remainingAmount: remaining,
        status,
        latePreview: calculateLateCharge({ ...debt, remainingAmount: remaining, status }),
      },
      history,
      payment: {
        paymentID: paymentId,
        debtID: debtId,
        amount: totalAmount,
        baseAmount: amount,
        lateFee: penalty,
        paymentDate,
        paymentTime,
        paymentStatus,
      },
      late,
      chargeRate,
      penalty,
      totalAmount,
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
});

router.get('/debts/:id/payments', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM debts WHERE debtID = ? AND debtorID = ?', [debtId, debtorId]);
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const [history] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtId]
    );
    res.json({ history });
  } catch (err) {
    serverError(res, err);
  }
});


module.exports = router;
