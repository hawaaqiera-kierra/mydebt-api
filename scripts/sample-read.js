require('dotenv').config();
const mysql = require('mysql2/promise');

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    connectTimeout: 5000,
  });
  const [debtors] = await conn.query(
    `SELECT d.debtorID, d.debtorName, d.monthlyIncome, d.monthlyExpenses, d.dtiRatio,
            COUNT(x.debtID) AS debts,
            COALESCE(SUM(CASE WHEN x.status = 'active' THEN x.monthlyInstallment ELSE 0 END), 0) AS monthly
       FROM debtor d
       LEFT JOIN debts x ON x.debtorID = d.debtorID AND x.status = 'active'
      GROUP BY d.debtorID
      HAVING debts > 0
      ORDER BY debts DESC
      LIMIT 5`
  );
  console.log(JSON.stringify(debtors, null, 1));
  for (const row of debtors.slice(0, 2)) {
    const [debts] = await conn.query(
      `SELECT debtID, debtName, principalAmount, remainingAmount, monthlyInstallment, interestRate,
              installmentDuration, dueDate, status
         FROM debts WHERE debtorID = ? AND status = 'active'`,
      [row.debtorID]
    );
    console.log('debts for', row.debtorID, JSON.stringify(debts, null, 1));
  }
  await conn.end();
})().catch((err) => {
  console.error('DB ERROR', err.message);
  process.exit(1);
});
