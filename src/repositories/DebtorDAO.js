const { pool } = require('../config/db');

class DebtorDAO {
  async findIdByEmail(email) {
    const [rows] = await pool.query(
      'SELECT debtorID FROM debtor WHERE debtorEmail = ?',
      [email]
    );
    return rows;
  }

  async createAccount(name, email, passwordHash) {
    const [result] = await pool.query(
      'INSERT INTO debtor (debtorName, debtorEmail, debtorPassword) VALUES (?, ?, ?)',
      [name, email, passwordHash]
    );
    return result;
  }

  async findForLogin(email) {
    const [rows] = await pool.query(
      `SELECT debtorID, debtorName, debtorEmail, debtorPassword,
              monthlyIncome, monthlyExpenses, dtiRatio
         FROM debtor WHERE debtorEmail = ?`,
      [email]
    );
    return rows[0] || null;
  }

  async updateResetToken(debtorID, tokenHash) {
    await pool.query(
      `UPDATE debtor
          SET reset_token = ?,
              reset_expires = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
              reset_attempts = 0
        WHERE debtorID = ?`,
      [tokenHash, debtorID]
    );
  }

  async clearResetToken(debtorID) {
    await pool.query(
      `UPDATE debtor
          SET reset_token = NULL, reset_expires = NULL, reset_attempts = 0
        WHERE debtorID = ?`,
      [debtorID]
    );
  }

  async findResetAccount(email) {
    const [rows] = await pool.query(
      `SELECT debtorID, reset_token, reset_attempts
         FROM debtor
        WHERE debtorEmail = ? AND reset_token IS NOT NULL AND reset_expires > NOW()`,
      [email]
    );
    return rows[0] || null;
  }

  async incrementResetAttempts(debtorID) {
    await pool.query(
      'UPDATE debtor SET reset_attempts = reset_attempts + 1 WHERE debtorID = ?',
      [debtorID]
    );
  }

  async updatePassword(debtorID, passwordHash) {
    await pool.query(
      `UPDATE debtor
          SET debtorPassword = ?, reset_token = NULL, reset_expires = NULL, reset_attempts = 0
        WHERE debtorID = ?`,
      [passwordHash, debtorID]
    );
  }

  async getProfile(debtorID) {
    const [rows] = await pool.query(
      'SELECT debtorID, debtorName, debtorEmail, monthlyIncome, monthlyExpenses, dtiRatio FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0] || null;
  }

  // Cached derived value: recalculated by utils/dti.js after every write that
  // changes income or monthly commitments.
  async updateDTI(debtorID, value) {
    await pool.query('UPDATE debtor SET dtiRatio = ? WHERE debtorID = ?', [value, debtorID]);
  }

  async updateFinances(debtorID, income, expenses) {
    await pool.query(
      'UPDATE debtor SET monthlyIncome = ?, monthlyExpenses = ? WHERE debtorID = ?',
      [income, expenses, debtorID]
    );
  }

  async getPasswordHash(debtorID) {
    const [rows] = await pool.query(
      'SELECT debtorPassword FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0]?.debtorPassword ?? null;
  }

  async updateProfilePassword(debtorID, passwordHash) {
    await pool.query(
      'UPDATE debtor SET debtorPassword = ? WHERE debtorID = ?',
      [passwordHash, debtorID]
    );
  }
}

module.exports = DebtorDAO;
