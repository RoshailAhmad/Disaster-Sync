// controllers/approvalController.js
// ─────────────────────────────────────────────────────────────
// Approval workflow: submit, approve, reject.
// Only Emergency Operators and Admins can approve/reject.
// All state changes are written to approval_history.
// Entire approve/reject flow is ACID.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const mssql             = require('mssql');

// ── GET /api/approvals — All approvals (Operator/Admin see all, others see own) ──
const getAllApprovals = async (req, res) => {
  const pool = await getPool();
  const { status } = req.query;

  const isRestrictedRole = !req.user.roles.includes('Administrator') &&
                           !req.user.roles.includes('Emergency Operator');

  let query = `
    SELECT
      a.approval_id,
      a.request_type,
      a.request_id,
      a.status,
      a.timestamp    AS submitted_at,
      a.comments,
      u.first_name + ' ' + u.last_name  AS requested_by,
      ap.first_name + ' ' + ap.last_name AS approved_by_name,
      rreq.priority_level,
      er.address AS incident_address,
      er.severity_level
    FROM approval a
    JOIN [user]              u    ON a.user_id    = u.user_id
    LEFT JOIN [user]         ap   ON a.approved_by = ap.user_id
    LEFT JOIN resource_request rreq ON a.request_type = 'resource'
                                    AND a.request_id  = rreq.request_id
    LEFT JOIN emergency_report er  ON rreq.report_id  = er.report_id
    WHERE 1 = 1
  `;

  const request = pool.request();
  if (isRestrictedRole) {
    query += ` AND a.user_id = @userId`;
    request.input('userId', sql.Int, req.user.userId);
  }
  if (status) {
    query += ` AND a.status = @status`;
    request.input('status', sql.VarChar(20), status);
  }

  query += `
    ORDER BY
      CASE a.status WHEN 'pending' THEN 1 ELSE 2 END,
      CASE rreq.priority_level
        WHEN 'critical' THEN 1 WHEN 'high' THEN 2
        WHEN 'medium'   THEN 3 WHEN 'low'  THEN 4 ELSE 5
      END,
      a.timestamp ASC
  `;

  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/approvals/:id/history ────────────────────────────
const getApprovalHistory = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('approvalId', sql.Int, parseInt(req.params.id))
    .query(`
      SELECT
        ah.history_id,
        ah.action,
        ah.timestamp,
        u.first_name + ' ' + u.last_name AS performed_by,
        a.status AS current_status,
        a.comments
      FROM approval_history ah
      JOIN approval  a ON ah.approval_id  = a.approval_id
      LEFT JOIN [user] u ON ah.changed_by = u.user_id
      WHERE ah.approval_id = @approvalId
      ORDER BY ah.timestamp ASC
    `);
  res.json({ success: true, data: result.recordset });
};

