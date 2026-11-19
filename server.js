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
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const crypto = require('crypto');
const {
  EMAIL_MODE,
  EMAIL_CONFIGURED,
  checkBrevoCredentials,
  getBrevoCredentialStatus,
  sendVerificationCodeEmail,
  sendPasswordResetEmail,
} = require('./email');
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

const useSsl = String(process.env.DB_SSL || '').toLowerCase() === 'true';
const sslCa = process.env.DB_SSL_CA
  ? process.env.DB_SSL_CA.replace(/\\n/g, '\n')
  : undefined;
const sslConfig = useSsl
  ? {
      minVersion: 'TLSv1.2',
      ...(sslCa ? { ca: sslCa } : {}),
    }
  : undefined;

const dbConfig = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
};

const pool = mysql.createPool({
  ...dbConfig,
  waitForConnections: true,
  connectionLimit: 10,
  maxIdle: 5,
  idleTimeout: 60000,
  enableKeepAlive: true,
  ...(sslConfig ? { ssl: sslConfig } : {}),
});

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

// ---------- Helpers ----------
const isEmail = (v) => typeof v === 'string' && /^\S+@\S+\.\S+$/.test(v);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Creates a 4-digit verification/reset code, e.g. "0042". */
const makeCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
const toDebtorId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
};

// True when the value is a real YYYY-MM-DD calendar date.
const isDateString = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

// MySQL DECIMAL columns arrive as strings, so normalise before doing maths.
const toAmount = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

const isValidProvider = (v) => typeof v === 'string' && BNPL_PROVIDERS.includes(v);

// Day-of-month that actually exists in the given month (e.g. 31 -> 28/29/30).
const dueDateInMonth = (year, month, day) => {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(Math.max(1, day), lastDay));
};

// Local YYYY-MM-DD (toISOString would shift the date in UTC+ timezones).
const formatDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Parses a MySQL DATE/DATETIME value as a local calendar day, without UTC shifts.
const parseLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const text = String(value).slice(0, 10);
  const [year, month, day] = text.split('-').map(Number);
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day);
};

const firstDueDateFor = (start, dueDay) => {
  let due = dueDateInMonth(start.getFullYear(), start.getMonth(), dueDay);
  if (due < start) due = dueDateInMonth(start.getFullYear(), start.getMonth() + 1, dueDay);
  return due;
};

// Counts instalments whose due date has already passed. A due date today is
// treated as the current instalment, not as an already-paid one.
const countElapsedInstallments = (start, dueDay, duration, today) => {
  let due = firstDueDateFor(start, dueDay);
  let count = 0;
  while (count < duration && due < today) {
    count += 1;
    due = dueDateInMonth(due.getFullYear(), due.getMonth() + 1, dueDay);
  }
  return count;
};

/**
 * Keep the current month's scheduled payment rows in sync.
 * Upcoming/current due rows are `pending`; rows whose due date has passed are
 * `overdue`. Logging a payment turns that row into `completed`.
 */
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

// Monthly debt commitment for the current calendar month: active debts that
// are due this month and have not already been paid.
const currentMonthDebtFor = async (debtorId) => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const [debts] = await pool.query(
    `SELECT debtID, monthlyInstallment, dueDate, startDate, created_at
       FROM debts
      WHERE debtorID = ? AND status = 'active'`,
    [debtorId]
  );
  const [payments] = await pool.query(
    `SELECT DISTINCT p.debtID
       FROM payments p
       JOIN debts d ON d.debtID = p.debtID
      WHERE d.debtorID = ?
        AND d.status <> 'deleted'
        AND p.paymentStatus = 'completed'
        AND YEAR(p.paymentDate) = ?
        AND MONTH(p.paymentDate) = ?`,
    [debtorId, year, month + 1]
  );
  const paid = new Set(payments.map((payment) => payment.debtID));

  let total = 0;
  for (const debt of debts) {
    if (paid.has(debt.debtID)) continue;
    const dueDay = Math.min(Number(debt.dueDate || 1), daysInMonth);
    const dueDate = new Date(year, month, dueDay);
    const addedDate = parseLocalDate(debt.created_at);
    const startDate = parseLocalDate(debt.startDate);
    const effectiveStart =
      addedDate && startDate
        ? addedDate > startDate
          ? addedDate
          : startDate
        : addedDate || startDate;
    if (effectiveStart && dueDate < effectiveStart) continue;
    total += Number(debt.monthlyInstallment || 0);
  }
  return round2(total);
};

/** Total monthly instalments for all active debts (DTI numerator). */
const totalMonthlyDebtFor = async (debtorId) => {
  const [rows] = await pool.query(
    `SELECT COALESCE(SUM(monthlyInstallment), 0) total
       FROM debts
      WHERE debtorID = ? AND status = 'active'`,
    [debtorId]
  );
  return round2(Number(rows[0]?.total || 0));
};

/** SDD method: calculateDTI(). */
const calculateDTI = (monthlyIncome, totalMonthlyDebt) => {
  const income = Number(monthlyIncome || 0);
  const debt = Number(totalMonthlyDebt || 0);
  const dti = income > 0
    ? Math.round((debt / income) * 10000) / 100
    : debt > 0 ? 100 : 0;
  let level = 'Healthy';
  if (dti >= 50) level = 'High Risk';
  else if (dti > 35) level = 'Caution';
  return { dti, level };
};

/** SDD method: calculatePaymentPriority(). */
const calculatePaymentPriority = (debts) => {
  const avalanche = [...debts].sort(
    (a, b) =>
      Number(b.interestRate) - Number(a.interestRate) ||
      Number(a.remainingAmount) - Number(b.remainingAmount)
  );
  const snowball = [...debts].sort(
    (a, b) =>
      Number(a.remainingAmount) - Number(b.remainingAmount) ||
      Number(b.interestRate) - Number(a.interestRate)
  );
  return { avalanche, snowball };
};

/** Total payments logged this calendar month (budget view only). */
const currentMonthPaidTotalFor = async (debtorId) => {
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
    [debtorId, now.getFullYear(), now.getMonth() + 1]
  );
  return round2(Number(rows[0]?.paid || 0));
};

/** Budget-only figures returned alongside DTI; never used to calculate DTI. */
const incomeAfterExpensesFor = async (debtorId, income, expenses) => {
  const paidThisMonth = await currentMonthPaidTotalFor(debtorId);
  const incomeAfterExpenses = Math.max(0, round2(Number(income) - Number(expenses)));
  const afterDebtPayments = Math.max(0, round2(incomeAfterExpenses - paidThisMonth));
  return { paidThisMonth, incomeAfterExpenses, afterDebtPayments };
};

