const { pool } = require('../config/db');

/**
 * SQL-only data access for debts.
 * Controllers/services pass business values in; this class returns rows.
 */
class DebtsDAO {
  async findAllByDebtor(debtorID) {
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorID, 'deleted']
    );
    return rows;
  }

  async findById(debtorID, debtID) {
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtID = ? AND debtorID = ? AND status <> ? LIMIT 1',
      [debtID, debtorID, 'deleted']
    );
    return rows[0] || null;
  }

  async getActiveDebts(debtorID) {
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status = ?',
      [debtorID, 'active']
    );
    return rows;
  }

  async insertDebt(connection, values) {
    const [result] = await connection.query(
      `INSERT INTO debts
        (debtorID, debtName, principalAmount, remainingAmount, interestRate,
         monthlyInstallment, startDate, dueDate, reminderDaysBefore,
         installmentDuration, notes, status, penalty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      values
    );
    return result.insertId;
  }

  async insertPTPTN(connection, debtID, institutionName, studyLevel, studyEndDate) {
    await connection.query(
      'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
      [debtID, institutionName, studyLevel, studyEndDate]
    );
  }

  async insertBNPL(connection, debtID, bnplType, lateCharge) {
    await connection.query(
      'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
      [debtID, bnplType, lateCharge]
    );
  }

  async updateFields(connection, debtID, sets, values) {
    await connection.query(
      `UPDATE debts SET ${sets.join(', ')} WHERE debtID = ?`,
      [...values, debtID]
    );
  }

  async cancelDebt(debtorID, debtID) {
    const [result] = await pool.query(
      'UPDATE debts SET status = ? WHERE debtID = ? AND debtorID = ? AND status = ?',
      ['deleted', debtID, debtorID, 'active']
    );
    return result.affectedRows > 0;
  }

  async updateRemaining(connection, debtID, remainingAmount, status) {
    await connection.query(
      'UPDATE debts SET remainingAmount = ?, status = ? WHERE debtID = ?',
      [remainingAmount, status, debtID]
    );
  }

  async findDuplicateName(debtorID, name) {
    const [rows] = await pool.query(
      'SELECT debtID FROM debts WHERE debtorID = ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)',
      [debtorID, 'deleted', name]
    );
    return rows;
  }

  /**
   * Read-only data for the Reports screen.
   * Payments are joined through payments.debtID (FK to debts.debtID).
   */
  async viewReport(debtorID) {
    const [debts] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorID, 'deleted']
    );

    const [incomeRows] = await pool.query(
      'SELECT monthlyIncome FROM debtor WHERE debtorID = ?',
      [debtorID]
    );

    const [summaryRows] = await pool.query(
      `SELECT COALESCE(SUM(p.amount), 0) paid, COUNT(*) n
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'`,
      [debtorID, 'deleted']
    );

    const [recent] = await pool.query(
      `SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'
        ORDER BY p.paymentDate DESC, p.paymentID DESC
        LIMIT 8`,
      [debtorID, 'deleted']
    );

    const [clearedRows] = await pool.query(
      'SELECT COUNT(*) n FROM debts WHERE debtorID = ? AND status = ?',
      [debtorID, 'paid']
    );

    const [paymentHistory] = await pool.query(
      `SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> ?
          AND p.paymentStatus = 'completed'
        ORDER BY COALESCE(p.paymentDate, p.scheduledDate) ASC, p.paymentID ASC`,
      [debtorID, 'deleted']
    );

    return {
      debts,
      income: Number(incomeRows[0]?.monthlyIncome || 0),
      paid: Number(summaryRows[0]?.paid || 0),
      paymentsCount: Number(summaryRows[0]?.n || 0),
      recent,
      cleared: Number(clearedRows[0]?.n || 0),
      paymentHistory,
    };
  }
}

module.exports = DebtsDAO;
