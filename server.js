/**
 * MyDebt REST API.
 *
 * Sections:
 * 1. Helpers + debt policy / late-fee calculations
 * 2. Auth: register, verify, login, forgot/reset password
 * 3. Profile + settings
 * 4. Debts + payments
 * 5. Smart tools: affordability, DTI, priority, reminders, calendar, reports
 * 6. Fallbacks + server startup
 *
 * Money values are stored as MySQL DECIMAL and converted with toAmount() before maths.
 *
 * Debt inheritance:
 * - `debts` stores shared columns only.
 * - `debt_ptptn` / `debt_bnpl` store type-specific columns.
 * - Reads use the `debt_details` view, which derives debtType + bnplType.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const {
  EMAIL_MODE,
  EMAIL_CONFIGURED,
  checkBrevoCredentials,
  getBrevoCredentialStatus,
} = require('./email');
const { mysql, dbConfig, sslConfig, pool } = require('./src/config/db');
const app = express();
app.use(cors());
app.use(express.json());

/**
 * User-facing email failure. Provider details stay in server logs only.
 */
function emailFailureMessage(kind = 'verification') {
  return `We could not send the ${kind} email right now. Please try again in a few minutes.`;
}

function logEmailFailure(label, error) {
  console.error(
    `${label}:`,
    error?.providerStatus || '',
    error?.providerCode || '',
    error?.message || error
  );
}

/**
 * Optional first-deploy helper. When DB_AUTO_MIGRATE=true, the API creates the
 * tables/view from database/schema.sql if they do not exist yet.
 * Existing databases should use database/migrations/*.sql instead.
 */
async function applySchemaIfRequested() {
  if (String(process.env.DB_AUTO_MIGRATE || '').toLowerCase() !== 'true') return;
  const schemaPath = path.join(__dirname, 'database', 'schema.sql');
  if (!fs.existsSync(schemaPath)) {
    console.warn('DB_AUTO_MIGRATE is enabled, but database/schema.sql was not found.');
    return;
  }
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const connection = await mysql.createConnection({
    ...dbConfig,
    multipleStatements: true,
    ...(sslConfig ? { ssl: sslConfig } : {}),
  });
  try {
    await applyPtptnStudyEndDate(connection);
    try {
      await connection.query(sql);
    } catch (error) {
      // Old databases do not have debts.penalty yet, so the schema's view can
      // fail on the first run. Move the column, then retry the idempotent schema.
      if (
        error.code === 'ER_BAD_FIELD_ERROR' &&
        /d\.penalty/i.test(`${error.sqlMessage || ''} ${error.sql || ''}`)
      ) {
        await applyPenaltyInheritanceFix(connection);
        await connection.query(sql);
      } else {
        throw error;
      }
    }
    await applyPenaltyInheritanceFix(connection);
    await applyPaymentScheduleFix(connection);
    await applyDebtorColumnCleanup(connection);
    await applySubtypePrimaryKeyFix(connection);
    console.log('Database schema is ready.');
  } finally {
    await connection.end();
  }
}

/** Idempotent add of debt_ptptn.studyEndDate for existing databases. */
async function applyPtptnStudyEndDate(connection) {
  const [columns] = await connection.query(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'debt_ptptn'`
  );
  if (!columns.length) return;
  const exists = columns.some((column) => column.COLUMN_NAME === 'studyEndDate');
  if (!exists) {
    await connection.query(
      'ALTER TABLE debt_ptptn ADD COLUMN studyEndDate date DEFAULT NULL AFTER studyLevel'
    );
  }
}

/**
 * Pending/overdue payments are scheduled rows, not paid rows. Keep their
 * payment date/time empty and use scheduledDate to identify the due month.
 * Idempotent for existing databases.
 */
async function applyPaymentScheduleFix(connection) {
  const [columns] = await connection.query(
    `SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments'`
  );
  if (!columns.length) return;
  const byName = new Map(columns.map((column) => [column.COLUMN_NAME, column]));

  if (!byName.has('scheduledDate')) {
    await connection.query(
      'ALTER TABLE payments ADD COLUMN scheduledDate date DEFAULT NULL AFTER paymentTime'
    );
  }
  const dateColumn = byName.get('paymentDate');
  const timeColumn = byName.get('paymentTime');
  if (dateColumn?.IS_NULLABLE === 'NO' || timeColumn?.IS_NULLABLE === 'NO') {
    await connection.query(
      'ALTER TABLE payments MODIFY paymentDate date NULL, MODIFY paymentTime time NULL'
    );
  }
  const statusColumn = byName.get('paymentStatus');
  const statusDefault = String(statusColumn?.COLUMN_DEFAULT ?? '').replace(/^'+|'+$/g, '');
  if (statusColumn && statusDefault !== 'pending') {
    await connection.query(
      "ALTER TABLE payments MODIFY paymentStatus varchar(20) NOT NULL DEFAULT 'pending'"
    );
  }
  await connection.query(
    `UPDATE payments
        SET scheduledDate = paymentDate, paymentDate = NULL, paymentTime = NULL
      WHERE paymentStatus IN ('pending', 'overdue')
        AND scheduledDate IS NULL
        AND paymentDate IS NOT NULL`
  );
}

