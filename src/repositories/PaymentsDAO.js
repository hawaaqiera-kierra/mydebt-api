const { pool } = require('../config/db');
const { DEBT_ROW_SELECT } = require('../config/queries');
const DebtsDAO = require('./DebtsDAO');
const {
  round2,
  dueDateInMonth,
  formatDate,
  effectiveStartDate,
} = require('../utils/helpers');

const debtsDAO = new DebtsDAO();

/**
 * SQL-only data access for payments and scheduled payment rows.
 * Scheduled rows keep paymentDate/paymentTime NULL until completed.
 */
class PaymentsDAO {
  // ---------- Reads ----------

  async getHistory(debtID) {
    const [rows] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtID]
    );
    return rows;
  }

  // Payment status per month for the debt list badges.
  async paymentMonthRows(debtorID, monthKeys) {
    const [rows] = await pool.query(
      `SELECT p.debtID, p.paymentStatus, p.paymentDate,
              DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') AS monthKey
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND COALESCE(p.paymentDate, p.scheduledDate) IS NOT NULL
          AND DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') IN (?, ?)`,
      [debtorID, monthKeys.current, monthKeys.previous]
    );
    return rows;
  }

  async paidDebtIdsThisMonth(debtorID) {
    const now = new Date();
    return this.paidDebtIdsInMonth(debtorID, now.getFullYear(), now.getMonth() + 1);
  }

  async paidDebtIdsInMonth(debtorID, year, month) {
    const [rows] = await pool.query(
      `SELECT DISTINCT p.debtID
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ?
          AND MONTH(p.paymentDate) = ?`,
      [debtorID, year, month]
    );
    return rows.map((row) => row.debtID);
  }

  async totalPaymentsThisMonth(debtorID) {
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
      [debtorID, now.getFullYear(), now.getMonth() + 1]
    );
    return round2(Number(rows[0]?.paid || 0));
  }

  /**
   * Active SPayLater debts that still have an overdue scheduled payment.
   * Call syncScheduledPayments first so past-due rows are marked overdue.
   */
  async overdueSpaylaterDebts(debtorID) {
    const [rows] = await pool.query(
      `SELECT DISTINCT d.debtID, d.debtName
         FROM debts d
         JOIN debt_bnpl bn ON bn.debtID = d.debtID
         JOIN payments p ON p.debtID = d.debtID
        WHERE d.debtorID = ?
          AND d.status = 'active'
          AND bn.bnplType = 'SPayLater'
          AND p.paymentStatus = 'overdue'
        ORDER BY d.debtID`,
      [debtorID]
    );
    return rows;
  }

  // Active debts with everything the reminder builder needs.
  async reminderDebts(debtorID) {
    const [rows] = await pool.query(
      `${DEBT_ROW_SELECT}
        WHERE d.debtorID = ? AND d.status = ?
        ORDER BY d.dueDate ASC`,
      [debtorID, 'active']
    );
    return rows;
  }

  async calendarDebts(debtorID) {
    const [rows] = await pool.query(
      `SELECT d.debtID,
              d.debtName,
              CASE
                WHEN pt.debtID IS NOT NULL THEN 'PTPTN'
                WHEN bn.debtID IS NOT NULL THEN 'BNPL'
                ELSE NULL
              END AS debtType,
              bn.bnplType,
              d.monthlyInstallment,
              d.remainingAmount,
              d.dueDate,
              d.reminderDaysBefore,
              d.startDate,
              d.created_at
         FROM debts d
         LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
         LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID
        WHERE d.debtorID = ? AND d.status = 'active'`,
      [debtorID]
    );
    return rows;
  }

  async calendarPayments(debtorID, year, month) {
    const [rows] = await pool.query(
      `SELECT p.debtID, p.amount, p.paymentDate
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?`,
      [debtorID, year, month]
    );
    return rows;
  }

  // ---------- Scheduled payment sync ----------

  /**
   * Keep the current month's scheduled payment rows in sync.
   * Upcoming/current due rows are `pending`; rows whose due date has passed are
   * `overdue`. Logging a payment turns that row into `completed`.
   */
  async syncScheduledPayments(debtorID) {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const year = now.getFullYear();
    const month = now.getMonth();

    const [debts] = await pool.query(
      `SELECT debtID, monthlyInstallment, remainingAmount, dueDate, startDate, created_at
         FROM debts
        WHERE debtorID = ? AND status = 'active'`,
      [debtorID]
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
      [debtorID, year, month + 1]
    );
    const completed = new Set(completedRows.map((row) => row.debtID));

    await pool.query(
      `UPDATE payments
          SET paymentStatus = 'overdue'
        WHERE paymentStatus = 'pending'
          AND scheduledDate < ?
          AND debtID IN (SELECT debtID FROM debts WHERE debtorID = ?)`,
      [formatDate(now), debtorID]
    );

    for (const debt of debts) {
      if (completed.has(debt.debtID)) continue;
      const monthly = Number(debt.monthlyInstallment || 0);
      const remaining = Number(debt.remainingAmount || 0);
      const amount = round2(Math.min(monthly, remaining));
      if (amount <= 0) continue;

      const dueDay = Number(debt.dueDate);
      const dueDate = dueDateInMonth(year, month, dueDay);
      const effectiveStart = effectiveStartDate(debt.startDate, debt.created_at);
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
  }

  // ---------- Payment logging ----------

  /**
   * Log one completed payment.
   * The transaction is owned here: lock the debt row, reject a duplicate month,
   * complete the scheduled row (or insert one), then reduce the balance.
   * `lateFeeFor(debt, options)` is supplied by the controller so the policy
   * stays in config/policies while the transaction stays atomic.
   */
  async logPayment({ debtorID, debtID, amount, paymentDate, paymentTime, lateFeeFor }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const [rows] = await connection.query(
        `SELECT d.*,
                CASE
                  WHEN pt.debtID IS NOT NULL THEN 'PTPTN'
                  WHEN bn.debtID IS NOT NULL THEN 'BNPL'
                  ELSE NULL
                END AS debtType,
                bn.bnplType,
                bn.lateCharge
           FROM debts d
           LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
           LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID
          WHERE d.debtID = ? AND d.debtorID = ? AND d.status = 'active'
          FOR UPDATE`,
        [debtID, debtorID]
      );
      if (!rows.length) {
        await connection.rollback();
        return { outcome: 'not_found' };
      }
      const debt = rows[0];
      const currentRemaining = Number(debt.remainingAmount);
      if (amount > currentRemaining + 0.001) {
        await connection.rollback();
        return { outcome: 'exceeds', debt };
      }

      // A debt can only be logged once per calendar month.
      const [completedPayment] = await connection.query(
        `SELECT paymentID
           FROM payments
          WHERE debtID = ?
            AND paymentStatus = 'completed'
            AND YEAR(paymentDate) = YEAR(?)
            AND MONTH(paymentDate) = MONTH(?)
          LIMIT 1`,
        [debtID, paymentDate, paymentDate]
      );
      if (completedPayment.length) {
        await connection.rollback();
        return { outcome: 'duplicate' };
      }

      const [scheduledPayment] = await connection.query(
        `SELECT paymentID
           FROM payments
          WHERE debtID = ?
            AND paymentStatus IN ('pending', 'overdue')
          ORDER BY scheduledDate ASC, paymentID ASC
          LIMIT 1`,
        [debtID]
      );

      const preview = lateFeeFor(debt, { amount, paymentDate });
      const penalty = preview.isLate ? preview.lateFee : 0;
      const totalAmount = round2(amount + penalty);

      let paymentID;
      if (scheduledPayment.length) {
        await connection.query(
          `UPDATE payments
              SET amount = ?, paymentDate = ?, paymentTime = ?, paymentStatus = 'completed'
            WHERE paymentID = ?`,
          [totalAmount, paymentDate, paymentTime, scheduledPayment[0].paymentID]
        );
        paymentID = scheduledPayment[0].paymentID;
      } else {
        const [result] = await connection.query(
          'INSERT INTO payments (debtID, amount, paymentDate, paymentTime, paymentStatus) VALUES (?, ?, ?, ?, ?)',
          [debtID, totalAmount, paymentDate, paymentTime, 'completed']
        );
        paymentID = result.insertId;
      }

      const remaining = Math.max(0, round2(currentRemaining - amount));
      const status = remaining <= 0 ? 'paid' : 'active';
      // The debts table is written by DebtsDAO, inside this same transaction.
      await debtsDAO.updateDebtBalance(connection, debtID, remaining, status);

      await connection.commit();

      const history = await this.getHistory(debtID);
      return {
        outcome: 'ok',
        debt,
        paymentID,
        penalty,
        late: preview.isLate,
        totalAmount,
        remaining,
        status,
        history,
      };
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }
}

module.exports = PaymentsDAO;
