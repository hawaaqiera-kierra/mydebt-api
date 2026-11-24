const express = require('express');
const { pool } = require('../config/db');
const PaymentsDAO = require('../repositories/PaymentsDAO');
const paymentsDAO = new PaymentsDAO();

const {
  toDebtorId,
  serverError,
  isDateString,
  toAmount,
  dueDateInMonth,
  formatDate,
  parseLocalDate,
  round2,
} = require('../utils/helpers');
const { calculateLateCharge } = require('../config/policies');
const { syncScheduledPayment } = require('../utils/scheduling');
const { syncDTI } = require('../utils/dti');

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

    // A paid-off debt leaves the monthly commitment, so refresh the ratio.
    await syncDTI(debtorId);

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
    const history = await paymentsDAO.getHistory(debtId);
    res.json({ history });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Reminders ----------

router.get('/reminders', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    await syncScheduledPayment(debtorId);
    const [debts] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status = ? ORDER BY dueDate ASC',
      [debtorId, 'active']
    );

    // Paid debts disappear immediately, even if the month is not over yet.
    const [paidRows] = await pool.query(
      `SELECT DISTINCT p.debtID
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ?
          AND MONTH(p.paymentDate) = ?`,
      [debtorId, today.getFullYear(), today.getMonth() + 1]
    );
    const paidThisMonth = new Set(paidRows.map((row) => row.debtID));

    // Reminder list rules:
    // - active debts only (paid/deleted debts are excluded above);
    // - unpaid this calendar month;
    // - only this month's upcoming or overdue due date, never previous months;
    // - debts that have not started yet are ignored.
    const reminders = debts
      .filter(d => !paidThisMonth.has(d.debtID))
      .map(d => {
        const dueDay = Number(d.dueDate);
        // Clamp to the last day of the month (e.g. due day 31 in February).
        const dueDate = dueDateInMonth(today.getFullYear(), today.getMonth(), dueDay);
        const startDate = parseLocalDate(d.startDate);
        const addedDate = parseLocalDate(d.created_at);
        const effectiveStart =
          startDate && addedDate
            ? startDate > addedDate ? startDate : addedDate
            : startDate || addedDate;
        if (effectiveStart && dueDate < effectiveStart) return null;

        const days = Math.round((dueDate - today) / 86400000);
        const overdue = days < 0;
        const dueSoon = days >= 0 && days <= Number(d.reminderDaysBefore ?? 3);
        return {
          ...d,
          next_due: formatDate(dueDate),
          days,
          overdue,
          due_soon: dueSoon,
          latePreview: calculateLateCharge(d),
        };
      })
      .filter(Boolean);
    res.json({ reminders });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Due-date calendar ----------

router.get('/calendar', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

    const now = new Date();
    const year = Number(req.query.year) || now.getFullYear();
    const month = Number(req.query.month) || now.getMonth() + 1;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Year must be between 2000 and 2100.' });
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Month must be between 1 and 12.' });
    }

    const daysInMonth = new Date(year, month, 0).getDate();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentMonthIndex = today.getFullYear() * 12 + today.getMonth();
    const [debts] = await pool.query(
      `SELECT debtID, debtName, debtType, bnplType, monthlyInstallment,
              remainingAmount, dueDate, reminderDaysBefore, startDate, created_at
         FROM debt_details
        WHERE debtorID = ? AND status = 'active'`,
      [debtorId]
    );
    const [payments] = await pool.query(
      `SELECT p.debtID, p.amount, p.paymentDate
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?`,
      [debtorId, year, month]
    );
    const [currentPayments] = await pool.query(
      `SELECT DISTINCT p.debtID
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?`,
      [debtorId, today.getFullYear(), today.getMonth() + 1]
    );

    const paid = new Set(payments.map((payment) => payment.debtID));
    const paidCurrentMonth = new Set(currentPayments.map((payment) => payment.debtID));

    const events = debts
      .map((debt) => {
        const day = Math.min(Number(debt.dueDate), daysInMonth);
        const dueDate = new Date(year, month - 1, day);
        const addedDate = parseLocalDate(debt.created_at);
        const startDate = parseLocalDate(debt.startDate);
        const effectiveStart =
          addedDate && startDate
            ? addedDate > startDate
              ? addedDate
              : startDate
            : addedDate || startDate;
        // Do not show a due date before the debt existed or before its start date.
        if (effectiveStart && dueDate < effectiveStart) return null;

        // Stop showing due dates once the remaining instalments are exhausted.
        const remaining = Number(debt.remainingAmount || 0);
        const monthly = Number(debt.monthlyInstallment || 0);
        const paymentsLeft = monthly > 0 ? Math.max(0, Math.ceil(remaining / monthly)) : 0;
        const startMonthIndex = effectiveStart
          ? effectiveStart.getFullYear() * 12 + effectiveStart.getMonth()
          : currentMonthIndex;
        let firstPaymentMonthIndex;
        if (paidCurrentMonth.has(debt.debtID)) {
          firstPaymentMonthIndex = currentMonthIndex + 1;
        } else if (startMonthIndex > currentMonthIndex) {
          const dueThisStartMonth = new Date(
            effectiveStart.getFullYear(),
            effectiveStart.getMonth(),
            Math.min(Number(debt.dueDate), new Date(effectiveStart.getFullYear(), effectiveStart.getMonth() + 1, 0).getDate())
          );
          firstPaymentMonthIndex =
            dueThisStartMonth < effectiveStart ? startMonthIndex + 1 : startMonthIndex;
        } else if (
          effectiveStart &&
          startMonthIndex === currentMonthIndex &&
          day < effectiveStart.getDate()
        ) {
          firstPaymentMonthIndex = currentMonthIndex + 1;
        } else {
          firstPaymentMonthIndex = currentMonthIndex;
        }
        const lastPaymentMonthIndex =
          paymentsLeft > 0 ? firstPaymentMonthIndex + paymentsLeft - 1 : -Infinity;
        const monthIndex = year * 12 + (month - 1);
        if (monthIndex > lastPaymentMonthIndex) return null;

        const isPaid = paid.has(debt.debtID);
        return {
          debtID: debt.debtID,
          debtName: debt.debtName,
          debtType: debt.debtType,
          bnplType: debt.bnplType,
          day,
          date: formatDate(dueDate),
          amount: Number(debt.monthlyInstallment || 0),
          remainingAmount: Number(debt.remainingAmount || 0),
          reminderDaysBefore: Number(debt.reminderDaysBefore || 3),
          paid: isPaid,
          overdue: !isPaid && dueDate < today,
        };
      })
      .filter((event) => event !== null)
      .sort((a, b) => a.day - b.day);

    const totalDue = events
      .filter((event) => !event.paid)
      .reduce((sum, event) => sum + event.amount, 0);

    res.json({
      year,
      month,
      daysInMonth,
      events,
      totalDue: round2(totalDue),
      paidTotal: round2(payments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)),
    });
  } catch (err) {
    serverError(res, err);
  }
});

module.exports = router;
