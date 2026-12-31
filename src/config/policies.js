// Debt policy tables and the rules derived from them.
// The client never chooses a rate: every figure here is decided by the backend.

const {
  round2,
  parseLocalDate,
  formatDate,
  addMonths,
} = require('../utils/helpers');

// PTPTN uses the Ujrah scheme. The 12-month full-settlement ujrah waiver is
// derived from studyEndDate by the API; it is not stored as a debt column.
const PTPTN_DURATIONS = Array.from({ length: 16 }, (_, index) => (index + 5) * 12);
const MONTHLY_DURATIONS = Array.from({ length: 48 }, (_, index) => index + 1);

// annualRate is a percentage per year; lateCharge is a flat late fee.
// penalty is the human-readable consequence stored in the subtype tables.
const DEBT_POLICIES = {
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

// ShopeePayLater freezes the account while any SPayLater instalment is
// overdue. While frozen the user cannot add a new SPayLater debt; existing
// debts are still paid month by month as usual. Once the overdue instalment
// is paid there is no overdue row left, so the freeze lifts by itself.
const FREEZING_PROVIDER = 'SPayLater';

const quoteNames = (debts) => {
  const names = debts.map((debt) => `"${debt.debtName}"`);
  return names.length <= 1
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

/** Freeze status from the active SPayLater debts that have an overdue payment. */
const spaylaterFreezeStatus = (overdueDebts) => {
  const debts = (overdueDebts || []).map((debt) => ({
    debtID: debt.debtID,
    debtName: debt.debtName,
  }));
  if (!debts.length) return { frozen: false, reason: null, overdueDebts: [] };
  const verb = debts.length === 1 ? 'has' : 'have';
  return {
    frozen: true,
    reason:
      `Your SPayLater account is frozen because ${quoteNames(debts)} ${verb} an overdue payment. ` +
      'ShopeePayLater freezes your account when a payment is overdue, so you cannot add a new ' +
      'SPayLater debt. Pay the overdue amount and you can add SPayLater debts again.',
    overdueDebts: debts,
  };
};

const isFreezingProvider = (debtType, provider) =>
  debtType === 'BNPL' && provider === FREEZING_PROVIDER;

const DEFAULT_POLICY = {
  annualRate: 3,
  lateCharge: 5,
  penalty: 'Late payment penalty applies',
};

const policyFor = (debtType, provider) =>
  debtType === 'PTPTN' ? DEBT_POLICIES.PTPTN : DEBT_POLICIES[provider] || null;

const policyForDebt = (debt) => policyFor(debt.debtType, debt.bnplType) || DEFAULT_POLICY;

const isValidProvider = (v) => typeof v === 'string' && BNPL_PROVIDERS.includes(v);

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

  // Allow five sen of rounding slack: an instalment rounded down by one or two
  // sen must not be reported as "less than the principal".
  if (totalPaid < principal - 0.05) {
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
  PTPTN_DURATIONS,
  MONTHLY_DURATIONS,
  DEBT_POLICIES,
  BNPL_PROVIDERS,
  FREEZING_PROVIDER,
  DEFAULT_POLICY,
  spaylaterFreezeStatus,
  isFreezingProvider,
  policyFor,
  policyForDebt,
  isValidProvider,
  durationOptionsFor,
  isDurationAllowed,
  rateForPlan,
  freeOptionForDebt,
  bnplPolicyValues,
  calculateLateCharge,
  debtNumbersError,
};
