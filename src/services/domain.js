const { pool } = require('../config/db');

// ---------- Helpers ----------
const toDebtorId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
};

// True when the value is a real YYYY-MM-DD calendar date.
const isDateString = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

// MySQL DECIMAL columns arrive as strings, so normalise before doing maths.
const toAmount = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

const isValidProvider = (v) => typeof v === 'string' && BNPL_PROVIDERS.includes(v);

// Day-of-month that actually exists in the given month (e.g. 31 -> 28/29/30).
const dueDateInMonth = (year, month, day) => {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(Math.max(1, day), lastDay));
};

// Local YYYY-MM-DD (toISOString would shift the date in UTC+ timezones).
const formatDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Parses a MySQL DATE/DATETIME value as a local calendar day, without UTC shifts.
const parseLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const text = String(value).slice(0, 10);
  const [year, month, day] = text.split('-').map(Number);
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day);
};

const firstDueDateFor = (start, dueDay) => {
  let due = dueDateInMonth(start.getFullYear(), start.getMonth(), dueDay);
  if (due < start) due = dueDateInMonth(start.getFullYear(), start.getMonth() + 1, dueDay);
  return due;
};

// Counts instalments whose due date has already passed. A due date today is
// treated as the current instalment, not as an already-paid one.
const countElapsedInstallments = (start, dueDay, duration, today) => {
  let due = firstDueDateFor(start, dueDay);
  let count = 0;
  while (count < duration && due < today) {
    count += 1;
    due = dueDateInMonth(due.getFullYear(), due.getMonth() + 1, dueDay);
  }
  return count;
};

/**
 * Keep the current month's scheduled payment rows in sync.
 * Upcoming/current due rows are `pending`; rows whose due date has passed are
 * `overdue`. Logging a payment turns that row into `completed`.
 */
