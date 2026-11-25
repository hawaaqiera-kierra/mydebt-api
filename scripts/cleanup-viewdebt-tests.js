const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  const [before] = await conn.query(
    "SELECT debtID, debtName, status FROM debts WHERE debtName LIKE '\\_\\_VIEWDEBT%'"
  );
  console.log('viewDebt test rows:', before);
  await conn.query("DELETE FROM debts WHERE debtName LIKE '\\_\\_VIEWDEBT%'");
  const [left] = await conn.query("SELECT COUNT(*) n FROM debts WHERE debtName LIKE '\\_\\_VIEWDEBT%'");
  console.log('remaining:', left[0].n);
  await conn.end();
})().catch((err) => {
  console.error('FAILED', err.message);
  process.exit(1);
});