/** Idempotent cleanup for unused debtor columns. */
async function applyDebtorColumnCleanup(connection) {
  const unusedColumns = [
    'auth_provider',
    'debtorPhoneNumber',
    'currency',
    'payoff_method',
    'notify_reminders',
    'notify_overdue',
  ];
  const [columns] = await connection.query(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'debtor'
        AND COLUMN_NAME IN (?)`,
    [unusedColumns]
  );
  const existing = new Set(columns.map((column) => column.COLUMN_NAME));
  for (const column of unusedColumns) {
    if (!existing.has(column)) continue;
    await connection.query(`ALTER TABLE debtor DROP COLUMN \`${column}\``);
  }
}

/**
 * Child subtype tables inherit the parent debt key.
 * Remove the legacy auto-increment `id` from debt_ptptn / debt_bnpl and make
 * debtID their primary key.
 *
 * TiDB does not support dropping a primary-key column, so this rebuilds each
 * child table instead of using ALTER TABLE ... DROP COLUMN id.
 * The operation is idempotent and safe for fresh databases.
 */
async function applySubtypePrimaryKeyFix(connection) {
  const specs = {
    debt_ptptn: {
      columns: ['debtID', 'institutionName', 'studyLevel', 'studyEndDate'],
      create: (table, constraint) => `
        CREATE TABLE \`${table}\` (
          debtID int(11) NOT NULL,
          institutionName varchar(120) NOT NULL,
          studyLevel varchar(60) NOT NULL,
          studyEndDate date DEFAULT NULL,
          PRIMARY KEY (debtID),
          CONSTRAINT \`${constraint}\` FOREIGN KEY (debtID) REFERENCES debts (debtID) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `,
    },
    debt_bnpl: {
      columns: ['debtID', 'bnplType', 'lateCharge'],
      create: (table, constraint) => `
        CREATE TABLE \`${table}\` (
          debtID int(11) NOT NULL,
          bnplType varchar(60) NOT NULL,
          lateCharge decimal(12,2) NOT NULL DEFAULT 0.00,
          PRIMARY KEY (debtID),
          CONSTRAINT \`${constraint}\` FOREIGN KEY (debtID) REFERENCES debts (debtID) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `,
    },
  };

  for (const [table, spec] of Object.entries(specs)) {
    const [columns] = await connection.query(
      `SELECT COLUMN_NAME
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [table]
    );
    if (!columns.length) continue;
    const columnNames = new Set(columns.map((column) => column.COLUMN_NAME));
    if (!spec.columns.every((column) => columnNames.has(column))) continue;

    const [indexes] = await connection.query(
      `SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
        ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [table]
    );
    const byIndex = new Map();
    for (const index of indexes) {
      if (!byIndex.has(index.INDEX_NAME)) byIndex.set(index.INDEX_NAME, []);
      byIndex.get(index.INDEX_NAME).push(index);
    }
    const primary = (byIndex.get('PRIMARY') || []).map((index) => index.COLUMN_NAME);
    const alreadyDone = !columnNames.has('id') && primary.length === 1 && primary[0] === 'debtID';
    if (alreadyDone) continue;

    if (columnNames.has('id')) {
      const [duplicates] = await connection.query(
        `SELECT debtID FROM \`${table}\` GROUP BY debtID HAVING COUNT(*) > 1 LIMIT 1`
      );
      if (duplicates.length) {
        await connection.query(
          `DELETE child FROM \`${table}\` child
             JOIN \`${table}\` keep
               ON keep.debtID = child.debtID AND keep.id < child.id`
        );
      }
    }

    const tempTable = `${table}_new_pk`;
    const oldTable = `${table}_old_pk`;
    const constraint = `${table}_ibfk_rebuild`;
    await connection.query(`DROP TABLE IF EXISTS \`${tempTable}\``);
    await connection.query(spec.create(tempTable, constraint));
    await connection.query(
      `INSERT INTO \`${tempTable}\` (${spec.columns.join(', ')})
       SELECT ${spec.columns.join(', ')} FROM \`${table}\``
    );
    await connection.query(
      `RENAME TABLE \`${table}\` TO \`${oldTable}\`, \`${tempTable}\` TO \`${table}\``
    );
    await connection.query(`DROP TABLE \`${oldTable}\``);
    console.log(`${table}: debtID is now the primary key.`);
  }
}