const syncScheduledPayment = async (debtorId) => {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const year = now.getFullYear();
  const month = now.getMonth();

  const [debts] = await pool.query(
    `SELECT debtID, monthlyInstallment, remainingAmount, dueDate, startDate, created_at
       FROM debts
      WHERE debtorID = ? AND status = 'active'`,
    [debtorId]
  );
  if (!debts.length) return;

  const [completedRows] = await pool.query(
    `SELECT DISTINCT p.debtID
       FROM payments p
       JOIN debts d ON d.debtID = p.debtID
      WHERE d.debtorID = ?
        AND p.paymentStatus = 'completed'
        AND YEAR(p.paymentDate) = ?
        AND MONTH(p.paymentDate) = ?`,
    [debtorId, year, month + 1]
  );
  const completed = new Set(completedRows.map((row) => row.debtID));

  await pool.query(
    `UPDATE payments
        SET paymentStatus = 'overdue'
      WHERE paymentStatus = 'pending'
        AND scheduledDate < ?
        AND debtID IN (SELECT debtID FROM debts WHERE debtorID = ?)`,
    [formatDate(now), debtorId]
  );

  for (const debt of debts) {
    if (completed.has(debt.debtID)) continue;
    const monthly = Number(debt.monthlyInstallment || 0);
    const remaining = Number(debt.remainingAmount || 0);
    const amount = round2(Math.min(monthly, remaining));
    if (amount <= 0) continue;

    const dueDay = Number(debt.dueDate);
    const dueDate = dueDateInMonth(year, month, dueDay);
    const startDate = parseLocalDate(debt.startDate);
    const addedDate = parseLocalDate(debt.created_at);
    const effectiveStart = startDate && addedDate
      ? startDate > addedDate ? startDate : addedDate
      : startDate || addedDate;
    if (effectiveStart && dueDate < effectiveStart) continue;

    const paymentStatus = dueDate < now ? 'overdue' : 'pending';
    const dueDateString = formatDate(dueDate);
    const [existing] = await pool.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ?
          AND YEAR(scheduledDate) = ?
          AND MONTH(scheduledDate) = ?
          AND paymentStatus IN ('pending', 'overdue')
        LIMIT 1`,
      [debt.debtID, year, month + 1]
    );

    if (existing.length) {
      await pool.query(
        `UPDATE payments
            SET amount = ?, scheduledDate = ?, paymentStatus = ?
          WHERE paymentID = ?`,
        [amount, dueDateString, paymentStatus, existing[0].paymentID]
      );
    } else {
      await pool.query(
        `INSERT INTO payments (debtID, amount, paymentDate, paymentTime, scheduledDate, paymentStatus)
         VALUES (?, ?, NULL, NULL, ?, ?)`,
        [debt.debtID, amount, dueDateString, paymentStatus]
      );
    }
  }
};

// Monthly debt commitment for the current calendar month: active debts that
// are due this month and have not already been paid.
const currentMonthDebtFor = async (debtorId) => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const [debts] = await pool.query(
    `SELECT debtID, monthlyInstallment, dueDate, startDate, created_at
       FROM debts
      WHERE debtorID = ? AND status = 'active'`,
    [debtorId]
  );
  const [payments] = await pool.query(
    `SELECT DISTINCT p.debtID
       FROM payments p
       JOIN debts d ON d.debtID = p.debtID
      WHERE d.debtorID = ?
        AND d.status <> 'deleted'
        AND p.paymentStatus = 'completed'
        AND YEAR(p.paymentDate) = ?
        AND MONTH(p.paymentDate) = ?`,
    [debtorId, year, month + 1]
  );
  const paid = new Set(payments.map((payment) => payment.debtID));

  let total = 0;
  for (const debt of debts) {
    if (paid.has(debt.debtID)) continue;
    const dueDay = Math.min(Number(debt.dueDate || 1), daysInMonth);
    const dueDate = new Date(year, month, dueDay);
    const addedDate = parseLocalDate(debt.created_at);
    const startDate = parseLocalDate(debt.startDate);
    const effectiveStart =
      addedDate && startDate
        ? addedDate > startDate
          ? addedDate
          : startDate
        : addedDate || startDate;
    if (effectiveStart && dueDate < effectiveStart) continue;
    total += Number(debt.monthlyInstallment || 0);
  }
  return round2(total);
};

/** Total monthly instalments for all active debts (DTI numerator). */
const totalMonthlyDebtFor = async (debtorId) => {
  const [rows] = await pool.query(
    `SELECT COALESCE(SUM(monthlyInstallment), 0) total
       FROM debts
      WHERE debtorID = ? AND status = 'active'`,
    [debtorId]
  );
  return round2(Number(rows[0]?.total || 0));
};

/** SDD method: calculateDTI(). */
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

/** SDD method: calculatePaymentPriority(). */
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

/** Total payments logged this calendar month (budget view only). */
const currentMonthPaidTotalFor = async (debtorId) => {
  const now = new Date();
  const [rows] = await pool.query(
    `SELECT COALESCE(SUM(p.amount), 0) paid
       FROM payments p
       JOIN debts d ON d.debtID = p.debtID
      WHERE d.debtorID = ?
        AND d.status <> 'deleted'
        AND p.paymentStatus = 'completed'
        AND YEAR(p.paymentDate) = ?
        AND MONTH(p.paymentDate) = ?`,
    [debtorId, now.getFullYear(), now.getMonth() + 1]
  );
  return round2(Number(rows[0]?.paid || 0));
};

/** Budget-only figures returned alongside DTI; never used to calculate DTI. */
const incomeAfterExpensesFor = async (debtorId, income, expenses) => {
  const paidThisMonth = await currentMonthPaidTotalFor(debtorId);
  const incomeAfterExpenses = Math.max(0, round2(Number(income) - Number(expenses)));
  const afterDebtPayments = Math.max(0, round2(incomeAfterExpenses - paidThisMonth));
  return { paidThisMonth, incomeAfterExpenses, afterDebtPayments };
};

const round2 = (n) => Math.round(n * 100) / 100;

// Debt policies owned by the backend. The client never chooses the rate.
// annualRate is a percentage per year; lateCharge is a flat late fee.
// penalty is the human-readable consequence stored in the subtype tables.
const PTPTN_DURATIONS = Array.from({ length: 16 }, (_, index) => (index + 5) * 12);
const MONTHLY_DURATIONS = Array.from({ length: 48 }, (_, index) => index + 1);

const DEBT_POLICIES = {
  // PTPTN uses the Ujrah scheme. The 12-month full-settlement ujrah waiver is
  // derived from studyEndDate by the API; it is not stored as a debt column.
  PTPTN: {
    label: 'PTPTN',
    annualRate: 1.0,
    lateCharge: 0,
    penalty: 'CCRIS record will be affected',
    durationOptions: PTPTN_DURATIONS,
    freeOptionLabel: 'Full ujrah waiver if the whole loan is settled within 12 months after studies end',
  },
  SPayLater: {
    label: 'SPayLater',
    annualRate: 3.6,
    lateCharge: 10,
    penalty: 'Account will be frozen',
    durationOptions: MONTHLY_DURATIONS,
    freeDurations: [1],
    freeOptionLabel: '0% for a 1-month plan',
  },
  // Atome is interest-free when paid on time; late fees still apply.
  Atome: {
    label: 'Atome',
    annualRate: 0,
    lateCharge: 23,
    lateChargeCapOverdue: true,
    penalty: 'Account may be restricted',
    durationOptions: [3, 6, 9, 12],
    freeOptionLabel: 'Interest-free if paid on time',
  },
  // GrabPayLater is free for a 4-installment plan when paid on time.
  GrabPayLater: {
    label: 'GrabPayLater',
    annualRate: 3.8,
    lateCharge: 0,
    lateFeeRate: 1,
    lateInterestRate: 1.25,
    penalty: 'Account may be restricted',
    durationOptions: [4, 8, 12],
    freeDurations: [4],
    freeOptionLabel: '4 installments with no interest or fees if paid on time',
  },
};
const BNPL_PROVIDERS = ['SPayLater', 'Atome', 'GrabPayLater'];
const DEFAULT_POLICY = {
  annualRate: 3,
  lateCharge: 5,
  penalty: 'Late payment penalty applies',
};
const policyFor = (debtType, provider) =>
  debtType === 'PTPTN' ? DEBT_POLICIES.PTPTN : DEBT_POLICIES[provider] || null;
const policyForDebt = (debt) => policyFor(debt.debtType, debt.bnplType) || DEFAULT_POLICY;

const durationOptionsFor = (debtType, provider) => {
  const policy = policyFor(debtType, provider);
  return Array.isArray(policy?.durationOptions) ? policy.durationOptions : null;
};

const isDurationAllowed = (debtType, provider, duration) => {
  const options = durationOptionsFor(debtType, provider);
  return !options || options.includes(Number(duration));
};

// The rate is determined by provider and installment duration. Free-plan markers are
// derived here and never stored as a separate database column.
const rateForPlan = (debtType, provider, duration) => {
  const policy = policyFor(debtType, provider);
  if (!policy) return null;
  if (Array.isArray(policy.freeDurations) && policy.freeDurations.includes(Number(duration))) {
    return 0;
  }
  return Number(policy.annualRate);
};

const addMonths = (date, months) =>
  new Date(date.getFullYear(), date.getMonth() + months, date.getDate());

/** Derived free/waiver marker. No separate database flag is stored. */
const freeOptionForDebt = (debt) => {
  const policy = policyForDebt(debt);
  if (debt.debtType === 'PTPTN') {
    const end = parseLocalDate(debt.studyEndDate);
    if (!end) {
      return {
        eligible: false,
        deadline: null,
        label: 'Add your study end date to check the 12-month ujrah waiver.',
      };
    }
    const deadline = addMonths(end, 12);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return {
      eligible: today <= deadline,
      deadline: formatDate(deadline),
      label: `Full ujrah waiver if the whole loan is settled by ${formatDate(deadline)}.`,
    };
  }

  const planFree =
    Array.isArray(policy.freeDurations) && policy.freeDurations.includes(Number(debt.installmentDuration));
  const atomeFree = debt.bnplType === 'Atome';
  return {
    eligible: planFree || atomeFree,
    deadline: null,
    label: policy.freeOptionLabel || '',
  };
};

/**
 * Stored snapshot of the BNPL policy values.
 * lateCharge is the flat fee stored in debt_bnpl; the live calculation uses
 * the debt's stored lateCharge when present, and policy rates for percentage-
 * based providers such as GrabPayLater.
 */
const bnplPolicyValues = (provider) => {
  const policy = DEBT_POLICIES[provider] || DEFAULT_POLICY;
  return {
    lateCharge: round2(Number(policy.lateCharge || 0)),
    penalty: String(policy.penalty || ''),
  };
};

// Calculates the base payment plus the fee that applies if this payment is late.
// The fee is calculated even when the debt is not overdue yet so the client can
// show the "if late" total before the user confirms.
const calculateLateCharge = (debt, options = {}) => {
  const policy = policyForDebt(debt);
  const remaining = Math.max(0, Number(debt.remainingAmount || 0));
  const requested =
    options.amount === undefined || options.amount === null
      ? Number(debt.monthlyInstallment || 0)
      : Number(options.amount);
  const baseAmount = round2(Math.max(0, Math.min(requested || remaining, remaining)));
  const overdueAmount = round2(Number(debt.monthlyInstallment || baseAmount || 0));
  const remainingAfter = Math.max(0, round2(remaining - baseAmount));

  // Use the debt's stored lateCharge when available, falling back to the
  // current policy for older rows. Percentage-based providers still use rates.
  const flatLateCharge = Number(debt.lateCharge ?? policy.lateCharge ?? 0);

  let lateFee = 0;
  if (policy.lateFeeRate) {
    lateFee = round2(
      (Number(policy.lateFeeRate) / 100) * overdueAmount +
        (Number(policy.lateInterestRate || 0) / 100) * remainingAfter
    );
  } else if (flatLateCharge > 0) {
    lateFee = round2(
      policy.lateChargeCapOverdue
        ? Math.min(flatLateCharge, overdueAmount)
        : flatLateCharge
    );
  }

  let isLate;
  if (options.paidOnTime === true) isLate = false;
  else if (options.paidOnTime === false) isLate = true;
  else {
    const day = options.paymentDate
      ? Number(String(options.paymentDate).slice(8, 10))
      : new Date().getDate();
    isLate = day > Number(debt.dueDate || 0);
  }

  return {
    baseAmount,
    lateFee,
    totalIfOnTime: baseAmount,
    totalIfLate: round2(baseAmount + lateFee),
    isLate,
    overdueAmount,
    policy: policy.label,
  };
};

// Makes sure the three numbers tell the same story:
// monthly payment x duration should cover the principal, plus the policy rate
// within a sensible tolerance.
const debtNumbersError = (principal, monthly, duration, annualRate) => {
  if (!Number.isFinite(principal) || !Number.isFinite(monthly) || !Number.isInteger(duration) || duration < 1) {
    return null;
  }
  const totalPaid = monthly * duration;
  const expectedTotal = principal * (1 + (annualRate / 100) * (duration / 12));
  const expectedMonthly = expectedTotal / duration;

  if (totalPaid < principal) {
    return `The total of your monthly payments (RM ${round2(totalPaid)}) is less than the principal (RM ${round2(principal)}). Increase the monthly payment or the duration.`;
  }
  if (monthly < expectedMonthly * 0.8) {
    return `Monthly payment looks too low. For RM ${round2(principal)} over ${duration} months at ${annualRate}% p.a., it should be around RM ${round2(expectedMonthly)} per month.`;
  }
  if (monthly > expectedMonthly * 1.2) {
    return `Monthly payment looks too high. For RM ${round2(principal)} over ${duration} months at ${annualRate}% p.a., it should be around RM ${round2(expectedMonthly)} per month.`;
  }
  return null;
};




module.exports = {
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
};
