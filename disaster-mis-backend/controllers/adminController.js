// controllers/adminController.js
// ─────────────────────────────────────────────────────────────
// Admin-only: user management, roles, audit logs.
// MIS reports and analytics dashboards.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');

// ── GET /api/admin/users — All users with roles (v_user_roles view) ──
const getAllUsers = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`SELECT * FROM v_user_roles ORDER BY full_name`);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/admin/users/:id ──────────────────────────────────
const getUserById = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('userId', sql.Int, parseInt(req.params.id))
    .query(`
      SELECT
        u.user_id,
        u.first_name,
        u.last_name,
        u.email,
        u.status,
        u.is_active,
        u.created_at,
        u.last_login,
        u.failed_login_attempts,
        STRING_AGG(r.role_name,       '|') AS roles,
        STRING_AGG(p.permission_name, '|') AS permissions
      FROM [user] u
      LEFT JOIN user_role       ur ON u.user_id       = ur.user_id
      LEFT JOIN [role]          r  ON ur.role_id       = r.role_id
      LEFT JOIN role_permission rp ON r.role_id        = rp.role_id
      LEFT JOIN permission      p  ON rp.permission_id = p.permission_id
      WHERE u.user_id = @userId
      GROUP BY u.user_id, u.first_name, u.last_name, u.email,
               u.status, u.is_active, u.created_at, u.last_login, u.failed_login_attempts
    `);

  if (!result.recordset.length)
    return res.status(404).json({ success: false, message: 'User not found' });

  const user = result.recordset[0];
  user.roles       = user.roles       ? [...new Set(user.roles.split('|'))]       : [];
  user.permissions = user.permissions ? [...new Set(user.permissions.split('|'))] : [];
  res.json({ success: true, data: user });
};