/**
 * Idempotent fix for moving `penalty` from the subtype tables to `debts`.
 * This lets Render upgrade the existing hosted TiDB database once, without
 * needing a manual SQL editor step.
 */
async function applyPenaltyInheritanceFix(connection) {
  const [columns] = await connection.query(
    `SELECT TABLE_NAME, COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'penalty'`
  );
  const has = (table) => columns.some((column) => column.TABLE_NAME === table);
  const hasDebtsPenalty = has('debts');
  const hasPtptnPenalty = has('debt_ptptn');
  const hasBnplPenalty = has('debt_bnpl');

  if (!hasDebtsPenalty) {
    await connection.query(
      "ALTER TABLE debts ADD COLUMN penalty VARCHAR(255) NOT NULL DEFAULT '' AFTER status"
    );
  }

  if (hasPtptnPenalty || hasBnplPenalty) {
    const sources = [];
    if (hasPtptnPenalty) {
      sources.push(
        "(SELECT NULLIF(pt.penalty, '') FROM debt_ptptn pt WHERE pt.debtID = d.debtID LIMIT 1)"
      );
    }
    if (hasBnplPenalty) {
      sources.push(
        "(SELECT NULLIF(bn.penalty, '') FROM debt_bnpl bn WHERE bn.debtID = d.debtID LIMIT 1)"
      );
    }
    await connection.query(
      `UPDATE debts d
          SET d.penalty = COALESCE(${sources.join(', ')}, d.penalty, '')`
    );
    if (hasPtptnPenalty) {
      await connection.query('ALTER TABLE debt_ptptn DROP COLUMN penalty');
    }
    if (hasBnplPenalty) {
      await connection.query('ALTER TABLE debt_bnpl DROP COLUMN penalty');
    }
  }

  await connection.query(`
    CREATE OR REPLACE VIEW debt_details AS
    SELECT
      d.debtID,
      d.debtorID,
      d.debtName,
      CASE
        WHEN pt.debtID IS NOT NULL THEN 'PTPTN'
        WHEN bn.debtID IS NOT NULL THEN 'BNPL'
        ELSE NULL
      END AS debtType,
      d.principalAmount,
      d.remainingAmount,
      d.interestRate,
      d.monthlyInstallment,
      d.startDate,
      d.dueDate,
      d.reminderDaysBefore,
      d.installmentDuration,
      d.notes,
      d.status,
      d.penalty,
      d.created_at,
      bn.bnplType AS bnplType,
      bn.lateCharge,
      pt.institutionName,
      pt.studyLevel,
      pt.studyEndDate
    FROM debts d
    LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
    LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID
  `);
}