// ── POST /api/approvals — Submit for approval ─────────────────
const submitApproval = async (req, res) => {
  const { requestType, requestId } = req.body;

  if (!requestType || !requestId)
    return res.status(400).json({ success: false, message: 'requestType and requestId are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    // Insert approval record
    const approvalResult = await transaction.request()
      .input('requestType', sql.VarChar(30), requestType)
      .input('requestId',   sql.Int,         requestId)
      .input('userId',      sql.Int,         req.user.userId)
      .query(`
        INSERT INTO approval (request_type, request_id, user_id)
        OUTPUT INSERTED.approval_id
        VALUES (@requestType, @requestId, @userId)
      `);

    const approvalId = approvalResult.recordset[0].approval_id;

    // Write to approval history
    await transaction.request()
      .input('approvalId', sql.Int, approvalId)
      .input('changedBy',  sql.Int, req.user.userId)
      .query(`
        INSERT INTO approval_history (action, changed_by, approval_id)
        VALUES ('SUBMITTED', @changedBy, @approvalId)
      `);

    await transaction.commit();

    res.status(201).json({ success: true, message: 'Submitted for approval', data: { approvalId } });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── PATCH /api/approvals/:id/approve — Approve (Operator/Admin only) ──
const approveRequest = async (req, res) => {
  const { comments } = req.body;
  const approvalId   = parseInt(req.params.id);

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    // Lock and check current status
    const check = await transaction.request()
      .input('approvalId', sql.Int, approvalId)
      .query(`
        SELECT approval_id, status, request_type, request_id
        FROM approval WITH (UPDLOCK, ROWLOCK)
        WHERE approval_id = @approvalId
      `);

    if (!check.recordset.length)
      throw Object.assign(new Error('Approval not found'), { statusCode: 404 });

    const approval = check.recordset[0];
    if (approval.status !== 'pending')
      throw Object.assign(new Error(`Cannot approve — current status is '${approval.status}'`), { statusCode: 409 });

    // Update approval to approved
    await transaction.request()
      .input('approvedBy', sql.Int,          req.user.userId)
      .input('comments',   sql.NVarChar(500), comments || null)
      .input('approvalId', sql.Int,           approvalId)
      .query(`
        UPDATE approval
        SET status      = 'approved',
            approved_by = @approvedBy,
            comments    = @comments
        WHERE approval_id = @approvalId
      `);

    // Update the linked resource_request to 'approved'
    if (approval.request_type === 'resource') {
      await transaction.request()
        .input('requestId', sql.Int, approval.request_id)
        .query(`UPDATE resource_request SET status = 'approved' WHERE request_id = @requestId`);
    }

    // Write approval history
    await transaction.request()
      .input('approvalId', sql.Int, approvalId)
      .input('changedBy',  sql.Int, req.user.userId)
      .query(`
        INSERT INTO approval_history (action, changed_by, approval_id)
        VALUES ('APPROVED', @changedBy, @approvalId)
      `);

    await transaction.commit();

    await writeAuditLog({
      entityName: 'approval',
      entityId:   approvalId,
      action:     'APPROVE',
      newValue:   { status: 'approved', approvedBy: req.user.userId },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.json({ success: true, message: 'Request approved' });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── PATCH /api/approvals/:id/reject — Reject (Operator/Admin only) ──
const rejectRequest = async (req, res) => {
  const { comments } = req.body;
  const approvalId   = parseInt(req.params.id);

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    const check = await transaction.request()
      .input('approvalId', sql.Int, approvalId)
      .query(`
        SELECT approval_id, status, request_type, request_id
        FROM approval WITH (UPDLOCK, ROWLOCK)
        WHERE approval_id = @approvalId
      `);

    if (!check.recordset.length)
      throw Object.assign(new Error('Approval not found'), { statusCode: 404 });

    const approval = check.recordset[0];
    if (approval.status !== 'pending')
      throw Object.assign(new Error(`Cannot reject — current status is '${approval.status}'`), { statusCode: 409 });

    await transaction.request()
      .input('approvedBy', sql.Int,          req.user.userId)
      .input('comments',   sql.NVarChar(500), comments || null)
      .input('approvalId', sql.Int,           approvalId)
      .query(`
        UPDATE approval
        SET status      = 'rejected',
            approved_by = @approvedBy,
            comments    = @comments
        WHERE approval_id = @approvalId
      `);

    if (approval.request_type === 'resource') {
      await transaction.request()
        .input('requestId', sql.Int, approval.request_id)
        .query(`UPDATE resource_request SET status = 'rejected' WHERE request_id = @requestId`);
    }

    await transaction.request()
      .input('approvalId', sql.Int, approvalId)
      .input('changedBy',  sql.Int, req.user.userId)
      .query(`
        INSERT INTO approval_history (action, changed_by, approval_id)
        VALUES ('REJECTED', @changedBy, @approvalId)
      `);

    await transaction.commit();

    await writeAuditLog({
      entityName: 'approval',
      entityId:   approvalId,
      action:     'REJECT',
      newValue:   { status: 'rejected', rejectedBy: req.user.userId },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.json({ success: true, message: 'Request rejected' });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

module.exports = { getAllApprovals, getApprovalHistory, submitApproval, approveRequest, rejectRequest };