// ── PATCH /api/admin/users/:id/status — Activate/deactivate/unlock ──
const updateUserStatus = async (req, res) => {
  const { status } = req.body;
  const validStatuses = ['active', 'inactive', 'locked'];
  if (!validStatuses.includes(status))
    return res.status(400).json({ success: false, message: `Valid statuses: ${validStatuses.join(', ')}` });

  const pool = await getPool();
  const old  = await pool.request()
    .input('userId', sql.Int, parseInt(req.params.id))
    .query(`SELECT user_id, status FROM [user] WHERE user_id = @userId`);

  if (!old.recordset.length)
    return res.status(404).json({ success: false, message: 'User not found' });

  await pool.request()
    .input('status',               sql.VarChar(10), status)
    .input('failedLoginAttempts',  sql.Int,         status === 'active' ? 0 : undefined)
    .input('userId',               sql.Int,         parseInt(req.params.id))
    .query(`
      UPDATE [user]
      SET status                = @status,
          failed_login_attempts = CASE WHEN @status = 'active' THEN 0 ELSE failed_login_attempts END
      WHERE user_id = @userId
    `);

  await writeAuditLog({
    entityName: 'user',
    entityId:   parseInt(req.params.id),
    action:     'UPDATE',
    oldValue:   old.recordset[0],
    newValue:   { status },
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.json({ success: true, message: `User status set to '${status}'` });
};

// ── GET /api/admin/audit-logs — Full audit trail ──────────────
const getAuditLogs = async (req, res) => {
  const pool = await getPool();
  const { entity, action, userId, hours = 24, limit = 100, offset = 0 } = req.query;

  let query = `
    SELECT
      al.audit_log_id,
      al.entity_name,
      al.entity_id,
      al.action,
      al.old_value,
      al.new_value,
      al.timestamp,
      al.ip_address,
      u.first_name + ' ' + u.last_name AS performed_by,
      u.email
    FROM audit_log al
    JOIN [user] u ON al.user_id = u.user_id
    WHERE al.timestamp >= DATEADD(HOUR, -@hours, GETDATE())
  `;

  const request = pool.request()
    .input('hours',  sql.Int, parseInt(hours))
    .input('limit',  sql.Int, parseInt(limit))
    .input('offset', sql.Int, parseInt(offset));

  if (entity) { query += ` AND al.entity_name = @entity`; request.input('entity', sql.VarChar(100), entity); }
  if (action) { query += ` AND al.action = @action`;      request.input('action', sql.VarChar(10),  action); }
  if (userId) { query += ` AND al.user_id = @userId`;     request.input('userId', sql.Int,          parseInt(userId)); }

  query += ` ORDER BY al.timestamp DESC OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`;

  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/admin/roles — All roles + permissions ────────────
const getRoles = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT
      r.role_id,
      r.role_name,
      r.description,
      STRING_AGG(p.permission_name, ', ')
        WITHIN GROUP (ORDER BY p.permission_name) AS permissions
    FROM [role] r
    LEFT JOIN role_permission rp ON r.role_id        = rp.role_id
    LEFT JOIN permission      p  ON rp.permission_id = p.permission_id
    GROUP BY r.role_id, r.role_name, r.description
    ORDER BY r.role_id
  `);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/admin/notifications — System notifications ───────
const getNotifications = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('userId', sql.Int, req.user.userId)
    .query(`
      SELECT *
      FROM notification
      WHERE user_id = @userId
      ORDER BY created_at DESC
    `);
  res.json({ success: true, data: result.recordset });
};

// ── PATCH /api/admin/notifications/:id/read ───────────────────
const markNotificationRead = async (req, res) => {
  const pool = await getPool();
  await pool.request()
    .input('notifId', sql.Int, parseInt(req.params.id))
    .input('userId',  sql.Int, req.user.userId)
    .query(`UPDATE notification SET is_read = 1 WHERE notification_id = @notifId AND user_id = @userId`);
  res.json({ success: true, message: 'Notification marked as read' });
};

// ── GET /api/admin/mis-report — Full MIS dashboard data ───────
const getMISReport = async (req, res) => {
  const pool = await getPool();

  // Run all dashboard queries in parallel
  const [incidents, resources, response, finance] = await Promise.all([
    // Incident stats by region
    pool.request().query(`
      SELECT
        LTRIM(RIGHT(address, CHARINDEX(',', REVERSE(address)) - 1)) AS region,
        COUNT(*) AS total_incidents,
        SUM(CASE WHEN severity_level = 'critical' THEN 1 ELSE 0 END) AS critical,
        SUM(CASE WHEN severity_level = 'high'     THEN 1 ELSE 0 END) AS high,
        SUM(CASE WHEN status = 'resolved'          THEN 1 ELSE 0 END) AS resolved,
        ROUND(AVG(CAST(DATEDIFF(HOUR, report_time, resolved_at) AS FLOAT)), 1) AS avg_resolution_hours
      FROM emergency_report
      GROUP BY LTRIM(RIGHT(address, CHARINDEX(',', REVERSE(address)) - 1))
      ORDER BY total_incidents DESC
    `),

    // Resource utilization
    pool.request().query(`SELECT * FROM v_low_stock_alerts`),

    // Team response times
    pool.request().query(`
      SELECT
        t.team_type,
        COUNT(ta.assignment_id)                                                        AS total_assignments,
        SUM(CASE WHEN ta.status = 'completed' THEN 1 ELSE 0 END)                      AS completed,
        ROUND(AVG(CAST(DATEDIFF(HOUR, ta.assignment_time, ta.completion_time) AS FLOAT)), 1) AS avg_hours
      FROM team_assignment ta
      JOIN rescue_team t ON ta.team_id = t.team_id
      GROUP BY t.team_type
    `),

    // Financial summary
    pool.request().query(`SELECT * FROM v_financial_summary ORDER BY timestamp DESC`),
  ]);

  res.json({
    success: true,
    data: {
      incidentsByRegion:     incidents.recordset,
      lowStockAlerts:        resources.recordset,
      teamResponseTimes:     response.recordset,
      recentTransactions:    finance.recordset,
    },
  });
};

module.exports = {
  getAllUsers, getUserById, updateUserStatus,
  getAuditLogs, getRoles,
  getNotifications, markNotificationRead,
  getMISReport,
};
