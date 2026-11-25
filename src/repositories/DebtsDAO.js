const { pool } = require('../config/db');
const { DEBT_ROW_SELECT } = require('../config/queries');

/**
 * SQL-only data access for debts and their PTPTN/BNPL subtypes.
 * Controllers pass validated values in; this class owns every statement and
 * every transaction boundary. No `debt_details` view is used.
 */
class DebtsDAO {
  // ---------- Reads ----------

  async findAllByDebtor(debtorID) {
    const [rows] = await pool.query(
      `${DEBT_ROW_SELECT}
        WHERE d.debtorID = ? AND d.status <> ?
        ORDER BY d.created_at DESC`,
      [debtorID, 'deleted']
    );
    return rows;
  }

  /**
   * One debt with its subtype fields.
   * Used by the details screen and by the create/update responses.
   */
  async viewDebt(debtorID, debtID) {
    const [rows] = await pool.query(
      `${DEBT_ROW_SELECT}
        WHERE d.debtID = ? AND d.debtorID = ? AND d.status <> ?
        LIMIT 1`,
      [debtID, debtorID, 'deleted']
    );
    return rows[0] || null;
  }

  // Active debts in priority order; feeds GET /api/priority.
  async viewPaymentPriority(debtorID) {
    const [rows] = await pool.query(
      `${DEBT_ROW_SELECT}
        WHERE d.debtorID = ? AND d.status = ?
        ORDER BY d.interestRate DESC, d.remainingAmount ASC`,
      [debtorID, 'active']
    );
    return rows;
  }

  async findDebtRow(debtorID, debtID, status = 'active') {
    const [rows] = await pool.query(
      'SELECT * FROM debts WHERE debtID = ? AND debtorID = ? AND status = ?',
      [debtID, debtorID, status]
    );
    return rows[0] || null;
  }

  // Any status, including paid and deleted: used to authorise history reads.
  async findDebtRowAny(debtorID, debtID) {
    const [rows] = await pool.query(
      'SELECT * FROM debts WHERE debtID = ? AND debtorID = ? LIMIT 1',
      [debtID, debtorID]
    );
    return rows[0] || null;
  }

  async findPtptn(debtID) {
    const [rows] = await pool.query(
      'SELECT * FROM debt_ptptn WHERE debtID = ? LIMIT 1',
      [debtID]
    );
    return rows[0] || null;
  }

  async findDuplicateName(debtorID, name, excludeDebtID = null) {
    const params = [debtorID, 'deleted', name];
    let sql =
      'SELECT debtID FROM debts WHERE debtorID = ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)';
    if (excludeDebtID !== null) {
      sql += ' AND debtID <> ?';
      params.push(excludeDebtID);
    }
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  async totalMonthlyDebtFor(debtorID) {
    const [rows] = await pool.query(
      `SELECT COALESCE(SUM(monthlyInstallment), 0) total
         FROM debts
        WHERE debtorID = ? AND status = 'active'`,
      [debtorID]
    );
    return Number(rows[0]?.total || 0);
  }

  async activeDebtsForProjection(debtorID) {
    const [rows] = await pool.query(
      `SELECT debtName, remainingAmount, monthlyInstallment
         FROM debts
        WHERE debtorID = ? AND status = 'active'`,
      [debtorID]
    );
    return rows;
  }

  // Rows used by the current-month commitment calculation.
  async activeDebtSchedules(debtorID) {
    const [rows] = await pool.query(
      `SELECT debtID, monthlyInstallment, dueDate, startDate, created_at
         FROM debts
        WHERE debtorID = ? AND status = 'active'`,
      [debtorID]
    );
    return rows;
  }

  // ---------- Writes ----------

  /**
   * Insert the parent debt row and its subtype row in one transaction.
   * Returns the new debtID.
   */
  async createDebt(debt, subtype) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.query(
        `INSERT INTO debts
          (debtorID, debtName, principalAmount, remainingAmount, interestRate,
           monthlyInstallment, startDate, dueDate, reminderDaysBefore,
           installmentDuration, notes, status, penalty)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        [
          debt.debtorID,
          debt.debtName,
          debt.principalAmount,
          debt.remainingAmount,
          debt.interestRate,
          debt.monthlyInstallment,
          debt.startDate,
          debt.dueDate,
          debt.reminderDaysBefore,
          debt.installmentDuration,
          debt.notes,
          debt.penalty,
        ]
      );
      const debtID = result.insertId;

      if (subtype.type === 'BNPL') {
        await connection.query(
          'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
          [debtID, subtype.provider, subtype.lateCharge]
        );
      } else {
        await connection.query(
          'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
          [debtID, subtype.institutionName, subtype.studyLevel, subtype.studyEndDate]
        );
      }

      await connection.commit();
      return debtID;
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Update the parent row and keep the subtype tables in sync in one
   * transaction. The subtype row is preserved when the type does not change.
   */
  async updateDebt(debtID, sets, values, subtype) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      if (subtype.type === 'BNPL') {
        await connection.query('DELETE FROM debt_ptptn WHERE debtID = ?', [debtID]);
        const [existing] = await connection.query(
          'SELECT debtID FROM debt_bnpl WHERE debtID = ? LIMIT 1',
          [debtID]
        );
        if (existing.length) {
          await connection.query(
            'UPDATE debt_bnpl SET bnplType = ?, lateCharge = ? WHERE debtID = ?',
            [subtype.provider, subtype.lateCharge, debtID]
          );
        } else {
          await connection.query(
            'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
            [debtID, subtype.provider, subtype.lateCharge]
          );
        }
      } else {
        await connection.query('DELETE FROM debt_bnpl WHERE debtID = ?', [debtID]);
        const [existing] = await connection.query(
          'SELECT debtID FROM debt_ptptn WHERE debtID = ? LIMIT 1',
          [debtID]
        );
        if (existing.length) {
          await connection.query(
            'UPDATE debt_ptptn SET institutionName = ?, studyLevel = ? WHERE debtID = ?',
            [subtype.institutionName, subtype.studyLevel, debtID]
          );
        } else {
          await connection.query(
            'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
            [debtID, subtype.institutionName, subtype.studyLevel, subtype.studyEndDate]
          );
        }
      }

      await connection.query(
        `UPDATE debts SET ${sets.join(', ')} WHERE debtID = ?`,
        [...values, debtID]
      );

      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  async cancelDebt(debtorID, debtID) {
    const [result] = await pool.query(
      'UPDATE debts SET status = ? WHERE debtID = ? AND debtorID = ? AND status = ?',
      ['deleted', debtID, debtorID, 'active']
    );
    return result.affectedRows > 0;
  }

  /**
   * Balance change after a payment.
   * Lives here because it writes the debts table; the caller supplies the
   * transaction connection so the payment row and the balance stay atomic.
   */
  async updateDebtBalance(connection, debtID, remainingAmount, status) {
    await connection.query(
      'UPDATE debts SET remainingAmount = ?, status = ? WHERE debtID = ?',
      [remainingAmount, status, debtID]
    );
  }

  // ---------- Report ----------

  /**
   * Read-only data for the Reports screen.
   * Payments are joined through payments.debtID (FK to debts.debtID).
   */
  async viewReport(debtorID) {
    const [debts] = await pool.query(
      `${DEBT_ROW_SELECT}
        WHERE d.debtorID = ? AND d.status <> ?
        ORDER BY d.created_at DESC`,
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
