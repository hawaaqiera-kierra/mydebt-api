const { pool } = require('../config/db');

class DebtorDAO {
  async findIdByEmail(email) {
    const [rows] = await pool.query(
      'SELECT debtorID FROM debtor WHERE debtorEmail = ?',
      [email]
    );
    return rows;
  }

  // Inserts the account row once the verification code is accepted.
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

  async viewProfile(debtorID) {
    const [rows] = await pool.query(
      'SELECT debtorID, debtorName, debtorEmail, monthlyIncome, monthlyExpenses, dtiRatio FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0] || null;
  }

  async findFinances(debtorID) {
    const [rows] = await pool.query(
      'SELECT monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0] || null;
  }

  // Cached derived value written by GET /api/dti (and after every debt or
  // payment change). The three CASE branches mirror calculateDTI() in
  // DebtsController so the stored column and the dashboard always agree.
  async recalculateDTI(debtorID) {
    await pool.query(
      `UPDATE debtor d
          SET dtiRatio = CASE
            WHEN COALESCE(d.monthlyIncome, 0) > 0
              THEN ROUND((
                SELECT COALESCE(SUM(x.monthlyInstallment), 0)
                  FROM debts x
                 WHERE x.debtorID = d.debtorID AND x.status = 'active'
              ) / d.monthlyIncome * 100, 2)
            WHEN EXISTS (
              SELECT 1 FROM debts x
               WHERE x.debtorID = d.debtorID
                 AND x.status = 'active'
                 AND x.monthlyInstallment > 0
            ) THEN 100
            ELSE 0
          END
        WHERE d.debtorID = ?`,
      [debtorID]
    );
    const [rows] = await pool.query(
      'SELECT dtiRatio FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0]?.dtiRatio ?? null;
  }

  /**
   * One UPDATE for every profile change. Undefined fields are left untouched,
   * so finances and password can be saved together or independently.
   */
  async updateProfile(debtorID, { monthlyIncome, monthlyExpenses, passwordHash } = {}) {
    const sets = [];
    const values = [];
    if (monthlyIncome !== undefined) {
      sets.push('monthlyIncome = ?');
      values.push(monthlyIncome);
    }
    if (monthlyExpenses !== undefined) {
      sets.push('monthlyExpenses = ?');
      values.push(monthlyExpenses);
    }
    if (passwordHash !== undefined) {
      sets.push('debtorPassword = ?');
      values.push(passwordHash);
    }
    if (!sets.length) return false;
    await pool.query(
      `UPDATE debtor SET ${sets.join(', ')} WHERE debtorID = ?`,
      [...values, debtorID]
    );
    return true;
  }

  async getPasswordHash(debtorID) {
    const [rows] = await pool.query(
      'SELECT debtorPassword FROM debtor WHERE debtorID = ?',
      [debtorID]
    );
    return rows[0]?.debtorPassword ?? null;
  }
}

module.exports = DebtorDAO;
