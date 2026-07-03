// controllers/rescueController.js
// ─────────────────────────────────────────────────────────────
// Rescue team management: listing, availability, assignment.
// Team assignment is wrapped in an ACID transaction.
// Uses the Haversine formula (already in SQL) to find nearest teams.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const mssql             = require('mssql');

// ── GET /api/rescue/teams ─────────────────────────────────────
const getAllTeams = async (req, res) => {
  const pool   = await getPool();
  const { status, type } = req.query;

  let query = `
    SELECT
      t.team_id,
      t.team_name,
      t.team_type,
      t.current_latitude,
      t.current_longitude,
      t.availability_status,
      t.max_capacity,
      t.contact_number,
      COUNT(th.history_id) AS total_assignments
    FROM rescue_team t
    LEFT JOIN team_history th ON t.team_id = th.team_id
    WHERE 1 = 1
  `;

  const request = pool.request();

  if (status) {
    query += ` AND t.availability_status = @status`;
    request.input('status', sql.VarChar(20), status);
  }
  if (type) {
    query += ` AND t.team_type = @type`;
    request.input('type', sql.VarChar(20), type);
  }

  query += ` GROUP BY t.team_id, t.team_name, t.team_type, t.current_latitude,
               t.current_longitude, t.availability_status, t.max_capacity, t.contact_number
             ORDER BY t.availability_status, t.team_name`;

  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/rescue/nearest/:reportId — Haversine distance ───
const getNearestTeams = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('reportId', sql.Int, parseInt(req.params.reportId))
    .query(`
      SELECT
        t.team_id,
        t.team_name,
        t.team_type,
        t.availability_status,
        t.max_capacity,
        t.contact_number,
        ROUND(
          6371 * ACOS(
            COS(RADIANS(er.latitude))  * COS(RADIANS(t.current_latitude))  *
            COS(RADIANS(t.current_longitude) - RADIANS(er.longitude)) +
            SIN(RADIANS(er.latitude))  * SIN(RADIANS(t.current_latitude))
          ), 2
        ) AS distance_km
      FROM rescue_team t
      CROSS JOIN emergency_report er
      WHERE er.report_id           = @reportId
        AND t.availability_status  = 'available'
      ORDER BY distance_km ASC
    `);

  res.json({ success: true, data: result.recordset });
};

// ── POST /api/rescue/assign — Assign team (ACID transaction) ─
// Operator / Admin only (enforced in route)
const assignTeam = async (req, res) => {
  const { reportId, teamId, notes } = req.body;

  if (!reportId || !teamId)
    return res.status(400).json({ success: false, message: 'reportId and teamId are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    // 1. Lock and check team availability
    const teamCheck = await transaction.request()
      .input('teamId', sql.Int, teamId)
      .query(`
        SELECT team_id, availability_status
        FROM rescue_team WITH (UPDLOCK, ROWLOCK)
        WHERE team_id = @teamId
      `);

    if (!teamCheck.recordset.length)
      throw Object.assign(new Error('Team not found'), { statusCode: 404 });

    if (teamCheck.recordset[0].availability_status !== 'available')
      throw Object.assign(
        new Error(`Team is currently '${teamCheck.recordset[0].availability_status}' — not available`),
        { statusCode: 409 }
      );

    // 2. Check report exists and is not already fully assigned
    const reportCheck = await transaction.request()
      .input('reportId', sql.Int, reportId)
      .query(`
        SELECT report_id, status FROM emergency_report
        WHERE report_id = @reportId
      `);

    if (!reportCheck.recordset.length)
      throw Object.assign(new Error('Emergency report not found'), { statusCode: 404 });

    // 3. Insert assignment record
    // trg_team_assigned trigger fires here → automatically sets team status to 'assigned'
    // and writes to team_history
    const assignResult = await transaction.request()
      .input('reportId',   sql.Int,          reportId)
      .input('teamId',     sql.Int,          teamId)
      .input('assignedBy', sql.Int,          req.user.userId)
      .input('notes',      sql.NVarChar(500), notes || null)
      .query(`
        INSERT INTO team_assignment (report_id, team_id, assigned_by, notes)
        OUTPUT INSERTED.assignment_id, INSERTED.assignment_time
        VALUES (@reportId, @teamId, @assignedBy, @notes)
      `);

    // 4. Update report status to 'assigned'
    await transaction.request()
      .input('reportId', sql.Int, reportId)
      .query(`
        UPDATE emergency_report SET status = 'assigned'
        WHERE report_id = @reportId AND status = 'pending'
      `);

    await transaction.commit();

    const assignment = assignResult.recordset[0];

    await writeAuditLog({
      entityName: 'team_assignment',
      entityId:   assignment.assignment_id,
      action:     'INSERT',
      newValue:   { reportId, teamId, assignedBy: req.user.userId },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({
      success: true,
      message: 'Team assigned successfully',
      data: { assignmentId: assignment.assignment_id, assignmentTime: assignment.assignment_time },
    });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── PATCH /api/rescue/assignment/:id/status — Complete/cancel assignment ──
const updateAssignmentStatus = async (req, res) => {
  const { status } = req.body;
  const validStatuses = ['in_progress', 'completed', 'cancelled'];
  if (!validStatuses.includes(status))
    return res.status(400).json({ success: false, message: `Valid statuses: ${validStatuses.join(', ')}` });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    const old = await transaction.request()
      .input('assignmentId', sql.Int, parseInt(req.params.id))
      .query(`SELECT status, team_id FROM team_assignment WHERE assignment_id = @assignmentId`);

    if (!old.recordset.length)
      throw Object.assign(new Error('Assignment not found'), { statusCode: 404 });

    // Update assignment
    // trg_team_completed fires here → sets team back to 'available' when status = 'completed'
    await transaction.request()
      .input('status',       sql.VarChar(20), status)
      .input('assignmentId', sql.Int,         parseInt(req.params.id))
      .query(`
        UPDATE team_assignment
        SET status          = @status,
            completion_time = CASE WHEN @status IN ('completed','cancelled') THEN GETDATE() ELSE completion_time END
        WHERE assignment_id = @assignmentId
      `);

    await transaction.commit();

    await writeAuditLog({
      entityName: 'team_assignment',
      entityId:   parseInt(req.params.id),
      action:     'UPDATE',
      oldValue:   old.recordset[0],
      newValue:   { status },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.json({ success: true, message: `Assignment status updated to '${status}'` });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── GET /api/rescue/history/:teamId ──────────────────────────
const getTeamHistory = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('teamId', sql.Int, parseInt(req.params.teamId))
    .query(`
      SELECT th.*, t.team_name
      FROM team_history th
      JOIN rescue_team  t ON th.team_id = t.team_id
      WHERE th.team_id = @teamId
      ORDER BY th.timestamp DESC
    `);
  res.json({ success: true, data: result.recordset });
};

module.exports = { getAllTeams, getNearestTeams, assignTeam, updateAssignmentStatus, getTeamHistory };
