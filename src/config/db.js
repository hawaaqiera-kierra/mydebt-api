require('dotenv').config();
const mysql = require('mysql2/promise');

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

module.exports = { mysql, dbConfig, sslConfig, pool };