// In-memory verification/reset codes, keyed by email.
// Codes expire after 10 minutes; resend is limited to once every 30 seconds.
const pending = new Map();
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 30 * 1000;

const round2 = (n) => Math.round(n * 100) / 100;

// Debt policies owned by the backend. The client never chooses the rate.
// annualRate is a percentage per year; lateCharge is a flat late fee.
// penalty is the human-readable consequence stored in the subtype tables.
const PTPTN_DURATIONS = Array.from({ length: 16 }, (_, index) => (index + 5) * 12);
const MONTHLY_DURATIONS = Array.from({ length: 48 }, (_, index) => index + 1);

const DEBT_POLICIES = {
  // PTPTN uses the Ujrah scheme. The 12-month full-settlement ujrah waiver is
  // derived from studyEndDate by the API; it is not stored as a debt column.
  PTPTN: {
    label: 'PTPTN',
    annualRate: 1.0,
    lateCharge: 0,
    penalty: 'CCRIS record will be affected',
    durationOptions: PTPTN_DURATIONS,
    freeOptionLabel: 'Full ujrah waiver if the whole loan is settled within 12 months after studies end',
  },
  SPayLater: {
    label: 'SPayLater',
    annualRate: 3.6,
    lateCharge: 10,
    penalty: 'Account will be frozen',
    durationOptions: MONTHLY_DURATIONS,
    freeDurations: [1],
    freeOptionLabel: '0% for a 1-month plan',
  },
  // Atome is interest-free when paid on time; late fees still apply.
  Atome: {
    label: 'Atome',
    annualRate: 0,
    lateCharge: 23,
    lateChargeCapOverdue: true,
    penalty: 'Account may be restricted',
    durationOptions: [3, 6, 9, 12],
    freeOptionLabel: 'Interest-free if paid on time',
  },
  // GrabPayLater is free for a 4-installment plan when paid on time.
  GrabPayLater: {
    label: 'GrabPayLater',
    annualRate: 3.8,
    lateCharge: 0,
    lateFeeRate: 1,
    lateInterestRate: 1.25,
    penalty: 'Account may be restricted',
    durationOptions: [4, 8, 12],
    freeDurations: [4],
    freeOptionLabel: '4 installments with no interest or fees if paid on time',
  },
};
const BNPL_PROVIDERS = ['SPayLater', 'Atome', 'GrabPayLater'];
const DEFAULT_POLICY = {
  annualRate: 3,
  lateCharge: 5,
  penalty: 'Late payment penalty applies',
};
const policyFor = (debtType, provider) =>
  debtType === 'PTPTN' ? DEBT_POLICIES.PTPTN : DEBT_POLICIES[provider] || null;
const policyForDebt = (debt) => policyFor(debt.debtType, debt.bnplType) || DEFAULT_POLICY;

const durationOptionsFor = (debtType, provider) => {
  const policy = policyFor(debtType, provider);
  return Array.isArray(policy?.durationOptions) ? policy.durationOptions : null;
};

const isDurationAllowed = (debtType, provider, duration) => {
  const options = durationOptionsFor(debtType, provider);
  return !options || options.includes(Number(duration));
};

// The rate is determined by provider and installment duration. Free-plan markers are
// derived here and never stored as a separate database column.
const rateForPlan = (debtType, provider, duration) => {
  const policy = policyFor(debtType, provider);
  if (!policy) return null;
  if (Array.isArray(policy.freeDurations) && policy.freeDurations.includes(Number(duration))) {
    return 0;
  }
  return Number(policy.annualRate);
};

const addMonths = (date, months) =>
  new Date(date.getFullYear(), date.getMonth() + months, date.getDate());

/** Derived free/waiver marker. No separate database flag is stored. */
const freeOptionForDebt = (debt) => {
  const policy = policyForDebt(debt);
  if (debt.debtType === 'PTPTN') {
    const end = parseLocalDate(debt.studyEndDate);
    if (!end) {
      return {
        eligible: false,
        deadline: null,
        label: 'Add your study end date to check the 12-month ujrah waiver.',
      };
    }
    const deadline = addMonths(end, 12);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return {
      eligible: today <= deadline,
      deadline: formatDate(deadline),
      label: `Full ujrah waiver if the whole loan is settled by ${formatDate(deadline)}.`,
    };
  }

  const planFree =
    Array.isArray(policy.freeDurations) && policy.freeDurations.includes(Number(debt.installmentDuration));
  const atomeFree = debt.bnplType === 'Atome';
  return {
    eligible: planFree || atomeFree,
    deadline: null,
    label: policy.freeOptionLabel || '',
  };
};

/**
 * Stored snapshot of the BNPL policy values.
 * lateCharge is the flat fee stored in debt_bnpl; the live calculation uses
 * the debt's stored lateCharge when present, and policy rates for percentage-
 * based providers such as GrabPayLater.
 */
const bnplPolicyValues = (provider) => {
  const policy = DEBT_POLICIES[provider] || DEFAULT_POLICY;
  return {
    lateCharge: round2(Number(policy.lateCharge || 0)),
    penalty: String(policy.penalty || ''),
  };
};

// Calculates the base payment plus the fee that applies if this payment is late.
// The fee is calculated even when the debt is not overdue yet so the client can
// show the "if late" total before the user confirms.
const calculateLateCharge = (debt, options = {}) => {
  const policy = policyForDebt(debt);
  const remaining = Math.max(0, Number(debt.remainingAmount || 0));
  const requested =
    options.amount === undefined || options.amount === null
      ? Number(debt.monthlyInstallment || 0)
      : Number(options.amount);
  const baseAmount = round2(Math.max(0, Math.min(requested || remaining, remaining)));
  const overdueAmount = round2(Number(debt.monthlyInstallment || baseAmount || 0));
  const remainingAfter = Math.max(0, round2(remaining - baseAmount));

  // Use the debt's stored lateCharge when available, falling back to the
  // current policy for older rows. Percentage-based providers still use rates.
  const flatLateCharge = Number(debt.lateCharge ?? policy.lateCharge ?? 0);

  let lateFee = 0;
  if (policy.lateFeeRate) {
    lateFee = round2(
      (Number(policy.lateFeeRate) / 100) * overdueAmount +
        (Number(policy.lateInterestRate || 0) / 100) * remainingAfter
    );
  } else if (flatLateCharge > 0) {
    lateFee = round2(
      policy.lateChargeCapOverdue
        ? Math.min(flatLateCharge, overdueAmount)
        : flatLateCharge
    );
  }

  let isLate;
  if (options.paidOnTime === true) isLate = false;
  else if (options.paidOnTime === false) isLate = true;
  else {
    const day = options.paymentDate
      ? Number(String(options.paymentDate).slice(8, 10))
      : new Date().getDate();
    isLate = day > Number(debt.dueDate || 0);
  }

  return {
    baseAmount,
    lateFee,
    totalIfOnTime: baseAmount,
    totalIfLate: round2(baseAmount + lateFee),
    isLate,
    overdueAmount,
    policy: policy.label,
  };
};

