const express = require('express');
const DebtsDAO = require('../repositories/DebtsDAO');
const PaymentsDAO = require('../repositories/PaymentsDAO');
const DebtorDAO = require('../repositories/DebtorDAO');
const {
  toDebtorId,
  serverError,
  isDateString,
  todayInAppTimeZone,
  toAmount,
  formatDate,
  parseLocalDate,
  countElapsedInstallments,
  round2,
  addMonths,
  effectiveStartDate,
} = require('../utils/helpers');
const {
  DEBT_POLICIES,
  BNPL_PROVIDERS,
  policyFor,
  durationOptionsFor,
  isDurationAllowed,
  rateForPlan,
  isValidProvider,
  freeOptionForDebt,
  bnplPolicyValues,
  calculateLateCharge,
  debtNumbersError,
  spaylaterFreezeStatus,
  isFreezingProvider,
} = require('../config/policies');

/**
 * Debt balance and DTI band.
 * income > 0 -> debt / income * 100, otherwise 100 when debt exists, else 0.
 */
const calculateDTI = (monthlyIncome, totalMonthlyDebt) => {
  const income = Number(monthlyIncome || 0);
  const debt = Number(totalMonthlyDebt || 0);
  const dti = income > 0
    ? Math.round((debt / income) * 10000) / 100
    : debt > 0 ? 100 : 0;
  let level = 'Healthy';
  if (dti >= 50) level = 'High Risk';
  else if (dti > 35) level = 'Caution';
  return { dti, level };
};

/** Avalanche = highest rate first; snowball = smallest balance first. */
const calculatePaymentPriority = (debts) => {
  const avalanche = [...debts].sort(
    (a, b) =>
      Number(b.interestRate) - Number(a.interestRate) ||
      Number(a.remainingAmount) - Number(b.remainingAmount)
  );
  const snowball = [...debts].sort(
    (a, b) =>
      Number(a.remainingAmount) - Number(b.remainingAmount) ||
      Number(b.interestRate) - Number(a.interestRate)
  );
  return { avalanche, snowball };
};

/** Monthly instalment from principal, annual rate and duration.
 *  Rounded up to the next sen so the instalments always cover the principal
 *  (400 / 3 = 133.34, not 133.33 which totals 399.99). */
const monthlyInstalmentFor = (principal, annualRate, months) =>
  Math.ceil(((principal * (1 + (annualRate / 100) * (months / 12))) / months) * 100 - 1e-6) / 100;

/** Affordability band for a projected DTI. */
const verdictFor = (dti) => {
  if (dti >= 50) return { verdict: 'Not Recommended', tone: 'bad' };
  if (dti > 35) return { verdict: 'Caution', tone: 'warn' };
  return { verdict: 'Affordable', tone: 'ok' };
};

/**
 * Debt controller.
 * Parses and validates requests, applies debt policy and returns JSON.
 * Every SQL statement lives in the DAO classes.
 */
class DebtsController {
  #debts = new DebtsDAO();
  #payments = new PaymentsDAO();
  #debtors = new DebtorDAO();

  // ---------- Internal helpers ----------

  async #currentMonthDebt(debtorID) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const debts = await this.#debts.activeDebtSchedules(debtorID);
    const paidIds = await this.#payments.paidDebtIdsThisMonth(debtorID);
    const paid = new Set(paidIds);

