// Debt-to-income figures used by the dashboard, calculator and reports.
// These are the only place that reads the monthly debt commitment, so the
// stored debtor.dtiRatio always uses the same formula as the live dashboard.

const { pool } = require('../config/db');
const { round2, parseLocalDate } = require('./helpers');
const DebtorDAO = require('../repositories/DebtorDAO');

const debtorDAO = new DebtorDAO();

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

/**
 * Recalculate and store the cached debtor.dtiRatio.
 * Called after every write that can change income or monthly commitments,
 * and again when /api/dti is read so the column heals itself.
 */
const syncDTI = async (debtorId) => {
  const [rows] = await pool.query(
    'SELECT monthlyIncome FROM debtor WHERE debtorID = ?',
    [debtorId]
  );
  if (!rows.length) return null;
  const total = await totalMonthlyDebtFor(debtorId);
  const { dti, level } = calculateDTI(rows[0].monthlyIncome, total);
  await debtorDAO.updateDTI(debtorId, dti);
  return { dti, level };
};

module.exports = {
  totalMonthlyDebtFor,
  calculateDTI,
  calculatePaymentPriority,
  currentMonthDebtFor,
  currentMonthPaidTotalFor,
  incomeAfterExpensesFor,
  syncDTI,
};
