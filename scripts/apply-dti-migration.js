const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    multipleStatements: true,
  });

  const [cols] = await conn.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'debtor' AND COLUMN_NAME = 'dtiRatio'",
    [process.env.DB_NAME]
  );
  if (cols.length) {
    console.log('column already present');
  } else {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'database', 'migrations', '012_add_debtor_dti_ratio.sql'),
      'utf8'
    );
    await conn.query(sql);
    console.log('migration 012 applied');
  }

  const [rows] = await conn.query('SELECT debtorID, monthlyIncome, dtiRatio FROM debtor');
  console.log(rows);
  await conn.end();
})().catch((err) => {
  console.error('FAILED', err.message);
  process.exit(1);
});
