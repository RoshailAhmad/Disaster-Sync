// controllers/financeController.js
// ─────────────────────────────────────────────────────────────
// Financial management: transactions, donations, expenses,
// procurement, and budget tracking.
// All write operations are ACID transactions.
// Uses v_financial_summary view for reporting.
// trg_budget_update_on_expense fires automatically on expense insert.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const mssql             = require('mssql');

// ── GET /api/finance/transactions — Uses the DB view ─────────
const getTransactions = async (req, res) => {
  const pool = await getPool();
  const { type, status, limit = 50, offset = 0 } = req.query;

  let query = `
    SELECT * FROM v_financial_summary
    WHERE 1 = 1
  `;
  const request = pool.request()
    .input('limit',  sql.Int, parseInt(limit))
    .input('offset', sql.Int, parseInt(offset));

  if (type) {
    query += ` AND type = @type`;
    request.input('type', sql.VarChar(20), type);
  }
  if (status) {
    query += ` AND status = @status`;
    request.input('status', sql.VarChar(20), status);
  }

  query += ` ORDER BY timestamp DESC OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`;
  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── POST /api/finance/donation — Record donation (ACID) ──────
const createDonation = async (req, res) => {
  const { amount, donorName, donorType, disasterId, referenceNumber } = req.body;

  if (!amount || !donorName || !donorType)
    return res.status(400).json({ success: false, message: 'amount, donorName, donorType are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    // Insert into transaction table
    const txnResult = await transaction.request()
      .input('amount',    sql.Decimal(15, 2), parseFloat(amount))
      .input('refNum',    sql.VarChar(50),    referenceNumber || null)
      .input('approvedBy',sql.Int,            req.user.userId)
      .query(`
        INSERT INTO [transaction] (amount, type, status, reference_number, approved_by)
        OUTPUT INSERTED.transaction_id
        VALUES (@amount, 'donation', 'completed', @refNum, @approvedBy)
      `);

    const txnId = txnResult.recordset[0].transaction_id;

    // Insert into donation table
    await transaction.request()
      .input('txnId',      sql.Int,         txnId)
      .input('donorName',  sql.VarChar(150), donorName)
      .input('donorType',  sql.VarChar(30),  donorType)
      .input('disasterId', sql.Int,          disasterId || null)
      .query(`
        INSERT INTO donation (transaction_id, donor_name, donor_type, disaster_id)
        VALUES (@txnId, @donorName, @donorType, @disasterId)
      `);

    await transaction.commit();

    await writeAuditLog({
      entityName: 'transaction',
      entityId:   txnId,
      action:     'INSERT',
      newValue:   { type: 'donation', amount, donorName },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({ success: true, message: 'Donation recorded', data: { transactionId: txnId } });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── POST /api/finance/expense — Record expense (ACID) ────────
// trg_budget_update_on_expense fires automatically to update budget.used_amount
const createExpense = async (req, res) => {
  const { amount, expenseType, description, reportId, referenceNumber } = req.body;

  if (!amount || !expenseType)
    return res.status(400).json({ success: false, message: 'amount, expenseType are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    const txnResult = await transaction.request()
      .input('amount', sql.Decimal(15, 2), parseFloat(amount))
      .input('refNum', sql.VarChar(50),    referenceNumber || null)
      .input('approvedBy', sql.Int,        req.user.userId)
      .query(`
        INSERT INTO [transaction] (amount, type, status, reference_number, approved_by)
        OUTPUT INSERTED.transaction_id
        VALUES (@amount, 'expense', 'completed', @refNum, @approvedBy)
      `);

    const txnId = txnResult.recordset[0].transaction_id;

    await transaction.request()
      .input('txnId',       sql.Int,          txnId)
      .input('expenseType', sql.VarChar(50),  expenseType)
      .input('description', sql.NVarChar(500), description || null)
      .input('reportId',    sql.Int,           reportId || null)
      .query(`
        INSERT INTO expense (transaction_id, expense_type, description, report_id)
        VALUES (@txnId, @expenseType, @description, @reportId)
      `);
    // trg_budget_update_on_expense fires here — updates budget.used_amount automatically

    await transaction.commit();

    await writeAuditLog({
      entityName: 'transaction',
      entityId:   txnId,
      action:     'INSERT',
      newValue:   { type: 'expense', amount, expenseType },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({ success: true, message: 'Expense recorded', data: { transactionId: txnId } });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── POST /api/finance/procurement — Record procurement (ACID) ─
const createProcurement = async (req, res) => {
  const { amount, supplierName, procurementType, deliveryDate, resourceId, referenceNumber } = req.body;

  if (!amount || !supplierName || !procurementType)
    return res.status(400).json({ success: false, message: 'amount, supplierName, procurementType are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    const txnResult = await transaction.request()
      .input('amount',  sql.Decimal(15, 2), parseFloat(amount))
      .input('refNum',  sql.VarChar(50),    referenceNumber || null)
      .input('userId',  sql.Int,            req.user.userId)
      .query(`
        INSERT INTO [transaction] (amount, type, status, reference_number, approved_by)
        OUTPUT INSERTED.transaction_id
        VALUES (@amount, 'procurement', 'completed', @refNum, @userId)
      `);

    const txnId = txnResult.recordset[0].transaction_id;

    await transaction.request()
      .input('txnId',            sql.Int,         txnId)
      .input('supplierName',     sql.VarChar(150), supplierName)
      .input('procurementType',  sql.VarChar(50),  procurementType)
      .input('deliveryDate',     sql.Date,          deliveryDate || null)
      .input('resourceId',       sql.Int,           resourceId || null)
      .query(`
        INSERT INTO procurement (transaction_id, supplier_name, procurement_type, delivery_date, resource_id)
        VALUES (@txnId, @supplierName, @procurementType, @deliveryDate, @resourceId)
      `);

    await transaction.commit();

    await writeAuditLog({
      entityName: 'transaction',
      entityId:   txnId,
      action:     'INSERT',
      newValue:   { type: 'procurement', amount, supplierName },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({ success: true, message: 'Procurement recorded', data: { transactionId: txnId } });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── GET /api/finance/budget — Budget tracking per disaster ────
const getBudget = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT
      b.*,
      d.name AS disaster_name,
      (b.allocated_amount - b.used_amount)               AS remaining,
      ROUND(b.used_amount / b.allocated_amount * 100, 1) AS utilization_pct,
      u.first_name + ' ' + u.last_name                   AS created_by_name
    FROM budget b
    JOIN disaster_type d ON b.disaster_id = d.disaster_id
    JOIN [user]        u ON b.created_by  = u.user_id
    ORDER BY b.fiscal_year DESC, b.allocated_amount DESC
  `);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/finance/summary — Financial summary by disaster ─
const getFinancialSummary = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT
      d.name                                                  AS disaster_type,
      b.fiscal_year,
      b.allocated_amount,
      b.used_amount,
      (b.allocated_amount - b.used_amount)                   AS remaining_budget,
      ROUND(b.used_amount / b.allocated_amount * 100, 1)    AS utilization_pct,
      COALESCE(SUM(CASE WHEN t.type = 'donation'    THEN t.amount END), 0) AS total_donations,
      COALESCE(SUM(CASE WHEN t.type = 'expense'     THEN t.amount END), 0) AS total_expenses,
      COALESCE(SUM(CASE WHEN t.type = 'procurement' THEN t.amount END), 0) AS total_procurement
    FROM budget b
    JOIN disaster_type   d   ON b.disaster_id    = d.disaster_id
    LEFT JOIN donation   dn  ON dn.disaster_id   = d.disaster_id
    LEFT JOIN [transaction] t ON t.transaction_id = dn.transaction_id
    GROUP BY d.name, b.fiscal_year, b.allocated_amount, b.used_amount
    ORDER BY b.allocated_amount DESC
  `);
  res.json({ success: true, data: result.recordset });
};

module.exports = { getTransactions, createDonation, createExpense, createProcurement, getBudget, getFinancialSummary };
