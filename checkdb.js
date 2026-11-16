const mysql = require('mysql2/promise');
(async () => {
  const pool = mysql.createPool({ host: '127.0.0.1', port: 3307, user: 'root', password: '', database: 'mydebtsystem', waitForConnections: true, connectionLimit: 5 });
  const [rows] = await pool.query('SELECT * FROM debtor');
  console.log('DEBTOR ROWS:', JSON.stringify(rows, null, 2));
  const [debts] = await pool.query('SELECT * FROM debts');
  console.log('DEBTS:', JSON.stringify(debts, null, 2));
  const [pays] = await pool.query('SELECT * FROM payments');
  console.log('PAYMENTS:', JSON.stringify(pays, null, 2));
  const [pt] = await pool.query('SELECT * FROM debt_ptptn');
  console.log('DEBT_PTPTN:', JSON.stringify(pt, null, 2));
  const [bn] = await pool.query('SELECT * FROM debt_bnpl');
  console.log('DEBT_BNPL:', JSON.stringify(bn, null, 2));
  await pool.end();
  process.exit(0);
})();
