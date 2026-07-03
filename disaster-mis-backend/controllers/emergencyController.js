// controllers/emergencyController.js
// ─────────────────────────────────────────────────────────────
// Emergency report CRUD + filtering + prioritized queue
// Uses v_active_emergencies view for dashboard queries
// ─────────────────────────────────────────────────────────────

const { getPool, sql }    = require('../config/db');
const { writeAuditLog }   = require('../utils/auditLogger');

// ── GET /api/emergency  — All reports (operators/admins see all, field officers see own) ──
const getAllReports = async (req, res) => {
  const pool = await getPool();
  const { status, severity, disaster_id, limit = 50, offset = 0 } = req.query;

  const isFieldOfficer = req.user.roles.includes('Field Officer') &&
                        !req.user.roles.includes('Administrator') &&
                        !req.user.roles.includes('Emergency Operator');

  let query = `
    SELECT
      er.report_id,
      er.latitude,
      er.longitude,
      er.address,
      er.severity_level,
      er.status,
      er.report_time,
      er.resolved_at,
      er.updated_at,
      d.name        AS disaster_type,
      d.disaster_id,
      u.user_id     AS reporter_id,
      u.first_name + ' ' + u.last_name AS reported_by
    FROM emergency_report er
    JOIN disaster_type d ON er.disaster_id = d.disaster_id
    JOIN [user]        u ON er.user_id     = u.user_id
    WHERE 1 = 1
  `;

  const request = pool.request()
    .input('limit',  sql.Int, parseInt(limit))
    .input('offset', sql.Int, parseInt(offset));

  // Field officers only see their own reports
  if (isFieldOfficer) {
    query += ` AND er.user_id = @userId`;
    request.input('userId', sql.Int, req.user.userId);
  }

  if (status) {
    query += ` AND er.status = @status`;
    request.input('status', sql.VarChar(15), status);
  }
  if (severity) {
    query += ` AND er.severity_level = @severity`;
    request.input('severity', sql.VarChar(10), severity);
  }
  if (disaster_id) {
    query += ` AND er.disaster_id = @disasterId`;
    request.input('disasterId', sql.Int, parseInt(disaster_id));
  }

  // Priority ordering: critical first, then by time
  query += `
    ORDER BY
      CASE er.severity_level
        WHEN 'critical' THEN 1 WHEN 'high'   THEN 2
        WHEN 'medium'   THEN 3 WHEN 'low'    THEN 4 ELSE 5
      END,
      er.report_time ASC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
  `;

  const result = await request.query(query);
  res.json({ success: true, count: result.recordset.length, data: result.recordset });
};

// ── GET /api/emergency/active-dashboard — Uses the DB view ────
const getActiveDashboard = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`SELECT * FROM v_active_emergencies`);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/emergency/:id ────────────────────────────────────
const getReportById = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('reportId', sql.Int, parseInt(req.params.id))
    .query(`
      SELECT
        er.*,
        d.name    AS disaster_type,
        d.severity_scale,
        u.first_name + ' ' + u.last_name AS reported_by,
        u.email   AS reporter_email
      FROM emergency_report er
      JOIN disaster_type d ON er.disaster_id = d.disaster_id
      JOIN [user]        u ON er.user_id     = u.user_id
      WHERE er.report_id = @reportId
    `);

  if (!result.recordset.length)
    return res.status(404).json({ success: false, message: 'Report not found' });

  // Field officers can only view their own
  const report = result.recordset[0];
  if (req.user.roles.includes('Field Officer') &&
      !req.user.roles.includes('Administrator') &&
      !req.user.roles.includes('Emergency Operator') &&
      report.user_id !== req.user.userId)
    return res.status(403).json({ success: false, message: 'Access denied' });

  res.json({ success: true, data: report });
};

