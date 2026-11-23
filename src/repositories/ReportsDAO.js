const { pool } = require('../config/db');

class ReportsDAO {
  async getDebtRows(debtorID) {
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorID, 'deleted']
    );
    return rows;
  }

  async getIncome(debtorID) {
    const [rows] = await pool.query(
      'SELECT monthlyIncome FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return Number(rows[0]?.monthlyIncome || 0);
  }

  async getCompletedPaymentSummary(debtorID) {
    const [rows] = await pool.query(
      `SELECT COALESCE(SUM(p.amount), 0) paid, COUNT(*) n
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'`,
      [debtorID, 'deleted']
    );
    return {
      paid: Number(rows[0]?.paid || 0),
      count: Number(rows[0]?.n || 0),
    };
  }

  async getRecentCompletedPayments(debtorID, limit = 8) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 8));
    const [rows] = await pool.query(
      `SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'
        ORDER BY p.paymentDate DESC, p.paymentID DESC
        LIMIT ${safeLimit}`,
      [debtorID, 'deleted']
    );
    return rows;
  }

  async getClearedCount(debtorID) {
    const [rows] = await pool.query(
      'SELECT COUNT(*) n FROM debts WHERE debtorID = ? AND status = ?',
      [debtorID, 'paid']
    );
    return Number(rows[0]?.n || 0);
  }

  async getCompletedPaymentHistory(debtorID) {
    const [rows] = await pool.query(
      `SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'
        ORDER BY COALESCE(p.paymentDate, p.scheduledDate) ASC, p.paymentID ASC`,
      [debtorID, 'deleted']
    );
    return rows;
  }
}

module.exports = ReportsDAO;
