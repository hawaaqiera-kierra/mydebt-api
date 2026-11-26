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
 * - Reads join the subtype tables and derive debtType inline.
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
 * tables from database/schema.sql if they do not exist yet.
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
      // Old databases do not have debts.penalty yet, so the schema can fail
      // on the first run. Move the column, then retry the idempotent schema.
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
    await ensureDtiRatioColumn(connection);
    await dropDebtDetailsView(connection);
    console.log('Database schema is ready.');
  } finally {
    await connection.end();
  }
}

/**
 * The API joins the subtype tables directly, so the old read-model view is no
 * longer referenced. Dropping it is idempotent and safe to run on every boot.
 */
async function dropDebtDetailsView(connection) {
  const [views] = await connection.query(
    `SELECT TABLE_NAME
       FROM information_schema.VIEWS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'debt_details'`
  );
  if (!views.length) return;
  await connection.query('DROP VIEW IF EXISTS debt_details');
  console.log('Dropped the unused debt_details view.');
}

/**
 * Adds debtor.dtiRatio on databases created before the column existed and
 * backfills it from income and active debts. Safe to run on every boot.
 */
async function ensureDtiRatioColumn(connection) {
  const [columns] = await connection.query(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'debtor'
        AND COLUMN_NAME = 'dtiRatio'`
  );
  if (columns.length) return;

  try {
    await connection.query(
      'ALTER TABLE debtor ADD COLUMN dtiRatio DECIMAL(7,2) DEFAULT NULL AFTER monthlyExpenses'
    );
  } catch (error) {
    if (error.code === 'ER_DUP_FIELDNAME') return;
    throw error;
  }

  await connection.query(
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
        END`
  );
  console.log('Added debtor.dtiRatio and backfilled existing rows.');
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

}

const { serverError } = require('./src/utils/helpers');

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
    const [views] = await pool.query(
      `SELECT TABLE_NAME
         FROM information_schema.VIEWS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'debt_details'`
    );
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
        debtDetailsView: views.length > 0,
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
