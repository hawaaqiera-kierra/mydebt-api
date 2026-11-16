require('dotenv').config();
console.log('Using:', process.env.DB_HOST, process.env.DB_PORT, process.env.DB_USER, process.env.DB_NAME);

const mysql = require('mysql2/promise');
mysql
  .createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  })
  .then(() => {
    console.log('CONNECTED');
    process.exit(0);
  })
  .catch((e) => {
    console.log('ERROR:', e.code, e.message);
    process.exit(1);
  });