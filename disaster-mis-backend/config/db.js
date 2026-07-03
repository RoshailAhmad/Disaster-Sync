const sql = require('mssql');

const dbConfig = {
  server: 'DESKTOP-GHBG81G\\SQLEXPRESS',
  database: 'disaster_mis',
  user: 'sa',
  password: 'Admin123!',
  port: 1433,
  options: {
    trustServerCertificate: true,
    enableArithAbort: true,
  },
  pool: {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000,
  },
};

let pool = null;

const getPool = async () => {
  if (!pool) {
    pool = await sql.connect(dbConfig);
    console.log('✅  SQL Server connected —', 'disaster_mis');
  }
  return pool;
};

module.exports = { getPool, sql };