// Makes sure the three numbers tell the same story:
// monthly payment x duration should cover the principal, plus the policy rate
// within a sensible tolerance.
const debtNumbersError = (principal, monthly, duration, annualRate) => {
  if (!Number.isFinite(principal) || !Number.isFinite(monthly) || !Number.isInteger(duration) || duration < 1) {
    return null;
  }
  const totalPaid = monthly * duration;
  const expectedTotal = principal * (1 + (annualRate / 100) * (duration / 12));
  const expectedMonthly = expectedTotal / duration;

  if (totalPaid < principal) {
    return `The total of your monthly payments (RM ${round2(totalPaid)}) is less than the principal (RM ${round2(principal)}). Increase the monthly payment or the duration.`;
  }
  if (monthly < expectedMonthly * 0.8) {
    return `Monthly payment looks too low. For RM ${round2(principal)} over ${duration} months at ${annualRate}% p.a., it should be around RM ${round2(expectedMonthly)} per month.`;
  }
  if (monthly > expectedMonthly * 1.2) {
    return `Monthly payment looks too high. For RM ${round2(principal)} over ${duration} months at ${annualRate}% p.a., it should be around RM ${round2(expectedMonthly)} per month.`;
  }
  return null;
};


setInterval(() => {
  const now = Date.now();
  for (const [email, p] of pending) if (p.expiresAt < now) pending.delete(email);
}, 60 * 1000);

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

// ---------- Register + verify ----------
app.post('/api/register', async (req, res) => {
  try {
    const debtorName = String(req.body.debtorName || '').trim();
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const debtorPassword = String(req.body.debtorPassword || '');

    if (!debtorName) return res.status(400).json({ error: 'Please enter your full name.' });
    if (debtorName.length > 100) return res.status(400).json({ error: 'Full name must be 100 characters or fewer.' });
    if (!isEmail(debtorEmail) || debtorEmail.length > 120) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (debtorPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    const [existing] = await pool.query('SELECT debtorID FROM debtor WHERE debtorEmail = ?', [debtorEmail]);
    if (existing.length > 0) return res.status(409).json({ error: 'An account with this email already exists.' });

    const old = pending.get(debtorEmail);
    if (old && Date.now() - old.sentAt < RESEND_COOLDOWN_MS) {
      return res.status(429).json({ error: 'Please wait a few seconds before requesting another code.' });
    }

    const code = makeCode();
    pending.set(debtorEmail, {
      debtorName,
      hash: await bcrypt.hash(debtorPassword, 10),
      codeHash: sha256(code),
      attempts: 0,
      expiresAt: Date.now() + CODE_TTL_MS,
      sentAt: Date.now(),
    });

    if (EMAIL_MODE === 'email') {
      try {
        await sendVerificationCodeEmail(debtorEmail, code, 10);
      } catch (emailError) {
        pending.delete(debtorEmail);
        logEmailFailure('Verification email failed', emailError);
        return res.status(502).json({
          error: emailFailureMessage('verification'),
          code: 'EMAIL_SEND_FAILED',
        });
      }
      return res.json({ ok: true, delivery: 'email' });
    }

    // Local mode: no email is sent. The code goes back to the app and is
    // shown as a device notification / on-screen fallback.
    console.log(`[DEMO] signup code for ${debtorEmail}: ${code}`);
    res.json({ ok: true, delivery: 'device', devCode: code });
  } catch (err) {
    serverError(res, err);
  }
});

app.post('/api/register/verify', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const invalid = () => res.status(400).json({ error: 'Invalid or expired code.' });

    if (!debtorEmail || !/^\d{4}$/.test(code)) return invalid();

    const p = pending.get(debtorEmail);
    if (!p || p.expiresAt < Date.now()) {
      pending.delete(debtorEmail);
      return invalid();
    }

    if (p.attempts >= 5) {
      pending.delete(debtorEmail);
      return res.status(429).json({ error: 'Too many wrong attempts. Please register again.' });
    }

    if (sha256(code) !== p.codeHash) {
      p.attempts += 1;
      return invalid();
    }

    let result;
    try {
      [result] = await pool.query(
        'INSERT INTO debtor (debtorName, debtorEmail, debtorPassword) VALUES (?, ?, ?)',
        [p.debtorName, debtorEmail, p.hash]
      );
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') {
        pending.delete(debtorEmail);
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      throw e;
    }
    pending.delete(debtorEmail);

    res.status(201).json({
      user: {
        debtorID: result.insertId,
        debtorName: p.debtorName,
        debtorEmail,
        monthlyIncome: null,
        monthlyExpenses: null,
      },
    });
  } catch (err) {
    serverError(res, err);
  }
});

app.post('/api/register/resend', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const p = pending.get(debtorEmail);
    if (!p || p.expiresAt < Date.now()) {
      pending.delete(debtorEmail);
      return res.status(400).json({ error: 'Session expired. Please register again.' });
    }
    if (Date.now() - p.sentAt < RESEND_COOLDOWN_MS) {
      return res.status(429).json({ error: 'Please wait a few seconds before requesting another code.' });
    }

    const code = makeCode();
    if (EMAIL_MODE === 'email') {
      try {
        await sendVerificationCodeEmail(debtorEmail, code, 10);
      } catch (emailError) {
        logEmailFailure('Verification email resend failed', emailError);
        return res.status(502).json({
          error: emailFailureMessage('verification'),
          code: 'EMAIL_SEND_FAILED',
        });
      }
    } else {
      console.log(`[DEMO] resend code for ${debtorEmail}: ${code}`);
    }

    p.codeHash = sha256(code);
    p.attempts = 0;
    p.sentAt = Date.now();
    p.expiresAt = Date.now() + CODE_TTL_MS;

    res.json(
      EMAIL_MODE === 'email'
        ? { ok: true, delivery: 'email' }
        : { ok: true, delivery: 'device', devCode: code }
    );
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Log in ----------
app.post('/api/login', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const debtorPassword = String(req.body.debtorPassword || '');

    if (!debtorEmail || !debtorPassword) return res.status(400).json({ error: 'Please enter your email and password.' });

    const [rows] = await pool.query(
      `SELECT debtorID, debtorName, debtorEmail, debtorPassword,
              monthlyIncome, monthlyExpenses
         FROM debtor WHERE debtorEmail = ?`,
      [debtorEmail]
    );
    const user = rows[0];

    const ok = user && (await bcrypt.compare(debtorPassword, user.debtorPassword));
    if (!ok) return res.status(401).json({ error: 'Incorrect email or password.' });

    res.json({
      user: {
        debtorID: user.debtorID,
        debtorName: user.debtorName,
        debtorEmail: user.debtorEmail,
        monthlyIncome: user.monthlyIncome,
        monthlyExpenses: user.monthlyExpenses,
      },
    });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Forgot / reset password ----------
app.post('/api/forgot-password', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    if (!isEmail(debtorEmail)) return res.status(400).json({ error: 'Please enter a valid email address.' });

    const [rows] = await pool.query('SELECT debtorID FROM debtor WHERE debtorEmail = ?', [debtorEmail]);
    let devCode;

    if (rows.length) {
      const code = makeCode();
      await pool.query(
        `UPDATE debtor
            SET reset_token = ?,
                reset_expires = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
                reset_attempts = 0
          WHERE debtorID = ?`,
        [sha256(code), rows[0].debtorID]
      );

      if (EMAIL_MODE === 'email') {
        try {
          await sendPasswordResetEmail(debtorEmail, code, 30);
        } catch (emailError) {
          await pool.query(
            'UPDATE debtor SET reset_token = NULL, reset_expires = NULL, reset_attempts = 0 WHERE debtorID = ?',
            [rows[0].debtorID]
          );
          logEmailFailure('Password reset email failed', emailError);
          return res.status(502).json({
            error: emailFailureMessage('reset'),
            code: 'EMAIL_SEND_FAILED',
          });
        }
      } else {
        console.log(`[DEMO] reset code for ${debtorEmail}: ${code}`);
        devCode = code;
      }
    }

    res.json(
      EMAIL_MODE === 'email'
        ? { ok: true, delivery: 'email' }
        : { ok: true, delivery: 'device', devCode }
    );
  } catch (err) {
    serverError(res, err);
  }
});

