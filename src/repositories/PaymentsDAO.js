const { pool } = require('../config/db');

/**
 * SQL-only data access for payments.
 * Scheduled rows keep paymentDate/paymentTime NULL until completed.
 */
class PaymentsDAO {
  async getHistory(debtID) {
    const [rows] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtID]
    );
    return rows;
  }

  async getPaymentById(paymentID) {
    const [rows] = await pool.query(
      'SELECT * FROM payments WHERE paymentID = ? LIMIT 1',
      [paymentID]
    );
    return rows[0] || null;
  }

  async findCurrentMonthRows(debtID, year, month) {
    const [rows] = await pool.query(
      `SELECT paymentID, paymentStatus
         FROM payments
        WHERE debtID = ?
          AND YEAR(COALESCE(paymentDate, scheduledDate)) = ?
          AND MONTH(COALESCE(paymentDate, scheduledDate)) = ?
        ORDER BY paymentStatus = 'completed' DESC
        LIMIT 1`,
      [debtID, year, month]
    );
    return rows;
  }

  async findScheduledPayment(debtID) {
    const [rows] = await pool.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ? AND paymentStatus IN ('pending', 'overdue')
        ORDER BY scheduledDate ASC, paymentID ASC
        LIMIT 1`,
      [debtID]
    );
    return rows[0] || null;
  }

  async updateCompleted(connection, paymentID, values) {
    await connection.query(
      `UPDATE payments
          SET amount = ?, paymentDate = ?, paymentTime = ?, paymentStatus = 'completed'
        WHERE paymentID = ?`,
      [...values, paymentID]
    );
  }

  async insertCompleted(connection, debtID, amount, paymentDate, paymentTime, paymentStatus = 'completed') {
    const [result] = await connection.query(
      'INSERT INTO payments (debtID, amount, paymentDate, paymentTime, paymentStatus) VALUES (?, ?, ?, ?, ?)',
      [debtID, amount, paymentDate, paymentTime, paymentStatus]
    );
    return result.insertId;
  }

  async insertScheduled(connection, debtID, amount, scheduledDate, paymentStatus) {
    await connection.query(
      `INSERT INTO payments (debtID, amount, paymentDate, paymentTime, scheduledDate, paymentStatus)
       VALUES (?, ?, NULL, NULL, ?, ?)`,
      [debtID, amount, scheduledDate, paymentStatus]
    );
  }

  async getCalendarRows(debtorID, year, month) {
    const [rows] = await pool.query(
      `SELECT p.debtID, p.amount, p.paymentDate
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ?
          AND MONTH(p.paymentDate) = ?`,
      [debtorID, year, month]
    );
    return rows;
  }

  async getCurrentMonthStatuses(debtorID, year, month) {
    const [rows] = await pool.query(
      `SELECT p.debtID, p.paymentStatus
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> 'deleted'
          AND (
            (p.paymentStatus = 'completed'
              AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?)
            OR
            (p.paymentStatus IN ('pending', 'overdue')
              AND YEAR(p.scheduledDate) = ? AND MONTH(p.scheduledDate) = ?)
          )`,
      [debtorID, year, month, year, month]
    );
    return rows;
  }
}

module.exports = PaymentsDAO;
