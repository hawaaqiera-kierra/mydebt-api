// Scheduled payment rows for the current month.
// Upcoming/current due rows are `pending`; rows whose due date has passed are
// `overdue`. Logging a payment turns that row into `completed`.

const { pool } = require('../config/db');
const {
  round2,
  dueDateInMonth,
  formatDate,
  parseLocalDate,
} = require('./helpers');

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

module.exports = { syncScheduledPayment };