app.post('/api/reset-password/verify', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const invalid = () => res.status(400).json({ error: 'Invalid or expired code.' });

    if (!debtorEmail || !/^\d{4}$/.test(code)) return invalid();

    const [rows] = await pool.query(
      `SELECT debtorID, reset_token, reset_attempts
         FROM debtor
        WHERE debtorEmail = ? AND reset_token IS NOT NULL AND reset_expires > NOW()`,
      [debtorEmail]
    );
    const user = rows[0];
    if (!user || user.reset_attempts >= 5) return invalid();

    if (sha256(code) !== user.reset_token) {
      await pool.query('UPDATE debtor SET reset_attempts = reset_attempts + 1 WHERE debtorID = ?', [user.debtorID]);
      return invalid();
    }

    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const debtorEmail = String(req.body.debtorEmail || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const debtorPassword = String(req.body.debtorPassword || '');
    const invalid = () => res.status(400).json({ error: 'Invalid or expired code.' });

    if (!debtorEmail || !/^\d{4}$/.test(code)) return invalid();
    if (debtorPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    const [rows] = await pool.query(
      `SELECT debtorID, reset_token, reset_attempts
         FROM debtor
        WHERE debtorEmail = ? AND reset_token IS NOT NULL AND reset_expires > NOW()`,
      [debtorEmail]
    );
    const user = rows[0];
    if (!user || user.reset_attempts >= 5) return invalid();

    if (sha256(code) !== user.reset_token) {
      await pool.query('UPDATE debtor SET reset_attempts = reset_attempts + 1 WHERE debtorID = ?', [user.debtorID]);
      return invalid();
    }

    const hash = await bcrypt.hash(debtorPassword, 10);
    await pool.query(
      `UPDATE debtor
          SET debtorPassword = ?, reset_token = NULL, reset_expires = NULL, reset_attempts = 0
        WHERE debtorID = ?`,
      [hash, user.debtorID]
    );
    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Profile ----------
app.post('/api/profile', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

    const [rows] = await pool.query(
      'SELECT debtorID, debtorName, debtorEmail, monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Account not found.' });

    res.json({ profile: rows[0] });
  } catch (err) {
    serverError(res, err);
  }
});

app.post('/api/profile/update', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    if (req.body.monthlyIncome === undefined && req.body.monthlyExpenses === undefined) {
      return res.status(400).json({ error: 'Nothing to update.' });
    }

    const rawIncome = String(req.body.monthlyIncome ?? '').replace(/,/g, '').trim();
    const rawExpenses = String(req.body.monthlyExpenses ?? '').replace(/,/g, '').trim();

    let income = null;
    if (rawIncome !== '') {
      income = Number(rawIncome);
      if (!Number.isFinite(income) || income < 0 || income >= 100000000) {
        return res.status(400).json({ error: 'Monthly income must be a valid number.' });
      }
    }

    let expenses = null;
    if (rawExpenses !== '') {
      expenses = Number(rawExpenses);
      if (!Number.isFinite(expenses) || expenses < 0 || expenses >= 100000000) {
        return res.status(400).json({ error: 'Monthly expenses must be a valid number.' });
      }
    }

    await pool.query('UPDATE debtor SET monthlyIncome = ?, monthlyExpenses = ? WHERE debtorID = ?', [
      income,
      expenses,
      debtorId,
    ]);

    const [rows] = await pool.query(
      'SELECT debtorID, debtorName, debtorEmail, monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Account not found.' });

    res.json({ profile: rows[0] });
  } catch (err) {
    serverError(res, err);
  }
});