const domain = require('./src/services/domain');
const {
  toDebtorId,
  serverError,
  isDateString,
  toAmount,
  isValidProvider,
  dueDateInMonth,
  formatDate,
  parseLocalDate,
  firstDueDateFor,
  countElapsedInstallments,
  syncScheduledPayment,
  currentMonthDebtFor,
  totalMonthlyDebtFor,
  calculateDTI,
  calculatePaymentPriority,
  currentMonthPaidTotalFor,
  incomeAfterExpensesFor,
  round2,
  PTPTN_DURATIONS,
  MONTHLY_DURATIONS,
  DEBT_POLICIES,
  BNPL_PROVIDERS,
  DEFAULT_POLICY,
  policyFor,
  policyForDebt,
  durationOptionsFor,
  isDurationAllowed,
  rateForPlan,
  addMonths,
  freeOptionForDebt,
  bnplPolicyValues,
  calculateLateCharge,
  debtNumbersError,
} = domain;

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    const [childColumns] = await pool.query(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_KEY
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME IN ('debt_ptptn', 'debt_bnpl')`
    );
    const [debtorColumns] = await pool.query(
      `SELECT COLUMN_NAME
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'debtor'
          AND COLUMN_NAME IN ('currency', 'payoff_method', 'notify_reminders', 'notify_overdue')`
    );
    const [ptptnColumns] = await pool.query(
      `SELECT COLUMN_NAME
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'debt_ptptn'
          AND COLUMN_NAME = 'studyEndDate'`
    );
    const [paymentColumns] = await pool.query(
      `SELECT COLUMN_NAME, IS_NULLABLE
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'payments'
          AND COLUMN_NAME IN ('paymentDate', 'paymentTime', 'scheduledDate')`
    );
    const paymentColumn = (name) => paymentColumns.find((column) => column.COLUMN_NAME === name);
    const childPrimaryKey = (table) => {
      const columns = childColumns.filter((column) => column.TABLE_NAME === table);
      if (columns.some((column) => column.COLUMN_NAME === 'id')) return 'id';
      const primary = columns.find((column) => column.COLUMN_KEY === 'PRI');
      return primary ? primary.COLUMN_NAME : null;
    };
    res.json({
      ok: true,
      database: 'connected',
      email: EMAIL_MODE,
      emailConfigured: EMAIL_CONFIGURED,
      emailKeyValid: getBrevoCredentialStatus().ok,
      emailKeyStatus: getBrevoCredentialStatus().status,
      schema: {
        debtPtptnPrimaryKey: childPrimaryKey('debt_ptptn'),
        debtBnplPrimaryKey: childPrimaryKey('debt_bnpl'),
        debtorUnusedColumns: debtorColumns.map((column) => column.COLUMN_NAME),
        ptptnStudyEndDate: ptptnColumns.length > 0,
        paymentScheduledDate: Boolean(paymentColumn('scheduledDate')),
        paymentDateNullable: paymentColumn('paymentDate')?.IS_NULLABLE === 'YES',
        paymentTimeNullable: paymentColumn('paymentTime')?.IS_NULLABLE === 'YES',
      },
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ ok: false, error: 'Cannot reach MySQL. Is it started in XAMPP?' });
  }
});

// ---------- Authentication + profile (MVC routes) ----------
app.use('/api', require('./src/routes/authRoutes'));

// ---------- Debt + payment controllers ----------
app.use('/api', require('./src/controllers/DebtsController'));
app.use('/api', require('./src/controllers/PaymentsController'));

// ---------- Smart tools ----------
app.post('/api/affordability', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const amount = Number(req.body.amount);
    const rate = Number(req.body.rate || 0);
    const months = Number(req.body.months);
    const income = Number(req.body.monthlyIncome ?? 0);
    const expenses = Number(req.body.monthlyExpenses ?? 0);

    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0.' });
    if (!Number.isInteger(months) || months < 1) return res.status(400).json({ error: 'Months must be at least 1.' });

    const totalMonthlyDebt = await totalMonthlyDebtFor(debtorId);
    const remainingMonthlyDebt = await currentMonthDebtFor(debtorId);
    const { afterDebtPayments } = await incomeAfterExpensesFor(debtorId, income, expenses);
    const newInst = (amount * (1 + (rate / 100) * (months / 12))) / months;
    const currentMonthlyDebt = round2(totalMonthlyDebt);
    const newMonthlyPayment = round2(newInst);
    // Sum the amounts that are actually displayed, then round once. Do not
    // round a separately computed raw total, which can differ by a cent.
    const newTotalMonthlyDebt = round2(currentMonthlyDebt + newMonthlyPayment);
    const newDti = income > 0
      ? ((totalMonthlyDebt + newInst) / income) * 100
      : totalMonthlyDebt + newInst > 0 ? 100 : 0;
    const left = afterDebtPayments - remainingMonthlyDebt - newInst;
    const available = afterDebtPayments - remainingMonthlyDebt;

    let verdict, tone;
    if (newDti >= 50) { verdict = 'Not Recommended'; tone = 'bad'; }
    else if (newDti > 35) { verdict = 'Caution'; tone = 'warn'; }
    else { verdict = 'Affordable'; tone = 'ok'; }

    res.json({
      verdict,
      tone,
      newDti: Math.round(newDti * 10) / 10,
      newInst: newMonthlyPayment,
      newTotalMonthlyDebt,
      left: Math.round(left * 100) / 100,
      available: Math.round(available * 100) / 100,
    });
  } catch (err) {
    serverError(res, err);
  }
});

/**
 * Current DTI.
 *
 * DTI = total monthly debt payments / gross monthly income * 100.
 * Payments logged this month deliberately do NOT reduce the DTI.
 * Bands: <=35 Healthy, 36-49 Caution, >=50 High Risk.
 */
app.get('/api/dti', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const [u] = await pool.query('SELECT monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?', [debtorId]);
    const income = Number(u[0]?.monthlyIncome || 0);
    const expenses = Number(u[0]?.monthlyExpenses || 0);
    const totalMonthlyDebt = await totalMonthlyDebtFor(debtorId);
    const remainingMonthlyDebt = await currentMonthDebtFor(debtorId);
    // DTI uses gross monthly income and total monthly debt payments.
    // The income-after-expenses and afterDebtPayments figures are budget views.
    const { paidThisMonth, incomeAfterExpenses, afterDebtPayments } = await incomeAfterExpensesFor(debtorId, income, expenses);
    const { dti, level } = calculateDTI(income, totalMonthlyDebt);
    const available = afterDebtPayments - remainingMonthlyDebt;
    res.json({
      dti,
      level,
      monthlyIncome: income,
      monthlyExpenses: expenses,
      paidThisMonth,
      incomeAfterExpenses,
      afterDebtPayments,
      disposable: incomeAfterExpenses,
      monthlyDebt: totalMonthlyDebt,
      available: Math.round(available * 100) / 100,
    });
  } catch (err) {
    serverError(res, err);
  }
});

app.get('/api/priority', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const [debts] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status = ? ORDER BY interestRate DESC, remainingAmount ASC',
      [debtorId, 'active']
    );
    const { avalanche, snowball } = calculatePaymentPriority(debts);
    res.json({ avalanche, snowball });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Reminders ----------
app.get('/api/reminders', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    await syncScheduledPayment(debtorId);
    const [debts] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status = ? ORDER BY dueDate ASC',
      [debtorId, 'active']
    );

    // Paid debts disappear immediately, even if the month is not over yet.
    const [paidRows] = await pool.query(
      `SELECT DISTINCT p.debtID
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ?
          AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ?
          AND MONTH(p.paymentDate) = ?`,
      [debtorId, today.getFullYear(), today.getMonth() + 1]
    );
    const paidThisMonth = new Set(paidRows.map((row) => row.debtID));

    // Reminder list rules:
    // - active debts only (paid/deleted debts are excluded above);
    // - unpaid this calendar month;
    // - only this month's upcoming or overdue due date, never previous months;
    // - debts that have not started yet are ignored.
    const reminders = debts
      .filter(d => !paidThisMonth.has(d.debtID))
      .map(d => {
        const dueDay = Number(d.dueDate);
        // Clamp to the last day of the month (e.g. due day 31 in February).
        const dueDate = dueDateInMonth(today.getFullYear(), today.getMonth(), dueDay);
        const startDate = parseLocalDate(d.startDate);
        const addedDate = parseLocalDate(d.created_at);
        const effectiveStart =
          startDate && addedDate
            ? startDate > addedDate ? startDate : addedDate
            : startDate || addedDate;
        if (effectiveStart && dueDate < effectiveStart) return null;

        const days = Math.round((dueDate - today) / 86400000);
        const overdue = days < 0;
        const dueSoon = days >= 0 && days <= Number(d.reminderDaysBefore ?? 3);
        return {
          ...d,
          next_due: formatDate(dueDate),
          days,
          overdue,
          due_soon: dueSoon,
          latePreview: calculateLateCharge(d),
        };
      })
      .filter(Boolean);
    res.json({ reminders });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Due-date calendar ----------
app.get('/api/calendar', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

    const now = new Date();
    const year = Number(req.query.year) || now.getFullYear();
    const month = Number(req.query.month) || now.getMonth() + 1;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Year must be between 2000 and 2100.' });
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Month must be between 1 and 12.' });
    }

    const daysInMonth = new Date(year, month, 0).getDate();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentMonthIndex = today.getFullYear() * 12 + today.getMonth();
    const [debts] = await pool.query(
      `SELECT debtID, debtName, debtType, bnplType, monthlyInstallment,
              remainingAmount, dueDate, reminderDaysBefore, startDate, created_at
         FROM debt_details
        WHERE debtorID = ? AND status = 'active'`,
      [debtorId]
    );
    const [payments] = await pool.query(
      `SELECT p.debtID, p.amount, p.paymentDate
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?`,
      [debtorId, year, month]
    );
    const [currentPayments] = await pool.query(
      `SELECT DISTINCT p.debtID
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND p.paymentStatus = 'completed'
          AND YEAR(p.paymentDate) = ? AND MONTH(p.paymentDate) = ?`,
      [debtorId, today.getFullYear(), today.getMonth() + 1]
    );

    const paid = new Set(payments.map((payment) => payment.debtID));
    const paidCurrentMonth = new Set(currentPayments.map((payment) => payment.debtID));

    const events = debts
      .map((debt) => {
        const day = Math.min(Number(debt.dueDate), daysInMonth);
        const dueDate = new Date(year, month - 1, day);
        const addedDate = parseLocalDate(debt.created_at);
        const startDate = parseLocalDate(debt.startDate);
        const effectiveStart =
          addedDate && startDate
            ? addedDate > startDate
              ? addedDate
              : startDate
            : addedDate || startDate;
        // Do not show a due date before the debt existed or before its start date.
        if (effectiveStart && dueDate < effectiveStart) return null;

        // Stop showing due dates once the remaining instalments are exhausted.
        const remaining = Number(debt.remainingAmount || 0);
        const monthly = Number(debt.monthlyInstallment || 0);
        const paymentsLeft = monthly > 0 ? Math.max(0, Math.ceil(remaining / monthly)) : 0;
        const startMonthIndex = effectiveStart
          ? effectiveStart.getFullYear() * 12 + effectiveStart.getMonth()
          : currentMonthIndex;
        let firstPaymentMonthIndex;
        if (paidCurrentMonth.has(debt.debtID)) {
          firstPaymentMonthIndex = currentMonthIndex + 1;
        } else if (startMonthIndex > currentMonthIndex) {
          const dueThisStartMonth = new Date(
            effectiveStart.getFullYear(),
            effectiveStart.getMonth(),
            Math.min(Number(debt.dueDate), new Date(effectiveStart.getFullYear(), effectiveStart.getMonth() + 1, 0).getDate())
          );
          firstPaymentMonthIndex =
            dueThisStartMonth < effectiveStart ? startMonthIndex + 1 : startMonthIndex;
        } else if (
          effectiveStart &&
          startMonthIndex === currentMonthIndex &&
          day < effectiveStart.getDate()
        ) {
          firstPaymentMonthIndex = currentMonthIndex + 1;
        } else {
          firstPaymentMonthIndex = currentMonthIndex;
        }
        const lastPaymentMonthIndex =
          paymentsLeft > 0 ? firstPaymentMonthIndex + paymentsLeft - 1 : -Infinity;
        const monthIndex = year * 12 + (month - 1);
        if (monthIndex > lastPaymentMonthIndex) return null;

        const isPaid = paid.has(debt.debtID);
        return {
          debtID: debt.debtID,
          debtName: debt.debtName,
          debtType: debt.debtType,
          bnplType: debt.bnplType,
          day,
          date: formatDate(dueDate),
          amount: Number(debt.monthlyInstallment || 0),
          remainingAmount: Number(debt.remainingAmount || 0),
          reminderDaysBefore: Number(debt.reminderDaysBefore || 3),
          paid: isPaid,
          overdue: !isPaid && dueDate < today,
        };
      })
      .filter((event) => event !== null)
      .sort((a, b) => a.day - b.day);

    const totalDue = events
      .filter((event) => !event.paid)
      .reduce((sum, event) => sum + event.amount, 0);

    res.json({
      year,
      month,
      daysInMonth,
      events,
      totalDue: round2(totalDue),
      paidTotal: round2(payments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)),
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Report ----------
// Payments for deleted debts are excluded from every report figure/history.
app.get('/api/report', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const [debts] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorId, 'deleted']
    );
    const active = debts.filter(d => d.status === 'active');
    const total = active.reduce((s, d) => s + Number(d.remainingAmount || 0), 0);
    const inst = await totalMonthlyDebtFor(debtorId);
    const [u] = await pool.query('SELECT monthlyIncome FROM debtor WHERE debtorID = ?', [debtorId]);
    const income = Number(u[0]?.monthlyIncome || 0);
    const dti = income > 0
      ? Math.round((inst / income) * 10000) / 100
      : inst > 0 ? 100 : 0;
    const [tot] = await pool.query(
      "SELECT COALESCE(SUM(p.amount), 0) paid, COUNT(*) n FROM payments p JOIN debts d ON d.debtID = p.debtID WHERE d.debtorID = ? AND d.status <> ? AND p.paymentStatus = 'completed'",
      [debtorId, 'deleted']
    );
    const paidTotal = Number(tot[0]?.paid || 0);
    const paymentCount = Number(tot[0]?.n || 0);
    const [recent] = await pool.query(
      "SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName FROM payments p JOIN debts d ON d.debtID = p.debtID WHERE d.debtorID = ? AND d.status <> ? AND p.paymentStatus = 'completed' ORDER BY p.paymentDate DESC, p.paymentID DESC LIMIT 8",
      [debtorId, 'deleted']
    );
    const [cleared] = await pool.query(
      'SELECT COUNT(*) n FROM debts WHERE debtorID = ? AND status = ?',
      [debtorId, 'paid']
    );
    const [paymentHistory] = await pool.query(
      `SELECT p.paymentID, p.amount, p.paymentDate, p.debtID, d.debtName
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> ?
          AND p.paymentStatus = 'completed'
        ORDER BY COALESCE(p.paymentDate, p.scheduledDate) ASC, p.paymentID ASC`,
      [debtorId, 'deleted']
    );
    res.json({
      debts,
      total: Math.round(total * 100) / 100,
      monthlyInst: Math.round(inst * 100) / 100,
      dti,
      paid: paidTotal,
      paymentsCount: paymentCount,
      recent,
      paymentHistory,
      cleared: cleared[0].n
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Calculator / Affordability ----------
// Affordability is DTI-only: the verdict depends on the resulting DTI band,
// not on leftover cash after hypothetical payments.
app.get('/api/calculator', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtType = req.query.debtType === 'PTPTN' ? 'PTPTN' : 'BNPL';
    const bnplType = req.query.bnplType ? String(req.query.bnplType) : 'SPayLater';
    const principalAmount = toAmount(req.query.principalAmount ?? req.query.amount);
    const months = Number(req.query.installmentDuration ?? req.query.months);
    const studyEndDate = req.query.studyEndDate ? String(req.query.studyEndDate) : null;
    const rawMonthly =
      req.query.monthlyInstallment === undefined || req.query.monthlyInstallment === ''
        ? null
        : toAmount(req.query.monthlyInstallment);

    if (debtType === 'PTPTN' && (!studyEndDate || !isDateString(studyEndDate))) {
      return res.status(400).json({ error: 'Please enter a valid PTPTN study end date.' });
    }
    if (studyEndDate && !isDateString(studyEndDate)) {
      return res.status(400).json({ error: 'Study end date must be a valid date (YYYY-MM-DD).' });
    }

    if (!Number.isFinite(principalAmount) || principalAmount <= 0) {
      return res.status(400).json({ error: 'Principal must be greater than 0.' });
    }
    if (!Number.isInteger(months) || months < 1 || months > 600) {
      return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
    }
    if (!isDurationAllowed(debtType, bnplType, months)) {
      return res.status(400).json({
        error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : bnplType}.`,
        code: 'INVALID_DURATION',
      });
    }
    const policy = policyFor(debtType, bnplType);
    if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    const planRate = rateForPlan(debtType, bnplType, months);

    let newInst = rawMonthly;
    if (newInst === null) {
      const totalWithInterest = principalAmount * (1 + (planRate / 100) * (months / 12));
      newInst = round2(totalWithInterest / months);
    }
    if (!Number.isFinite(newInst) || newInst <= 0) {
      return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
    }

    const [debtorRows] = await pool.query(
      'SELECT monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorId]
    );
    if (!debtorRows.length) return res.status(404).json({ error: 'Account not found.' });

    const income = Number(debtorRows[0].monthlyIncome || 0);
    const expenses = Number(debtorRows[0].monthlyExpenses || 0);
    const disposable = income - expenses;
    const { paidThisMonth, incomeAfterExpenses, afterDebtPayments } = await incomeAfterExpensesFor(debtorId, income, expenses);

    const [activeDebts] = await pool.query(
      'SELECT debtName, remainingAmount, monthlyInstallment FROM debts WHERE debtorID = ? AND status = ?',
      [debtorId, 'active']
    );
    const totalMonthlyDebt = await totalMonthlyDebtFor(debtorId);
    const remainingMonthlyDebt = await currentMonthDebtFor(debtorId);
    const currentMonthlyDebt = round2(totalMonthlyDebt);
    const newMonthlyPayment = round2(newInst);
    // Keep the displayed total equal to the two displayed amounts.
    const newTotalMonthlyDebt = round2(currentMonthlyDebt + newMonthlyPayment);
    const currentDti = income > 0
      ? (totalMonthlyDebt / income) * 100
      : totalMonthlyDebt > 0 ? 100 : 0;
    const newDti = income > 0
      ? ((totalMonthlyDebt + newInst) / income) * 100
      : totalMonthlyDebt + newInst > 0 ? 100 : 0;
    const left = afterDebtPayments - remainingMonthlyDebt - newInst;
    const available = afterDebtPayments - remainingMonthlyDebt;

    // Simulate the months until existing debts are paid off and the new debt
    // would fit into a healthy DTI band (35% or below).
    const payoffRows = activeDebts.map((debt) => {
      const monthly = Number(debt.monthlyInstallment || 0);
      const remaining = Number(debt.remainingAmount || 0);
      return {
        debtName: debt.debtName,
        monthly,
        remaining,
        monthsLeft: monthly > 0 ? Math.max(1, Math.ceil(remaining / monthly)) : 600,
      };
    });
    let suggestedWaitMonths = null;
    let manageableWaitMonths = null;
    if (income > 0) {
      for (let offset = 0; offset <= 600; offset += 1) {
        const commitment = payoffRows.reduce(
          (sum, debt) => sum + (debt.monthsLeft > offset ? debt.monthly : 0),
          0
        );
        const projected = ((commitment + newInst) / income) * 100;
        if (manageableWaitMonths === null && projected < 50) manageableWaitMonths = offset;
        if (projected <= 35) {
          suggestedWaitMonths = offset;
          break;
        }
      }
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (debtType === 'PTPTN' && parseLocalDate(studyEndDate) < today) {
      return res.status(400).json({ error: 'Study end date cannot be before today.' });
    }
    const monthKey = (offset) => {
      const date = new Date(today.getFullYear(), today.getMonth() + offset, 1);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    };
    const suggestedDate = suggestedWaitMonths === null ? null : monthKey(suggestedWaitMonths);

    let waiverDeadline = null;
    let waiverEligible = false;
    let timingAdvice = null;
    if (debtType === 'PTPTN' && studyEndDate) {
      const end = parseLocalDate(studyEndDate);
      if (end) {
        const deadline = addMonths(end, 12);
        waiverDeadline = formatDate(deadline);
        waiverEligible = today <= deadline;
        const deadlineMonth = waiverDeadline.slice(0, 7);
        if (newDti <= 35) {
          timingAdvice = `Affordable now. To use the full ujrah waiver, settle the loan in full by ${waiverDeadline}.`;
        } else if (suggestedDate && suggestedDate <= deadlineMonth) {
          timingAdvice = `DTI is projected to be healthy by ${suggestedDate}, which is before the ${waiverDeadline} ujrah waiver deadline.`;
        } else if (suggestedDate) {
          timingAdvice = `DTI is projected to be healthy by ${suggestedDate}, but that is after the ${waiverDeadline} ujrah waiver deadline. A smaller amount or clearing current debt sooner may preserve the waiver.`;
        } else {
          timingAdvice = `No healthy timing was found within the projection. The ujrah waiver deadline is ${waiverDeadline}.`;
        }
      }
    }

    // The first existing debt that will be fully cleared.
    const firstClear = payoffRows
      .slice()
      .sort((a, b) => a.monthsLeft - b.monthsLeft || a.remaining - b.remaining)[0] || null;
    const firstClearDti = firstClear && income > 0
      ? ((
          payoffRows.reduce(
            (sum, debt) => sum + (debt.monthsLeft > firstClear.monthsLeft ? debt.monthly : 0),
            0
          ) + newInst
        ) / income) * 100
      : null;

    let verdict, tone;
    if (newDti >= 50) { verdict = 'Not Recommended'; tone = 'bad'; }
    else if (newDti > 35) { verdict = 'Caution'; tone = 'warn'; }
    else { verdict = 'Affordable'; tone = 'ok'; }

    res.json({
      verdict,
      tone,
      currentDti: Math.round(currentDti * 10) / 10,
      newDti: Math.round(newDti * 10) / 10,
      monthlyIncome: income,
      monthlyExpenses: expenses,
      paidThisMonth,
      incomeAfterExpenses,
      afterDebtPayments,
      disposable: Math.round(disposable * 100) / 100,
      currentMonthlyDebt,
      newMonthlyPayment,
      newTotalMonthlyDebt,
      available: Math.round(available * 100) / 100,
      left: Math.round(left * 100) / 100,
      suggestedWaitMonths,
      manageableWaitMonths,
      suggestedDate,
      studyEndDate,
      waiverDeadline,
      waiverEligible,
      timingAdvice,
      firstClearDebtName: firstClear?.debtName ?? null,
      firstClearDate: firstClear ? monthKey(firstClear.monthsLeft) : null,
      firstClearDti: firstClearDti === null ? null : Math.round(firstClearDti * 10) / 10,
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Fallbacks ----------
app.use((req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}.` });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  serverError(res, err);
});

const port = Number(process.env.PORT) || 3001;
let server;

const start = async () => {
  if (EMAIL_MODE === 'email' && !EMAIL_CONFIGURED) {
    console.warn('EMAIL_MODE=email but BREVO_API_KEY / EMAIL_FROM is missing.');
  }
  if (EMAIL_MODE === 'email') {
    await checkBrevoCredentials();
  }
  try {
    await applySchemaIfRequested();
  } catch (error) {
    console.error('Database setup failed:', error);
    process.exit(1);
  }
  server = app.listen(port, '0.0.0.0', () => console.log(`MyDebt API running on port ${port}`));
};

void start();

const shutdown = () => {
  if (!server) {
    void pool.end().finally(() => process.exit(0));
    return;
  }
  server.close(() => pool.end().finally(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