    let total = 0;
    for (const debt of debts) {
      if (paid.has(debt.debtID)) continue;
      const dueDay = Math.min(Number(debt.dueDate || 1), daysInMonth);
      const dueDate = new Date(year, month, dueDay);
      const effectiveStart = effectiveStartDate(debt.startDate, debt.created_at);
      if (effectiveStart && dueDate < effectiveStart) continue;
      total += Number(debt.monthlyInstallment || 0);
    }
    return round2(total);
  }

  async #incomeAfterExpenses(debtorID, income, expenses) {
    const paidThisMonth = await this.#payments.totalPaymentsThisMonth(debtorID);
    const incomeAfterExpenses = Math.max(0, round2(Number(income) - Number(expenses)));
    const afterDebtPayments = Math.max(0, round2(incomeAfterExpenses - paidThisMonth));
    return { paidThisMonth, incomeAfterExpenses, afterDebtPayments };
  }

  async #refreshDTI(debtorID) {
    await this.#debtors.recalculateDTI(debtorID);
  }

  /**
   * SPayLater freeze status. It is derived on every call, never stored: once
   * the overdue instalment is paid, no overdue row is left, so the account
   * unfreezes and new SPayLater debts are allowed again.
   */
  async #spaylaterFreeze(debtorID, { sync = true } = {}) {
    if (sync) await this.#payments.syncScheduledPayments(debtorID);
    return spaylaterFreezeStatus(await this.#payments.overdueSpaylaterDebts(debtorID));
  }

  /** Adds the freeze flag the client shows on active SPayLater debts. */
  #withFreeze(debt, freeze) {
    const frozen = freeze.frozen && debt.status === 'active' && isFreezingProvider(debt.debtType, debt.bnplType);
    return { ...debt, frozen, frozenReason: frozen ? freeze.reason : null };
  }

  #frozenResponse(res, freeze) {
    return res.status(409).json({
      error: freeze.reason,
      code: 'SPAYLATER_FROZEN',
      overdueDebts: freeze.overdueDebts,
    });
  }

  spaylaterStatus = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      res.json(await this.#spaylaterFreeze(debtorId));
    } catch (err) {
      serverError(res, err);
    }
  };

  // ---------- HTTP handlers ----------

  policies = (req, res) => {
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

  /**
   * Create a debt.
   * Rules enforced here:
   * - profile must have income + expenses (PROFILE_INCOMPLETE otherwise);
   * - debt name must be unique per user;
   * - rate is chosen from the backend policy, not the request.
   */
  create = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.body.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

      const profile = await this.#debtors.findFinances(debtorId);
      if (!profile) return res.status(404).json({ error: 'Account not found.' });
      if (profile.monthlyIncome === null || profile.monthlyExpenses === null) {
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
      // Both are YYYY-MM-DD, so comparing the text compares the dates.
      const todayText = todayInAppTimeZone();
      if (startDate > todayText) {
        return res.status(400).json({
          error: 'Start date cannot be tomorrow or in the future.',
          code: 'START_DATE_FUTURE',
        });
      }
      const start = parseLocalDate(startDate);
      const today = parseLocalDate(todayText);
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
      if (isFreezingProvider(debtType, bnplType)) {
        const freeze = await this.#spaylaterFreeze(debtorId);
        if (freeze.frozen) return this.#frozenResponse(res, freeze);
      }

      const policy = policyFor(debtType, bnplType);
      if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
      const interestRate = rateForPlan(debtType, bnplType, installmentDuration);

      // If the client leaves the monthly payment blank, the backend calculates
      // it from the principal, duration and provider interest rate.
      if (monthlyInstallment === null) {
        monthlyInstallment = monthlyInstalmentFor(principalAmount, interestRate, installmentDuration);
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

      const duplicates = await this.#debts.findDuplicateName(debtorId, name);
      if (duplicates.length) {
        return res.status(409).json({ error: 'You already have a debt with this name. Choose a different name.' });
      }

      const subtype = debtType === 'BNPL'
        ? { type: 'BNPL', provider: bnplType, lateCharge: bnplPolicyValues(bnplType).lateCharge }
        : { type: 'PTPTN', institutionName, studyLevel, studyEndDate };

      const debtId = await this.#debts.createDebt(
        {
          debtorID: debtorId,
          debtName: name,
          principalAmount,
          remainingAmount,
          interestRate,
          monthlyInstallment,
          startDate,
          dueDate,
          reminderDaysBefore,
          installmentDuration,
          notes,
          penalty: policy.penalty || '',
        },
        subtype
      );

      await this.#payments.syncScheduledPayments(debtorId);
      // A new instalment changes the monthly commitment, so refresh the ratio.
      await this.#refreshDTI(debtorId);

      const debt = await this.#debts.viewDebt(debtorId, debtId);
      res.status(201).json({
        debt: { ...debt, freeOption: freeOptionForDebt(debt) },
        elapsedInstallments,
        deductedAmount,
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  list = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const freeze = await this.#spaylaterFreeze(debtorId);
      const rows = await this.#debts.findAllByDebtor(debtorId);

      const now = new Date();
      const monthKey = (date) =>
        `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const currentKey = monthKey(now);
      const previousKey = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));

      const paymentRows = await this.#payments.paymentMonthRows(debtorId, {
        current: currentKey,
        previous: previousKey,
      });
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
        spaylaterFreeze: freeze,
        debts: rows.map((debt) => {
          const months = statusByMonth.get(debt.debtID) || {};
          return {
            ...this.#withFreeze(debt, freeze),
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
  };

  show = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const debt = await this.#debts.viewDebt(debtorId, Number(req.params.id));
      if (!debt) return res.status(404).json({ error: 'Debt not found.' });
      const freeze = await this.#spaylaterFreeze(debtorId);
      res.json({
        debt: {
          ...this.#withFreeze(debt, freeze),
          latePreview: calculateLateCharge(debt),
          freeOption: freeOptionForDebt(debt),
        },
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  update = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.body.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const debtId = Number(req.params.id);
      if (!Number.isInteger(debtId) || debtId <= 0) return res.status(400).json({ error: 'Invalid debt.' });

      const current = await this.#debts.viewDebt(debtorId, debtId);
      if (!current) return res.status(404).json({ error: 'Debt not found.' });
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
        const duplicates = await this.#debts.findDuplicateName(debtorId, name, debtId);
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
        if (startDate > todayInAppTimeZone()) {
          return res.status(400).json({
            error: 'Start date cannot be tomorrow or in the future.',
            code: 'START_DATE_FUTURE',
          });
        }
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

      // Work out the subtype values before the write so validation failures
      // never leave a transaction open.
      let subtype;
      if (debtType === 'BNPL') {
        const provider = provided('bnplType') ? String(req.body.bnplType) : current.bnplType || 'SPayLater';
        if (!isValidProvider(provider)) return res.status(400).json({ error: 'Please choose a valid BNPL provider.' });
        // Switching another debt to SPayLater counts as adding SPayLater debt.
        if (isFreezingProvider('BNPL', provider) && !isFreezingProvider(current.debtType, current.bnplType)) {
          const freeze = await this.#spaylaterFreeze(debtorId);
          if (freeze.frozen) return this.#frozenResponse(res, freeze);
        }
        subtype = {
          type: 'BNPL',
          provider,
          lateCharge: bnplPolicyValues(provider).lateCharge,
        };
      } else {
        const existing = await this.#debts.findPtptn(debtId);
        const institutionName = provided('institutionName')
          ? String(req.body.institutionName).trim()
          : existing?.institutionName || '';
        const studyLevel = provided('studyLevel')
          ? String(req.body.studyLevel).trim()
          : existing?.studyLevel || '';
        const studyEndDate = existing?.studyEndDate || null;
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
        effectiveMonthly = monthlyInstalmentFor(effectivePrincipal, planRate, effectiveDuration);
        sets.push('monthlyInstallment = ?');
        vals.push(effectiveMonthly);
      }
      const numbersError = debtNumbersError(effectivePrincipal, effectiveMonthly, effectiveDuration, planRate);
      if (numbersError) {
        return res.status(400).json({ error: numbersError, code: 'INVALID_DEBT_NUMBERS' });
      }

      if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });

      await this.#debts.updateDebt(debtId, sets, vals, subtype);
      await this.#payments.syncScheduledPayments(debtorId);
      // Instalment changes move the ratio, so refresh it after the update.
      await this.#refreshDTI(debtorId);

      const debt = await this.#debts.viewDebt(debtorId, debtId);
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
  };

  cancel = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.body.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const debtId = Number(req.params.id);
      const debt = await this.#debts.findDebtRow(debtorId, debtId, 'active');
      if (!debt) return res.status(404).json({ error: 'Debt not found.' });
      const startDate = parseLocalDate(debt.startDate);
      const today = new Date();
      const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const elapsedDays = startDate
        ? Math.floor((todayStart.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
        : Infinity;
      if (elapsedDays > 3) {
        return res.status(400).json({ error: 'Debts can only be cancelled within 3 days of their start date.' });
      }
      await this.#debts.cancelDebt(debtorId, debtId);
      // The cancelled debt no longer counts towards the monthly commitment.
      await this.#refreshDTI(debtorId);
      res.json({ ok: true });
    } catch (err) {
      serverError(res, err);
    }
  };

  // ---------- Smart tools ----------

  affordability = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.body.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const amount = Number(req.body.amount);
      const rate = Number(req.body.rate || 0);
      const months = Number(req.body.months);
      const income = Number(req.body.monthlyIncome ?? 0);
      const expenses = Number(req.body.monthlyExpenses ?? 0);

      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0.' });
      if (!Number.isInteger(months) || months < 1) return res.status(400).json({ error: 'Months must be at least 1.' });

      const totalMonthlyDebt = await this.#debts.totalMonthlyDebtFor(debtorId);
      const remainingMonthlyDebt = await this.#currentMonthDebt(debtorId);
      const { afterDebtPayments } = await this.#incomeAfterExpenses(debtorId, income, expenses);
      const newInst = (amount * (1 + (rate / 100) * (months / 12))) / months;
      const currentMonthlyDebt = round2(totalMonthlyDebt);
      const newMonthlyPayment = round2(newInst);
      // Sum the amounts that are actually displayed, then round once. Do not
      // round a separately computed raw total, which can differ by a cent.
      const newTotalMonthlyDebt = round2(currentMonthlyDebt + newMonthlyPayment);
      const newDti = income > 0
        ? ((totalMonthlyDebt + newInst) / income) * 100
        : totalMonthlyDebt + newInst > 0 ? 100 : 0;
      const left = afterDebtPayments - remainingMonthlyDebt - newInst;
      const available = afterDebtPayments - remainingMonthlyDebt;

      const { verdict, tone } = verdictFor(newDti);

      res.json({
        verdict,
        tone,
        newDti: Math.round(newDti * 10) / 10,
        newInst: newMonthlyPayment,
        newTotalMonthlyDebt,
        left: Math.round(left * 100) / 100,
        available: Math.round(available * 100) / 100,
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  /**
   * Current DTI.
   *
   * DTI = total monthly debt payments / gross monthly income * 100.
   * Payments logged this month deliberately do NOT reduce the DTI.
   * Bands: <=35 Healthy, 36-49 Caution, >=50 High Risk.
   *
   * Reading the dashboard also refreshes debtor.dtiRatio.
   */
  dti = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const finances = await this.#debtors.findFinances(debtorId);
      const income = Number(finances?.monthlyIncome || 0);
      const expenses = Number(finances?.monthlyExpenses || 0);
      const totalMonthlyDebt = await this.#debts.totalMonthlyDebtFor(debtorId);
      const remainingMonthlyDebt = await this.#currentMonthDebt(debtorId);
      const { paidThisMonth, incomeAfterExpenses, afterDebtPayments } =
        await this.#incomeAfterExpenses(debtorId, income, expenses);
      const { dti, level } = calculateDTI(income, totalMonthlyDebt);
      const available = afterDebtPayments - remainingMonthlyDebt;
      await this.#refreshDTI(debtorId);
      res.json({
        dti,
        level,
        dtiRatio: dti,
        monthlyIncome: income,
        monthlyExpenses: expenses,
        paidThisMonth,
        incomeAfterExpenses,
        afterDebtPayments,
        disposable: incomeAfterExpenses,
        monthlyDebt: totalMonthlyDebt,
        available: Math.round(available * 100) / 100,
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  priority = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const debts = await this.#debts.viewPaymentPriority(debtorId);
      const { avalanche, snowball } = calculatePaymentPriority(debts);
      res.json({ avalanche, snowball });
    } catch (err) {
      serverError(res, err);
    }
  };

  // ---------- Report ----------
  // Payments for deleted debts are excluded from every report figure/history.
  report = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const report = await this.#debts.viewReport(debtorId);
      const active = report.debts.filter((d) => d.status === 'active');
      const total = active.reduce((s, d) => s + Number(d.remainingAmount || 0), 0);
      const inst = await this.#debts.totalMonthlyDebtFor(debtorId);
      const { dti } = calculateDTI(report.income, inst);
      res.json({
        debts: report.debts,
        total: Math.round(total * 100) / 100,
        monthlyInst: Math.round(inst * 100) / 100,
        dti,
        paid: report.paid,
        paymentsCount: report.paymentsCount,
        recent: report.recent,
        paymentHistory: report.paymentHistory,
        cleared: report.cleared,
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  // ---------- Calculator ----------
  // Affordability is DTI-only: the verdict depends on the resulting DTI band,
  // not on leftover cash after hypothetical payments.
  calculator = async (req, res) => {
    try {
      const debtorId = toDebtorId(req.query.debtorID);
      if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
      const debtType = req.query.debtType === 'PTPTN' ? 'PTPTN' : 'BNPL';
      const bnplType = req.query.bnplType ? String(req.query.bnplType) : 'SPayLater';
      const principalAmount = toAmount(req.query.principalAmount ?? req.query.amount);
      const months = Number(req.query.installmentDuration ?? req.query.months);
      const studyEndDate = req.query.studyEndDate ? String(req.query.studyEndDate) : null;
      const rawMonthly =
        req.query.monthlyInstallment === undefined || req.query.monthlyInstallment === ''
          ? null
          : toAmount(req.query.monthlyInstallment);

      if (debtType === 'PTPTN' && (!studyEndDate || !isDateString(studyEndDate))) {
        return res.status(400).json({ error: 'Please enter a valid PTPTN study end date.' });
      }
      if (studyEndDate && !isDateString(studyEndDate)) {
        return res.status(400).json({ error: 'Study end date must be a valid date (YYYY-MM-DD).' });
      }

      if (!Number.isFinite(principalAmount) || principalAmount <= 0) {
        return res.status(400).json({ error: 'Principal must be greater than 0.' });
      }
      if (!Number.isInteger(months) || months < 1 || months > 600) {
        return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
      }
      if (!isDurationAllowed(debtType, bnplType, months)) {
        return res.status(400).json({
          error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : bnplType}.`,
          code: 'INVALID_DURATION',
        });
      }
      const policy = policyFor(debtType, bnplType);
      if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
      const planRate = rateForPlan(debtType, bnplType, months);

      let newInst = rawMonthly;
      if (newInst === null) {
        newInst = monthlyInstalmentFor(principalAmount, planRate, months);
      }
      if (!Number.isFinite(newInst) || newInst <= 0) {
        return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
      }

      const finances = await this.#debtors.findFinances(debtorId);
      if (!finances) return res.status(404).json({ error: 'Account not found.' });

      const income = Number(finances.monthlyIncome || 0);
      const expenses = Number(finances.monthlyExpenses || 0);
      const disposable = income - expenses;
      const { paidThisMonth, incomeAfterExpenses, afterDebtPayments } =
        await this.#incomeAfterExpenses(debtorId, income, expenses);

      const activeDebts = await this.#debts.activeDebtsForProjection(debtorId);
      const totalMonthlyDebt = await this.#debts.totalMonthlyDebtFor(debtorId);
      const remainingMonthlyDebt = await this.#currentMonthDebt(debtorId);
      const currentMonthlyDebt = round2(totalMonthlyDebt);
      const newMonthlyPayment = round2(newInst);
      // Keep the displayed total equal to the two displayed amounts.
      const newTotalMonthlyDebt = round2(currentMonthlyDebt + newMonthlyPayment);
      const currentDti = income > 0
        ? (totalMonthlyDebt / income) * 100
        : totalMonthlyDebt > 0 ? 100 : 0;
      const newDti = income > 0
        ? ((totalMonthlyDebt + newInst) / income) * 100
        : totalMonthlyDebt + newInst > 0 ? 100 : 0;
      const left = afterDebtPayments - remainingMonthlyDebt - newInst;
      const available = afterDebtPayments - remainingMonthlyDebt;

      // Simulate the months until existing debts are paid off and the new debt
      // would fit into a healthy DTI band (35% or below).
      const payoffRows = activeDebts.map((debt) => {
        const monthly = Number(debt.monthlyInstallment || 0);
        const remaining = Number(debt.remainingAmount || 0);
        return {
          debtName: debt.debtName,
          monthly,
          remaining,
          monthsLeft: monthly > 0 ? Math.max(1, Math.ceil(remaining / monthly)) : 600,
        };
      });
      let suggestedWaitMonths = null;
      let manageableWaitMonths = null;
      if (income > 0) {
        for (let offset = 0; offset <= 600; offset += 1) {
          const commitment = payoffRows.reduce(
            (sum, debt) => sum + (debt.monthsLeft > offset ? debt.monthly : 0),
            0
          );
          const projected = ((commitment + newInst) / income) * 100;
          if (manageableWaitMonths === null && projected < 50) manageableWaitMonths = offset;
          if (projected <= 35) {
            suggestedWaitMonths = offset;
            break;
          }
        }
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (debtType === 'PTPTN' && parseLocalDate(studyEndDate) < today) {
        return res.status(400).json({ error: 'Study end date cannot be before today.' });
      }
      const monthKey = (offset) => {
        const date = new Date(today.getFullYear(), today.getMonth() + offset, 1);
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      };
      const suggestedDate = suggestedWaitMonths === null ? null : monthKey(suggestedWaitMonths);

      let waiverDeadline = null;
      let waiverEligible = false;
      let timingAdvice = null;
      if (debtType === 'PTPTN' && studyEndDate) {
        const end = parseLocalDate(studyEndDate);
        if (end) {
          const deadline = addMonths(end, 12);
          waiverDeadline = formatDate(deadline);
          waiverEligible = today <= deadline;
          const deadlineMonth = waiverDeadline.slice(0, 7);
          if (newDti <= 35) {
            timingAdvice = `Affordable now. To use the full ujrah waiver, settle the loan in full by ${waiverDeadline}.`;
          } else if (suggestedDate && suggestedDate <= deadlineMonth) {
            timingAdvice = `DTI is projected to be healthy by ${suggestedDate}, which is before the ${waiverDeadline} ujrah waiver deadline.`;
          } else if (suggestedDate) {
            timingAdvice = `DTI is projected to be healthy by ${suggestedDate}, but that is after the ${waiverDeadline} ujrah waiver deadline. A smaller amount or clearing current debt sooner may preserve the waiver.`;
          } else {
            timingAdvice = `No healthy timing was found within the projection. The ujrah waiver deadline is ${waiverDeadline}.`;
          }
        }
      }

      // The first existing debt that will be fully cleared.
      const firstClear = payoffRows
        .slice()
        .sort((a, b) => a.monthsLeft - b.monthsLeft || a.remaining - b.remaining)[0] || null;
      const firstClearDti = firstClear && income > 0
        ? ((
            payoffRows.reduce(
              (sum, debt) => sum + (debt.monthsLeft > firstClear.monthsLeft ? debt.monthly : 0),
              0
            ) + newInst
          ) / income) * 100
        : null;

      const { verdict, tone } = verdictFor(newDti);

      res.json({
        verdict,
        tone,
        currentDti: Math.round(currentDti * 10) / 10,
        newDti: Math.round(newDti * 10) / 10,
        monthlyIncome: income,
        monthlyExpenses: expenses,
        paidThisMonth,
        incomeAfterExpenses,
        afterDebtPayments,
        disposable: Math.round(disposable * 100) / 100,
        currentMonthlyDebt,
        newMonthlyPayment,
        newTotalMonthlyDebt,
        available: Math.round(available * 100) / 100,
        left: Math.round(left * 100) / 100,
        suggestedWaitMonths,
        manageableWaitMonths,
        suggestedDate,
        studyEndDate,
        waiverDeadline,
        waiverEligible,
        timingAdvice,
        firstClearDebtName: firstClear?.debtName ?? null,
        firstClearDate: firstClear ? monthKey(firstClear.monthsLeft) : null,
        firstClearDti: firstClearDti === null ? null : Math.round(firstClearDti * 10) / 10,
      });
    } catch (err) {
      serverError(res, err);
    }
  };

  // ---------- Routes ----------

  router() {
    const router = express.Router();
    router.get('/debt-policies', this.policies);
    router.get('/spaylater-status', this.spaylaterStatus);
    router.post('/debts', this.create);
    router.get('/debts', this.list);
    router.get('/debts/:id', this.show);
    // The mobile client uses POST for edits; PUT is kept for REST clients.
    router.put('/debts/:id', this.update);
    router.post('/debts/:id', this.update);
    router.delete('/debts/:id', this.cancel);
    router.post('/affordability', this.affordability);
    router.get('/dti', this.dti);
    router.get('/priority', this.priority);
    router.get('/report', this.report);
    router.get('/calculator', this.calculator);
    return router;
  }
}

module.exports = new DebtsController().router();