// Password changes require the current password. Forgotten passwords use the
// 4-digit /api/forgot-password + /api/reset-password flow instead.
app.post('/api/profile/password', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');

    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    if (!currentPassword) return res.status(400).json({ error: 'Please enter your current password.' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });

    const [rows] = await pool.query('SELECT debtorPassword FROM debtor WHERE debtorID = ?', [debtorId]);
    if (!rows.length) return res.status(404).json({ error: 'Account not found.' });

    const matches = await bcrypt.compare(currentPassword, rows[0].debtorPassword);
    if (!matches) {
      return res.status(401).json({
        error: 'Current password is incorrect. Use "Forgot password?" if you cannot remember it.',
      });
    }
    if (await bcrypt.compare(newPassword, rows[0].debtorPassword)) {
      return res.status(400).json({ error: 'Your new password must be different from the current password.' });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE debtor SET debtorPassword = ? WHERE debtorID = ?', [hash, debtorId]);
    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

// ---------- Debts ----------
// Policies (interest rate + late fee) are owned by the backend.
// The client only reads them; it never submits a rate.
const getDebtPoliciesHandler = (req, res) => {
  const providers = BNPL_PROVIDERS.map((name) => ({
    name,
    ...DEBT_POLICIES[name],
  }));
  res.json({
    ptptn: { name: 'PTPTN', ...DEBT_POLICIES.PTPTN },
    bnplProviders: providers,
    reminderOptions: [3, 7],
  });
};
app.get('/api/debt-policies', getDebtPoliciesHandler);

/**
 * Create a debt.
 * Rules enforced here:
 * - profile must have income + expenses (PROFILE_INCOMPLETE otherwise);
 * - debt name must be unique per user;
 * - rate is chosen from the backend policy, not the request.
 */
app.post('/api/debts', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });

    const [profile] = await connection.query(
      'SELECT monthlyIncome, monthlyExpenses FROM debtor WHERE debtorID = ?',
      [debtorId]
    );
    if (!profile.length) return res.status(404).json({ error: 'Account not found.' });
    if (profile[0].monthlyIncome === null || profile[0].monthlyExpenses === null) {
      return res.status(409).json({
        error: 'Please complete your profile with your monthly income and expenses before adding a debt.',
        code: 'PROFILE_INCOMPLETE',
      });
    }

    const name = String(req.body.debtName || '').trim();
    const debtType = ['PTPTN', 'BNPL'].includes(req.body.debtType) ? req.body.debtType : 'BNPL';
    const bnplType = req.body.bnplType ? String(req.body.bnplType) : (debtType === 'BNPL' ? 'SPayLater' : null);
    const principalAmount = toAmount(req.body.principalAmount);
    const initialRemaining = req.body.remainingAmount === undefined ? principalAmount : toAmount(req.body.remainingAmount);
    let monthlyInstallment =
      req.body.monthlyInstallment === undefined || req.body.monthlyInstallment === ''
        ? null
        : toAmount(req.body.monthlyInstallment);
    const startDate = req.body.startDate ? String(req.body.startDate) : null;
    const dueDate = Number(req.body.dueDate);
    const installmentDuration = Number(req.body.installmentDuration);
    const reminderDaysBefore = Number(req.body.reminderDaysBefore ?? 3);
    const notes = req.body.notes ? String(req.body.notes) : null;
    const institutionName = req.body.institutionName ? String(req.body.institutionName) : null;
    const studyLevel = req.body.studyLevel ? String(req.body.studyLevel) : null;
    const studyEndDate = req.body.studyEndDate ? String(req.body.studyEndDate) : null;

    if (!name) return res.status(400).json({ error: 'Please enter a debt name.' });
    if (name.length > 100) return res.status(400).json({ error: 'Debt name must be 100 characters or fewer.' });
    if (!Number.isFinite(principalAmount) || principalAmount <= 0) return res.status(400).json({ error: 'Principal must be greater than 0.' });
    if (!Number.isFinite(initialRemaining) || initialRemaining <= 0) return res.status(400).json({ error: 'Remaining amount must be greater than 0.' });
    if (!Number.isInteger(dueDate) || dueDate < 1 || dueDate > 31) return res.status(400).json({ error: 'Due date must be between 1 and 31.' });
    if (!Number.isInteger(installmentDuration) || installmentDuration < 1 || installmentDuration > 600) {
      return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
    }
    if (!isDurationAllowed(debtType, bnplType, installmentDuration)) {
      const options = durationOptionsFor(debtType, bnplType) || [];
      return res.status(400).json({
        error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : bnplType}.`,
        code: 'INVALID_DURATION',
        allowedDurations: options,
      });
    }
    if (!Number.isInteger(reminderDaysBefore) || reminderDaysBefore < 0 || reminderDaysBefore > 14) {
      return res.status(400).json({ error: 'Reminder days must be between 0 and 14.' });
    }
    if (!startDate) return res.status(400).json({ error: 'Please choose a start date.' });
    if (!isDateString(startDate)) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
    const start = parseLocalDate(startDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (!start) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
    if (start > today) {
      return res.status(400).json({
        error: 'Start date cannot be tomorrow or in the future.',
        code: 'START_DATE_FUTURE',
      });
    }
    if (notes && notes.length > 255) return res.status(400).json({ error: 'Notes must be 255 characters or fewer.' });
    if (debtType === 'PTPTN') {
      if (!institutionName) return res.status(400).json({ error: 'Please enter the institution name for PTPTN.' });
      if (!studyLevel) return res.status(400).json({ error: 'Please enter the study level for PTPTN.' });
      if (!studyEndDate || !isDateString(studyEndDate)) {
        return res.status(400).json({ error: 'Please enter a valid PTPTN study end date.' });
      }
      if (institutionName.length > 120) return res.status(400).json({ error: 'Institution name must be 120 characters or fewer.' });
      if (studyLevel.length > 60) return res.status(400).json({ error: 'Study level must be 60 characters or fewer.' });
    }
    if (debtType === 'BNPL' && !isValidProvider(bnplType)) return res.status(400).json({ error: 'Please choose a valid BNPL provider.' });

    const policy = policyFor(debtType, bnplType);
    if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    const interestRate = rateForPlan(debtType, bnplType, installmentDuration);

    // If the client leaves the monthly payment blank, the backend calculates
    // it from the principal, duration and provider interest rate.
    if (monthlyInstallment === null) {
      const totalWithInterest = principalAmount * (1 + (interestRate / 100) * (installmentDuration / 12));
      monthlyInstallment = round2(totalWithInterest / installmentDuration);
    }
    if (!Number.isFinite(monthlyInstallment) || monthlyInstallment <= 0) {
      return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
    }

    const numbersError = debtNumbersError(principalAmount, monthlyInstallment, installmentDuration, interestRate);
    if (numbersError) {
      return res.status(400).json({ error: numbersError, code: 'INVALID_DEBT_NUMBERS' });
    }

    // If the debt started in the past, instalments that were already due are
    // treated as paid and deducted from the outstanding balance.
    const elapsedInstallments = countElapsedInstallments(start, dueDate, installmentDuration, today);
    if (elapsedInstallments >= installmentDuration) {
      return res.status(400).json({
        error: 'This debt would already be fully paid based on its start date and duration.',
        code: 'DEBT_ALREADY_PAID',
      });
    }
    const deductedAmount = round2(elapsedInstallments * monthlyInstallment);
    const remainingAmount = round2(Math.max(0, initialRemaining - deductedAmount));
    if (remainingAmount <= 0) {
      return res.status(400).json({
        error: 'This debt would already be fully paid based on its start date and monthly payment.',
        code: 'DEBT_ALREADY_PAID',
      });
    }

    const [duplicates] = await connection.query(
      'SELECT debtID FROM debts WHERE debtorID = ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)',
      [debtorId, 'deleted', name]
    );
    if (duplicates.length) {
      return res.status(409).json({ error: 'You already have a debt with this name. Choose a different name.' });
    }

    await connection.beginTransaction();
    // debtType and bnplType live in the subtype tables, not in debts.
    const [result] = await connection.query(
      `INSERT INTO debts (debtorID, debtName, principalAmount, remainingAmount, interestRate, monthlyInstallment, startDate, dueDate, reminderDaysBefore, installmentDuration, notes, status, penalty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [debtorId, name, principalAmount, remainingAmount, interestRate, monthlyInstallment, startDate, dueDate, reminderDaysBefore, installmentDuration, notes, policy.penalty || '']
    );
    const debtId = result.insertId;
    if (debtType === 'BNPL') {
      const lateValues = bnplPolicyValues(bnplType);
      await connection.query(
        'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
        [debtId, bnplType, lateValues.lateCharge]
      );
    } else {
      await connection.query(
        'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
        [debtId, institutionName, studyLevel, studyEndDate]
      );
    }
    await connection.commit();
    await syncScheduledPayment(debtorId);
    const [rows] = await pool.query('SELECT * FROM debt_details WHERE debtID = ?', [debtId]);
    const debt = rows[0];
    res.status(201).json({
      debt: { ...debt, freeOption: freeOptionForDebt(debt) },
      elapsedInstallments,
      deductedAmount,
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
});

app.get('/api/debts', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    await syncScheduledPayment(debtorId);
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtorID = ? AND status <> ? ORDER BY created_at DESC',
      [debtorId, 'deleted']
    );
    const now = new Date();
    const monthKey = (date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const currentKey = monthKey(now);
    const previousKey = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const [paymentRows] = await pool.query(
      `SELECT p.debtID, p.paymentStatus, p.paymentDate,
              DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') AS monthKey
         FROM payments p
         JOIN debts d ON d.debtID = p.debtID
        WHERE d.debtorID = ? AND d.status <> 'deleted'
          AND COALESCE(p.paymentDate, p.scheduledDate) IS NOT NULL
          AND DATE_FORMAT(COALESCE(p.paymentDate, p.scheduledDate), '%Y-%m') IN (?, ?)`,
      [debtorId, currentKey, previousKey]
    );
    const statusPriority = { completed: 3, overdue: 2, pending: 1 };
    const statusByMonth = new Map();
    const paymentDatesByMonth = new Map();
    for (const payment of paymentRows) {
      const months = statusByMonth.get(payment.debtID) || {};
      const previous = months[payment.monthKey];
      if (!previous || statusPriority[payment.paymentStatus] > statusPriority[previous]) {
        months[payment.monthKey] = payment.paymentStatus;
      }
      statusByMonth.set(payment.debtID, months);
      if (payment.paymentStatus === 'completed' && payment.paymentDate) {
        const dates = paymentDatesByMonth.get(payment.debtID) || {};
        dates[payment.monthKey] = payment.paymentDate;
        paymentDatesByMonth.set(payment.debtID, dates);
      }
    }
    res.json({
      debts: rows.map((debt) => {
        const months = statusByMonth.get(debt.debtID) || {};
        return {
          ...debt,
          currentPaymentStatus: months[currentKey] ?? null,
          paymentStatusByMonth: months,
          paymentDatesByMonth: paymentDatesByMonth.get(debt.debtID) || {},
          latePreview: calculateLateCharge(debt),
          freeOption: freeOptionForDebt(debt),
        };
      }),
    });
  } catch (err) {
    serverError(res, err);
  }
});

app.get('/api/debts/:id', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const [rows] = await pool.query(
      'SELECT * FROM debt_details WHERE debtID = ? AND debtorID = ? AND status <> ? ORDER BY debtID DESC LIMIT 1',
      [req.params.id, debtorId, 'deleted']
    );
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const debt = rows[0];
    res.json({
      debt: {
        ...debt,
        latePreview: calculateLateCharge(debt),
        freeOption: freeOptionForDebt(debt),
      },
    });
  } catch (err) {
    serverError(res, err);
  }
});