// ── POST /api/emergency — Submit a new report ─────────────────
const createReport = async (req, res) => {
  const { latitude, longitude, address, severityLevel, disasterId } = req.body;

  if (!latitude || !longitude || !severityLevel || !disasterId)
    return res.status(400).json({ success: false, message: 'latitude, longitude, severityLevel, disasterId are required' });

  const pool   = await getPool();
  const result = await pool.request()
    .input('latitude',      sql.Decimal(10, 7), parseFloat(latitude))
    .input('longitude',     sql.Decimal(10, 7), parseFloat(longitude))
    .input('address',       sql.VarChar(255),   address || null)
    .input('severityLevel', sql.VarChar(10),    severityLevel)
    .input('userId',        sql.Int,            req.user.userId)
    .input('disasterId',    sql.Int,            parseInt(disasterId))
    .query(`
      INSERT INTO emergency_report (latitude, longitude, address, severity_level, user_id, disaster_id)
      OUTPUT INSERTED.report_id, INSERTED.status, INSERTED.report_time
      VALUES (@latitude, @longitude, @address, @severityLevel, @userId, @disasterId)
    `);

  const newReport = result.recordset[0];

  await writeAuditLog({
    entityName: 'emergency_report',
    entityId:   newReport.report_id,
    action:     'INSERT',
    newValue:   { latitude, longitude, severityLevel, disasterId },
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.status(201).json({ success: true, message: 'Emergency report submitted', data: newReport });
};

// ── PATCH /api/emergency/:id/status — Update status (Operator/Admin only) ──
const updateReportStatus = async (req, res) => {
  const { status } = req.body;
  const validStatuses = ['pending', 'assigned', 'in_progress', 'resolved', 'closed'];
  if (!validStatuses.includes(status))
    return res.status(400).json({ success: false, message: `Invalid status. Use: ${validStatuses.join(', ')}` });

  const pool = await getPool();

  // Fetch old value for audit
  const old = await pool.request()
    .input('reportId', sql.Int, parseInt(req.params.id))
    .query(`SELECT status, resolved_at FROM emergency_report WHERE report_id = @reportId`);

  if (!old.recordset.length)
    return res.status(404).json({ success: false, message: 'Report not found' });

  const resolvedAt = status === 'resolved' ? 'GETDATE()' : 'NULL';

  await pool.request()
    .input('status',   sql.VarChar(15), status)
    .input('reportId', sql.Int,         parseInt(req.params.id))
    .query(`
      UPDATE emergency_report
      SET status      = @status,
          resolved_at = ${resolvedAt === 'NULL' ? 'NULL' : 'GETDATE()'}
      WHERE report_id = @reportId
    `);
  // Note: trg_er_updated_at trigger automatically sets updated_at

  await writeAuditLog({
    entityName: 'emergency_report',
    entityId:   parseInt(req.params.id),
    action:     'UPDATE',
    oldValue:   old.recordset[0],
    newValue:   { status },
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.json({ success: true, message: `Report status updated to '${status}'` });
};

// ── GET /api/emergency/stats — MIS analytics ──────────────────
const getStats = async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT
      d.name                                                        AS disaster_type,
      er.severity_level,
      COUNT(*)                                                      AS total,
      SUM(CASE WHEN er.status = 'resolved' THEN 1 ELSE 0 END)     AS resolved,
      SUM(CASE WHEN er.status = 'pending'  THEN 1 ELSE 0 END)     AS pending,
      ROUND(AVG(CAST(DATEDIFF(HOUR, er.report_time,
            er.resolved_at) AS FLOAT)), 1)                          AS avg_resolution_hours
    FROM emergency_report er
    JOIN disaster_type d ON er.disaster_id = d.disaster_id
    GROUP BY d.name, er.severity_level
    ORDER BY d.name,
      CASE er.severity_level
        WHEN 'critical' THEN 1 WHEN 'high'   THEN 2
        WHEN 'medium'   THEN 3 WHEN 'low'    THEN 4 ELSE 5
      END
  `);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/emergency/disaster-types ─────────────────────────
const getDisasterTypes = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`SELECT * FROM disaster_type ORDER BY name`);
  res.json({ success: true, data: result.recordset });
};

module.exports = { getAllReports, getActiveDashboard, getReportById, createReport, updateReportStatus, getStats, getDisasterTypes };
