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

const getDebtPoliciesHandler = (req, res) => {
  const providers = BNPL_PROVIDERS.map((name) => ({
    name,
    ...DEBT_POLICIES[name],
  }));
  res.json({
    ptptn: { name: 'PTPTN', ...DEBT_POLICIES.PTPTN },
    bnplProviders: providers,
    reminderOptions: [3, 7],
  });
};

router.get('/debt-policies', getDebtPoliciesHandler);

/**
 * Create a debt.
 * Rules enforced here:
 * - profile must have income + expenses (PROFILE_INCOMPLETE otherwise);
 * - debt name must be unique per user;
 * - rate is chosen from the backend policy, not the request.
 */
router.post('/debts', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

    const [profile] = await connection.query(
      'SELECT monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorId]
    );
    if (!profile.length) return res.status(404).json({ error: 'Account not found.' });
    if (profile[0].monthlyIncome === null || profile[0].monthlyExpenses === null) {
      return res.status(409).json({
        error: 'Please complete your profile with your monthly income and expenses before adding a debt.',
        code: 'PROFILE_INCOMPLETE',
      });
    }

    const name = String(req.body.debtName || '').trim();
    const debtType = ['PTPTN', 'BNPL'].includes(req.body.debtType) ? req.body.debtType : 'BNPL';
    const bnplType = req.body.bnplType ? String(req.body.bnplType) : (debtType === 'BNPL' ? 'SPayLater' : null);
    const principalAmount = toAmount(req.body.principalAmount);
    const initialRemaining = req.body.remainingAmount === undefined ? principalAmount : toAmount(req.body.remainingAmount);
    let monthlyInstallment =
      req.body.monthlyInstallment === undefined || req.body.monthlyInstallment === ''
        ? null
        : toAmount(req.body.monthlyInstallment);
    const startDate = req.body.startDate ? String(req.body.startDate) : null;
    const dueDate = Number(req.body.dueDate);
    const installmentDuration = Number(req.body.installmentDuration);
    const reminderDaysBefore = Number(req.body.reminderDaysBefore ?? 3);
    const notes = req.body.notes ? String(req.body.notes) : null;
    const institutionName = req.body.institutionName ? String(req.body.institutionName) : null;
    const studyLevel = req.body.studyLevel ? String(req.body.studyLevel) : null;
    const studyEndDate = req.body.studyEndDate ? String(req.body.studyEndDate) : null;

    if (!name) return res.status(400).json({ error: 'Please enter a debt name.' });
    if (name.length > 100) return res.status(400).json({ error: 'Debt name must be 100 characters or fewer.' });
    if (!Number.isFinite(principalAmount) || principalAmount <= 0) return res.status(400).json({ error: 'Principal must be greater than 0.' });
    if (!Number.isFinite(initialRemaining) || initialRemaining <= 0) return res.status(400).json({ error: 'Remaining amount must be greater than 0.' });
    if (!Number.isInteger(dueDate) || dueDate < 1 || dueDate > 31) return res.status(400).json({ error: 'Due date must be between 1 and 31.' });
    if (!Number.isInteger(installmentDuration) || installmentDuration < 1 || installmentDuration > 600) {
      return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
    }
    if (!isDurationAllowed(debtType, bnplType, installmentDuration)) {
      const options = durationOptionsFor(debtType, bnplType) || [];
      return res.status(400).json({
        error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : bnplType}.`,
        code: 'INVALID_DURATION',
        allowedDurations: options,
      });
    }
    if (!Number.isInteger(reminderDaysBefore) || reminderDaysBefore < 0 || reminderDaysBefore > 14) {
      return res.status(400).json({ error: 'Reminder days must be between 0 and 14.' });
    }
    if (!startDate) return res.status(400).json({ error: 'Please choose a start date.' });
    if (!isDateString(startDate)) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
    const start = parseLocalDate(startDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (!start) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
    if (start > today) {
      return res.status(400).json({
        error: 'Start date cannot be tomorrow or in the future.',
        code: 'START_DATE_FUTURE',
      });
    }
    if (notes && notes.length > 255) return res.status(400).json({ error: 'Notes must be 255 characters or fewer.' });
    if (debtType === 'PTPTN') {
      if (!institutionName) return res.status(400).json({ error: 'Please enter the institution name for PTPTN.' });
      if (!studyLevel) return res.status(400).json({ error: 'Please enter the study level for PTPTN.' });
      if (!studyEndDate || !isDateString(studyEndDate)) {
        return res.status(400).json({ error: 'Please enter a valid PTPTN study end date.' });
      }
      if (institutionName.length > 120) return res.status(400).json({ error: 'Institution name must be 120 characters or fewer.' });
      if (studyLevel.length > 60) return res.status(400).json({ error: 'Study level must be 60 characters or fewer.' });
    }
    if (debtType === 'BNPL' && !isValidProvider(bnplType)) return res.status(400).json({ error: 'Please choose a valid BNPL provider.' });

    const policy = policyFor(debtType, bnplType);
    if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    const interestRate = rateForPlan(debtType, bnplType, installmentDuration);

    // If the client leaves the monthly payment blank, the backend calculates
    // it from the principal, duration and provider interest rate.
    if (monthlyInstallment === null) {
      const totalWithInterest = principalAmount * (1 + (interestRate / 100) * (installmentDuration / 12));
      monthlyInstallment = round2(totalWithInterest / installmentDuration);
    }
    if (!Number.isFinite(monthlyInstallment) || monthlyInstallment <= 0) {
      return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
    }

    const numbersError = debtNumbersError(principalAmount, monthlyInstallment, installmentDuration, interestRate);
    if (numbersError) {
      return res.status(400).json({ error: numbersError, code: 'INVALID_DEBT_NUMBERS' });
    }

    // If the debt started in the past, instalments that were already due are
    // treated as paid and deducted from the outstanding balance.
    const elapsedInstallments = countElapsedInstallments(start, dueDate, installmentDuration, today);
    if (elapsedInstallments >= installmentDuration) {
      return res.status(400).json({
        error: 'This debt would already be fully paid based on its start date and duration.',
        code: 'DEBT_ALREADY_PAID',
      });
    }
    const deductedAmount = round2(elapsedInstallments * monthlyInstallment);
    const remainingAmount = round2(Math.max(0, initialRemaining - deductedAmount));
    if (remainingAmount <= 0) {
      return res.status(400).json({
        error: 'This debt would already be fully paid based on its start date and monthly payment.',
        code: 'DEBT_ALREADY_PAID',
      });
    }

    const [duplicates] = await connection.query(
      'SELECT debtID FROM debts WHERE debtorID = ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)',
      [debtorId, 'deleted', name]
    );
    if (duplicates.length) {
      return res.status(409).json({ error: 'You already have a debt with this name. Choose a different name.' });
    }

    await connection.beginTransaction();
    // debtType and bnplType live in the subtype tables, not in debts.
    const [result] = await connection.query(
      `INSERT INTO debts (debtorID, debtName, principalAmount, remainingAmount, interestRate, monthlyInstallment, startDate, dueDate, reminderDaysBefore, installmentDuration, notes, status, penalty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [debtorId, name, principalAmount, remainingAmount, interestRate, monthlyInstallment, startDate, dueDate, reminderDaysBefore, installmentDuration, notes, policy.penalty || '']
    );
    const debtId = result.insertId;
    if (debtType === 'BNPL') {
      const lateValues = bnplPolicyValues(bnplType);
      await connection.query(
        'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
        [debtId, bnplType, lateValues.lateCharge]
      );
    } else {
      await connection.query(
        'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
        [debtId, institutionName, studyLevel, studyEndDate]
      );
    }
    await connection.commit();
    await syncScheduledPayment(debtorId);
    const [rows] = await pool.query('SELECT * FROM debt_details WHERE debtID = ?', [debtId]);
    const debt = rows[0];
    res.status(201).json({
      debt: { ...debt, freeOption: freeOptionForDebt(debt) },
      elapsedInstallments,
      deductedAmount,
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
});

router.get('/debts', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    await syncScheduledPayment(debtorId);
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorId, 'deleted']
    );
    const now = new Date();
    const monthKey = (date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const currentKey = monthKey(now);
    const previousKey = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const [paymentRows] = await pool.query(
      `SELECT p.debtID, p.paymentStatus, p.paymentDate,
              DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') AS monthKey
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND COALESCE(p.paymentDate, p.scheduledDate) IS NOT NULL
          AND DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') IN (?, ?)`,
      [debtorId, currentKey, previousKey]
    );
    const statusPriority = { completed: 3, overdue: 2, pending: 1 };
    const statusByMonth = new Map();
    const paymentDatesByMonth = new Map();
    for (const payment of paymentRows) {
      const months = statusByMonth.get(payment.debtID) || {};
      const previous = months[payment.monthKey];
      if (!previous || statusPriority[payment.paymentStatus] > statusPriority[previous]) {
        months[payment.monthKey] = payment.paymentStatus;
      }
      statusByMonth.set(payment.debtID, months);
      if (payment.paymentStatus === 'completed' && payment.paymentDate) {
        const dates = paymentDatesByMonth.get(payment.debtID) || {};
        dates[payment.monthKey] = payment.paymentDate;
        paymentDatesByMonth.set(payment.debtID, dates);
      }
    }
    res.json({
      debts: rows.map((debt) => {
        const months = statusByMonth.get(debt.debtID) || {};
        return {
          ...debt,
          currentPaymentStatus: months[currentKey] ?? null,
          paymentStatusByMonth: months,
          paymentDatesByMonth: paymentDatesByMonth.get(debt.debtID) || {},
          latePreview: calculateLateCharge(debt),
          freeOption: freeOptionForDebt(debt),
        };
      }),
    });
  } catch (err) {
    serverError(res, err);
  }
});