const updateDebt = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    if (!Number.isInteger(debtId) || debtId <= 0) return res.status(400).json({ error: 'Invalid debt.' });

    const [rows] = await connection.query(
      'SELECT * FROM debt_details WHERE debtID = ? AND debtorID = ? AND status <> ?',
      [debtId, debtorId, 'deleted']
    );
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const current = rows[0];
    if (current.status === 'paid') {
      return res.status(400).json({ error: 'Paid-off debts cannot be updated.' });
    }

    const sets = [];
    const vals = [];
    const provided = (key) => req.body[key] !== undefined && req.body[key] !== null && req.body[key] !== '';

    // The type is derived from the subtype tables; it is never stored in debts.
    let debtType = current.debtType;
    if (provided('debtType')) {
      if (!['PTPTN', 'BNPL'].includes(req.body.debtType)) {
        return res.status(400).json({ error: 'Debt type must be PTPTN or BNPL.' });
      }
      debtType = req.body.debtType;
    }

    if (provided('debtName')) {
      const name = String(req.body.debtName).trim();
      if (!name) return res.status(400).json({ error: 'Please enter a debt name.' });
      if (name.length > 100) return res.status(400).json({ error: 'Debt name must be 100 characters or fewer.' });
      const [duplicates] = await connection.query(
        'SELECT debtID FROM debts WHERE debtorID = ? AND debtID <> ? AND status <> ? AND LOWER(TRIM(debtName)) = LOWER(?)',
        [debtorId, debtId, 'deleted', name]
      );
      if (duplicates.length) {
        return res.status(409).json({ error: 'You already have a debt with this name. Choose a different name.' });
      }
      sets.push('debtName = ?');
      vals.push(name);
    }
    if (provided('principalAmount')) {
      const amount = toAmount(req.body.principalAmount);
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Principal must be greater than 0.' });
      sets.push('principalAmount = ?');
      vals.push(amount);
    }
    if (provided('remainingAmount')) {
      const amount = toAmount(req.body.remainingAmount);
      if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'Remaining amount cannot be negative.' });
      sets.push('remainingAmount = ?');
      vals.push(amount);
    }
    if (provided('monthlyInstallment')) {
      const amount = toAmount(req.body.monthlyInstallment);
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Monthly payment must be greater than 0.' });
      sets.push('monthlyInstallment = ?');
      vals.push(amount);
    }
    if (provided('startDate')) {
      const startDate = String(req.body.startDate);
      if (!isDateString(startDate)) return res.status(400).json({ error: 'Start date must be a valid date (YYYY-MM-DD).' });
      sets.push('startDate = ?');
      vals.push(startDate);
    }
    if (provided('dueDate')) {
      const dueDate = Number(req.body.dueDate);
      if (!Number.isInteger(dueDate) || dueDate < 1 || dueDate > 31) return res.status(400).json({ error: 'Due date must be between 1 and 31.' });
      sets.push('dueDate = ?');
      vals.push(dueDate);
    }
    if (provided('reminderDaysBefore')) {
      const days = Number(req.body.reminderDaysBefore);
      if (!Number.isInteger(days) || days < 0 || days > 14) return res.status(400).json({ error: 'Reminder days must be between 0 and 14.' });
      sets.push('reminderDaysBefore = ?');
      vals.push(days);
    }
    if (provided('installmentDuration')) {
      const months = Number(req.body.installmentDuration);
      if (!Number.isInteger(months) || months < 1 || months > 600) {
        return res.status(400).json({ error: 'Duration must be between 1 and 600 months.' });
      }
      const provider = provided('bnplType') ? String(req.body.bnplType) : current.bnplType;
      if (!isDurationAllowed(debtType, provider, months)) {
        return res.status(400).json({
          error: `This installment duration is not available for ${debtType === 'PTPTN' ? 'PTPTN' : provider}.`,
          code: 'INVALID_DURATION',
        });
      }
      sets.push('installmentDuration = ?');
      vals.push(months);
    }
    if (req.body.notes !== undefined) {
      const notes = req.body.notes ? String(req.body.notes) : null;
      if (notes && notes.length > 255) return res.status(400).json({ error: 'Notes must be 255 characters or fewer.' });
      sets.push('notes = ?');
      vals.push(notes);
    }

    // Work out the subtype rows before opening the transaction so validation
    // failures never leave a transaction hanging.
    let subtype;
    if (debtType === 'BNPL') {
      const provider = provided('bnplType') ? String(req.body.bnplType) : current.bnplType || 'SPayLater';
      if (!isValidProvider(provider)) return res.status(400).json({ error: 'Please choose a valid BNPL provider.' });
      subtype = {
        type: 'BNPL',
        provider,
        lateCharge: bnplPolicyValues(provider).lateCharge,
      };
    } else {
      const [existing] = await connection.query('SELECT * FROM debt_ptptn WHERE debtID = ? LIMIT 1', [debtId]);
      const institutionName = provided('institutionName')
        ? String(req.body.institutionName).trim()
        : existing[0]?.institutionName || '';
      const studyLevel = provided('studyLevel')
        ? String(req.body.studyLevel).trim()
        : existing[0]?.studyLevel || '';
      const studyEndDate = existing[0]?.studyEndDate || null;
      if (!institutionName) return res.status(400).json({ error: 'Please enter the institution name for PTPTN.' });
      if (!studyLevel) return res.status(400).json({ error: 'Please enter the study level for PTPTN.' });
      if (institutionName.length > 120) return res.status(400).json({ error: 'Institution name must be 120 characters or fewer.' });
      if (studyLevel.length > 60) return res.status(400).json({ error: 'Study level must be 60 characters or fewer.' });
      subtype = { type: 'PTPTN', institutionName, studyLevel, studyEndDate };
    }

    const effectivePrincipal = provided('principalAmount') ? toAmount(req.body.principalAmount) : Number(current.principalAmount);
    let effectiveMonthly = provided('monthlyInstallment') ? toAmount(req.body.monthlyInstallment) : Number(current.monthlyInstallment);
    const effectiveDuration = provided('installmentDuration')
      ? Number(req.body.installmentDuration)
      : Number(current.installmentDuration);

    const policy = subtype.type === 'BNPL'
      ? policyFor('BNPL', subtype.provider)
      : DEBT_POLICIES.PTPTN;
    if (!policy) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    if (!isDurationAllowed(subtype.type, subtype.type === 'BNPL' ? subtype.provider : null, effectiveDuration)) {
      return res.status(400).json({
        error: `This installment duration is not available for ${subtype.type === 'PTPTN' ? 'PTPTN' : subtype.provider}.`,
        code: 'INVALID_DURATION',
      });
    }
    const planRate = rateForPlan(
      subtype.type,
      subtype.type === 'BNPL' ? subtype.provider : null,
      effectiveDuration
    );
    if (planRate === null) return res.status(400).json({ error: 'No policy is configured for this debt type.' });
    sets.push('interestRate = ?');
    vals.push(planRate);
    sets.push('penalty = ?');
    vals.push(policy.penalty || '');

    if (!provided('monthlyInstallment') && (provided('principalAmount') || provided('installmentDuration'))) {
      const totalWithInterest = effectivePrincipal * (1 + (planRate / 100) * (effectiveDuration / 12));
      effectiveMonthly = round2(totalWithInterest / effectiveDuration);
      sets.push('monthlyInstallment = ?');
      vals.push(effectiveMonthly);
    }
    const numbersError = debtNumbersError(effectivePrincipal, effectiveMonthly, effectiveDuration, planRate);
    if (numbersError) {
      return res.status(400).json({ error: numbersError, code: 'INVALID_DEBT_NUMBERS' });
    }

    if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });

    await connection.beginTransaction();
    // Keep the subtype tables in sync without replacing rows unnecessarily.
    // This preserves the subtype row when the debt type does not change.
    if (subtype.type === 'BNPL') {
      await connection.query('DELETE FROM debt_ptptn WHERE debtID = ?', [debtId]);
      const [bnplRows] = await connection.query('SELECT debtID FROM debt_bnpl WHERE debtID = ? LIMIT 1', [debtId]);
      if (bnplRows.length) {
        await connection.query(
          'UPDATE debt_bnpl SET bnplType = ?, lateCharge = ? WHERE debtID = ?',
          [subtype.provider, subtype.lateCharge, debtId]
        );
      } else {
        await connection.query(
          'INSERT INTO debt_bnpl (debtID, bnplType, lateCharge) VALUES (?, ?, ?)',
          [debtId, subtype.provider, subtype.lateCharge]
        );
      }
    } else {
      await connection.query('DELETE FROM debt_bnpl WHERE debtID = ?', [debtId]);
      const [ptptnRows] = await connection.query('SELECT debtID FROM debt_ptptn WHERE debtID = ? LIMIT 1', [debtId]);
      if (ptptnRows.length) {
        await connection.query(
          'UPDATE debt_ptptn SET institutionName = ?, studyLevel = ? WHERE debtID = ?',
          [subtype.institutionName, subtype.studyLevel, debtId]
        );
      } else {
        await connection.query(
          'INSERT INTO debt_ptptn (debtID, institutionName, studyLevel, studyEndDate) VALUES (?, ?, ?, ?)',
          [debtId, subtype.institutionName, subtype.studyLevel, subtype.studyEndDate]
        );
      }
    }

    await connection.query(`UPDATE debts SET ${sets.join(', ')} WHERE debtID = ?`, [...vals, debtId]);
    await connection.commit();
    await syncScheduledPayment(debtorId);

    const [updated] = await pool.query('SELECT * FROM debt_details WHERE debtID = ?', [debtId]);
    const debt = updated[0];
    res.json({
      debt: {
        ...debt,
        latePreview: calculateLateCharge(debt),
        freeOption: freeOptionForDebt(debt),
      },
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
};

// The mobile client uses POST for edits; PUT is kept for REST clients.
app.put('/api/debts/:id', updateDebt);
app.post('/api/debts/:id', updateDebt);

app.delete('/api/debts/:id', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM debts WHERE debtID = ? AND debtorID = ? AND status = ?', [debtId, debtorId, 'active']);
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const startDate = parseLocalDate(rows[0].startDate);
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const elapsedDays = startDate
      ? Math.floor((todayStart.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
      : Infinity;
    if (elapsedDays > 3) return res.status(400).json({ error: 'Debts can only be cancelled within 3 days of their start date.' });
    await pool.query('UPDATE debts SET status = ? WHERE debtID = ?', ['deleted', debtId]);
    res.json({ ok: true });
  } catch (err) {
    serverError(res, err);
  }
});

/**
 * Log a payment.
 * One payment per debt per calendar month. The amount is applied to the
 * remaining balance and the late fee (if any) is calculated from policy.
 */
app.post('/api/debts/:id/payments', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const debtorId = toDebtorId(req.body.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    if (!Number.isInteger(debtId) || debtId <= 0) return res.status(400).json({ error: 'Invalid debt.' });

    const amount = toAmount(req.body.amount);
    const paymentDate = req.body.paymentDate ? String(req.body.paymentDate) : formatDate(new Date());
    const paymentStatus = req.body.paymentStatus ? String(req.body.paymentStatus) : 'completed';
    const paymentTime = req.body.paymentTime ? String(req.body.paymentTime) : new Date().toTimeString().slice(0, 8);

    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0.' });
    if (paymentStatus !== 'completed') {
      return res.status(400).json({ error: 'Only completed payments can be logged.' });
    }
    if (!isDateString(paymentDate)) return res.status(400).json({ error: 'Payment date must be a valid date (YYYY-MM-DD).' });
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(paymentTime)) {
      return res.status(400).json({ error: 'Payment time must be a valid time (HH:MM or HH:MM:SS).' });
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (parseLocalDate(paymentDate) > today) {
      return res.status(400).json({ error: 'Payment date cannot be in the future.' });
    }

    await connection.beginTransaction();
    const [rows] = await connection.query(
      'SELECT * FROM debts WHERE debtID = ? AND debtorID = ? AND status = ? FOR UPDATE',
      [debtId, debtorId, 'active']
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Debt not found.' });
    }
    const debt = rows[0];
    // Add the inherited type/provider fields needed for the late-fee policy.
    const [typeRows] = await connection.query(
      'SELECT debtType, bnplType, lateCharge FROM debt_details WHERE debtID = ? LIMIT 1',
      [debtId]
    );
    Object.assign(debt, typeRows[0] || {});
    const currentRemaining = Number(debt.remainingAmount);
    if (amount > currentRemaining + 0.001) {
      await connection.rollback();
      return res.status(400).json({ error: 'Amount exceeds remaining balance.' });
    }

    // A debt can only be logged once per calendar month. Pending/overdue rows
    // are scheduled by the backend and become completed when the user pays.
    const [completedPayment] = await connection.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ?
          AND paymentStatus = 'completed'
          AND YEAR(paymentDate) = YEAR(?)
          AND MONTH(paymentDate) = MONTH(?)
        LIMIT 1`,
      [debtId, paymentDate, paymentDate]
    );
    if (completedPayment.length) {
      await connection.rollback();
      return res.status(409).json({
        error: 'A payment has already been logged for this debt this month.',
        code: 'PAYMENT_ALREADY_LOGGED',
      });
    }

    const [scheduledPayment] = await connection.query(
      `SELECT paymentID
         FROM payments
        WHERE debtID = ?
          AND paymentStatus IN ('pending', 'overdue')
        ORDER BY scheduledDate ASC, paymentID ASC
        LIMIT 1`,
      [debtId]
    );

    const preview = calculateLateCharge(debt, { amount, paymentDate });
    const late = preview.isLate;
    const penalty = late ? preview.lateFee : 0;
    const totalAmount = round2(amount + penalty);

    let paymentId;
    if (scheduledPayment.length) {
      await connection.query(
        `UPDATE payments
            SET amount = ?, paymentDate = ?, paymentTime = ?, paymentStatus = 'completed'
          WHERE paymentID = ?`,
        [totalAmount, paymentDate, paymentTime, scheduledPayment[0].paymentID]
      );
      paymentId = scheduledPayment[0].paymentID;
    } else {
      const [result] = await connection.query(
        'INSERT INTO payments (debtID, amount, paymentDate, paymentTime, paymentStatus) VALUES (?, ?, ?, ?, ?)',
        [debtId, totalAmount, paymentDate, paymentTime, paymentStatus]
      );
      paymentId = result.insertId;
    }
    const remaining = Math.max(0, Math.round((currentRemaining - amount) * 100) / 100);
    const status = remaining <= 0 ? 'paid' : 'active';
    await connection.query('UPDATE debts SET remainingAmount = ?, status = ? WHERE debtID = ?', [remaining, status, debtId]);
    await connection.commit();

    const [history] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtId]
    );
    const chargeRate = Math.round((Number(debt.interestRate) / 100) * 10000) / 10000;

    res.json({
      ok: true,
      debt: {
        ...debt,
        remainingAmount: remaining,
        status,
        latePreview: calculateLateCharge({ ...debt, remainingAmount: remaining, status }),
      },
      history,
      payment: {
        paymentID: paymentId,
        debtID: debtId,
        amount: totalAmount,
        baseAmount: amount,
        lateFee: penalty,
        paymentDate,
        paymentTime,
        paymentStatus,
      },
      late,
      chargeRate,
      penalty,
      totalAmount,
    });
  } catch (err) {
    await connection.rollback().catch(() => {});
    serverError(res, err);
  } finally {
    connection.release();
  }
});

app.get('/api/debts/:id/payments', async (req, res) => {
  try {
    const debtorId = toDebtorId(req.query.debtorID);
    if (!debtorId) return res.status(400).json({ error: 'Missing debtor.' });
    const debtId = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM debts WHERE debtID = ? AND debtorID = ?', [debtId, debtorId]);
    if (!rows.length) return res.status(404).json({ error: 'Debt not found.' });
    const [history] = await pool.query(
      'SELECT * FROM payments WHERE debtID = ? ORDER BY COALESCE(paymentDate, scheduledDate) DESC, paymentID DESC',
      [debtId]
    );
    res.json({ history });
  } catch (err) {
    serverError(res, err);
  }
});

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
