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
}

module.exports = DebtsDAO;