router.get('/debts/:id', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtID = ? AND debtorID = ? AND status <> ? ORDER BY debtID DESC LIMIT 1',
      [req.params.id, debtorId, 'deleted']
    );
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const debt = rows[0];
    res.json({
      debt: {
        ...debt,
        latePreview: calculateLateCharge(debt),
        freeOption: freeOptionForDebt(debt),
      },
    });
  } catch (err) {
    serverError(res, err);
  }
});

const updateDebt = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    if (!Number.isInteger(debtId) || debtId <= 0) return res.status(400).json({ error: 'Invalid debt.' });

    const [rows] = await connection.query(
      'SELECT * FROM debt_details WHERE debtID = ? AND debtorID = ? AND status <> ?',
      [debtId, debtorId, 'deleted']
    );
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const current = rows[0];
    if (current.status === 'paid') {
      return res.status(400).json({ error: 'Paid-off debts cannot be updated.' });
    }

    const sets = [];
    const vals = [];
    const provided = (key) => req.body[key] !== undefined && req.body[key] !== null && req.body[key] !== '';

    // The type is derived from the subtype tables; it is never stored in debts.
    let debtType = current.debtType;
    if (provided('debtType')) {
      if (!['PTPTN', 'BNPL'].includes(req.body.debtType)) {
        return res.status(400).json({ error: 'Debt type must be PTPTN or BNPL.' });
      }
      debtType = req.body.debtType;
    }

    if (provided('debtName')) {
      const name = String(req.body.debtName).trim();
      if (!name) return res.status(400).json({ error: 'Please enter a debt name.' });
      if (name.length > 100) return res.status(400).json({ error: 'Debt name must be 100 characters or fewer.' });
      const [duplicates] = await connection.query(
        'SELECT debtID FROM debts WHERE debtorID = ? AND debtID <> ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)',
        [debtorId, debtId, 'deleted', name]
      );
      if (duplicates.length) {
        return res.status(409).json({ error: 'You already have a debt with this name. Choose a different name.' });
      }
      sets.push('debtName = ?');
      vals.push(name);
    }
    if (provided('principalAmount')) {
      const amount = toAmount(req.body.principalAmount);
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Principal must be greater than 0.' });
      sets.push('principalAmount = ?');
      vals.push(amount);
    }
    if (provided('remainingAmount')) {
      const amount = toAmount(req.body.remainingAmount);
      if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'Remaining amount cannot be negative.' });
      sets.push('remainingAmount = ?');
      vals.push(amount);
    }
    if (provided('monthlyInstallment')) {
      const amount = toAmount(req.body.monthlyInstallment);
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
      sets.push('monthlyInstallment = ?');
      vals.push(amount);
    }
    if (provided('startDate')) {
      const startDate = String(req.body.startDate);
      if (!isDateString(startDate)) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
      sets.push('startDate = ?');
      vals.push(startDate);
    }
    if (provided('dueDate')) {
      const dueDate = Number(req.body.dueDate);
      if (!Number.isInteger(dueDate) || dueDate < 1 || dueDate > 31) return res.status(400).json({ error: 'Due date must be between 1 and 31.' });
      sets.push('dueDate = ?');
      vals.push(dueDate);
    }
    if (provided('reminderDaysBefore')) {
      const days = Number(req.body.reminderDaysBefore);
      if (!Number.isInteger(days) || days < 0 || days > 14) return res.status(400).json({ error: 'Reminder days must be between 0 and 14.' });
      sets.push('reminderDaysBefore = ?');
      vals.push(days);
    }
    if (provided('installmentDuration')) {
      const months = Number(req.body.installmentDuration);
      if (!Number.isInteger(months) || months < 1 || months > 600) {
        return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
      }
      const provider = provided('bnplType') ? String(req.body.bnplType) : current.bnplType;
      if (!isDurationAllowed(debtType, provider, months)) {
        return res.status(400).json({
          error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : provider}.`,
          code: 'INVALID_DURATION',
        });
      }
      sets.push('installmentDuration = ?');
      vals.push(months);
    }
    if (req.body.notes !== undefined) {
      const notes = req.body.notes ? String(req.body.notes) : null;
      if (notes && notes.length > 255) return res.status(400).json({ error: 'Notes must be 255 characters or fewer.' });
      sets.push('notes = ?');
      vals.push(notes);
    }

    // Work out the subtype rows before opening the transaction so validation
    // failures never leave a transaction hanging.
    let subtype;
    if (debtType === 'BNPL') {
      const provider = provided('bnplType') ? String(req.body.bnplType) : current.bnplType || 'SPayLater';
      if (!isValidProvider(provider)) return res.status(400).json({ error: 'Please choose a valid BNPL provider.' });
      subtype = {
        type: 'BNPL',
        provider,
        lateCharge: bnplPolicyValues(provider).lateCharge,
      };
    } else {
      const [existing] = await connection.query('SELECT * FROM debt_ptptn WHERE debtID = ? LIMIT 1', [debtId]);
      const institutionName = provided('institutionName')
        ? String(req.body.institutionName).trim()
        : existing[0]?.institutionName || '';
      const studyLevel = provided('studyLevel')
        ? String(req.body.studyLevel).trim()
        : existing[0]?.studyLevel || '';
      const studyEndDate = existing[0]?.studyEndDate || null;
      if (!institutionName) return res.status(400).json({ error: 'Please enter the institution name for PTPTN.' });
      if (!studyLevel) return res.status(400).json({ error: 'Please enter the study level for PTPTN.' });
      if (institutionName.length > 120) return res.status(400).json({ error: 'Institution name must be 120 characters or fewer.' });
      if (studyLevel.length > 60) return res.status(400).json({ error: 'Study level must be 60 characters or fewer.' });
      subtype = { type: 'PTPTN', institutionName, studyLevel, studyEndDate };
    }

    const effectivePrincipal = provided('principalAmount') ? toAmount(req.body.principalAmount) : Number(current.principalAmount);
    let effectiveMonthly = provided('monthlyInstallment') ? toAmount(req.body.monthlyInstallment) : Number(current.monthlyInstallment);
    const effectiveDuration = provided('installmentDuration')
      ? Number(req.body.installmentDuration)
      : Number(current.installmentDuration);

    const policy = subtype.type === 'BNPL'
      ? policyFor('BNPL', subtype.provider)
      : DEBT_POLICIES.PTPTN;
    if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    if (!isDurationAllowed(subtype.type, subtype.type === 'BNPL' ? subtype.provider : null, effectiveDuration)) {
      return res.status(400).json({
        error: `This installment duration is not available for ${subtype.type === 'PTPTN' ? 'PTPTN' : subtype.provider}.`,
        code: 'INVALID_DURATION',
      });
    }
    const planRate = rateForPlan(
      subtype.type,
      subtype.type === 'BNPL' ? subtype.provider : null,
      effectiveDuration
    );
    if (planRate === null) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    sets.push('interestRate = ?');
    vals.push(planRate);
    sets.push('penalty = ?');
    vals.push(policy.penalty || '');

    if (!provided('monthlyInstallment') && (provided('principalAmount') || provided('installmentDuration'))) {
      const totalWithInterest = effectivePrincipal * (1 + (planRate / 100) * (effectiveDuration / 12));
      effectiveMonthly = round2(totalWithInterest / effectiveDuration);
      sets.push('monthlyInstallment = ?');
      vals.push(effectiveMonthly);
    }
    const numbersError = debtNumbersError(effectivePrincipal, effectiveMonthly, effectiveDuration, planRate);
    if (numbersError) {
      return res.status(400).json({ error: numbersError, code: 'INVALID_DEBT_NUMBERS' });
    }

    if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });

    await connection.beginTransaction();
    // Keep the subtype tables in sync without replacing rows unnecessarily.
    // This preserves the subtype row when the debt type does not change.
    if (subtype.type === 'BNPL') {
      await connection.query('DELETE FROM debt_ptptn WHERE debtID = ?', [debtId]);
      const [bnplRows] = await connection.query('SELECT debtID FROM debt_bnpl WHERE debtID = ? LIMIT 1', [debtId]);
      if (bnplRows.length) {
        await connection.query(
          'UPDATE debt_bnpl SET bnplType = ?, lateCharge = ? WHERE debtID = ?',
          [subtype.provider, subtype.lateCharge, debtId]
        );
      } else {
        await connection.query(
          'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
          [debtId, subtype.provider, subtype.lateCharge]
        );
      }
    } else {
      await connection.query('DELETE FROM debt_bnpl WHERE debtID = ?', [debtId]);
      const [ptptnRows] = await connection.query('SELECT debtID FROM debt_ptptn WHERE debtID = ? LIMIT 1', [debtId]);
      if (ptptnRows.length) {
        await connection.query(
          'UPDATE debt_ptptn SET institutionName = ?, studyLevel = ? WHERE debtID = ?',
          [subtype.institutionName, subtype.studyLevel, debtId]
        );
      } else {
        await connection.query(
          'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
          [debtId, subtype.institutionName, subtype.studyLevel, subtype.studyEndDate]
        );
      }
    }

    await connection.query(`UPDATE debts SET ${sets.join(', ')} WHERE debtID = ?`, [...vals, debtId]);
    await connection.commit();
    await syncScheduledPayment(debtorId);

    const [updated] = await pool.query('SELECT * FROM debt_details WHERE debtID = ?', [debtId]);
    const debt = updated[0];
    res.json({
      debt: {
        ...debt,
        latePreview: calculateLateCharge(debt),
        freeOption: freeOptionForDebt(debt),
      },
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
};

// The mobile client uses POST for edits; PUT is kept for REST clients.
router.put('/debts/:id', updateDebt);
router.post('/debts/:id', updateDebt);

router.delete('/debts/:id', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM debts WHERE debtID = ? AND debtorID = ? AND status = ?', [debtId, debtorId, 'active']);
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const startDate = parseLocalDate(rows[0].startDate);
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const elapsedDays = startDate
      ? Math.floor((todayStart.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
      : Infinity;
    if (elapsedDays > 3) return res.status(400).json({ error: 'Debts can only be cancelled within 3 days of their start date.' });
    await pool.query('UPDATE debts SET status = ? WHERE debtID = ?', ['deleted', debtId]);
    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

/**
 * Log a payment.
 * One payment per debt per calendar month. The amount is applied to the
 * remaining balance and the late fee (if any) is calculated from policy.
 */

module.exports = router;
