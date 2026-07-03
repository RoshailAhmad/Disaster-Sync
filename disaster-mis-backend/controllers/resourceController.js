// controllers/resourceController.js
// ─────────────────────────────────────────────────────────────
// Resources, warehouses, inventory, resource requests,
// and allocations (using the sp_allocate_resource stored procedure).
// Low stock view + threshold alerts.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const mssql             = require('mssql');

// ── GET /api/resources — All resources ───────────────────────
const getAllResources = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT r.*, 
      COALESCE(SUM(i.quantity), 0) AS total_stock
    FROM resource r
    LEFT JOIN inventory i ON r.resource_id = i.resource_id
    GROUP BY r.resource_id, r.name, r.type, r.unit
    ORDER BY r.type, r.name
  `);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/resources/inventory — Full inventory with warehouse ──
const getInventory = async (req, res) => {
  const pool = await getPool();
  const { warehouseId } = req.query;

  let query = `
    SELECT
      i.resource_id,
      i.warehouse_id,
      r.name         AS resource_name,
      r.type         AS resource_type,
      r.unit,
      wh.location    AS warehouse,
      i.quantity,
      i.threshold,
      (i.quantity - i.threshold)  AS surplus_or_deficit,
      CASE WHEN i.quantity <= i.threshold THEN 'LOW STOCK' ELSE 'OK' END AS stock_status,
      i.last_updated
    FROM inventory i
    JOIN resource  r  ON i.resource_id  = r.resource_id
    JOIN warehouse wh ON i.warehouse_id = wh.warehouse_id
  `;

  const request = pool.request();
  if (warehouseId) {
    query += ` WHERE i.warehouse_id = @warehouseId`;
    request.input('warehouseId', sql.Int, parseInt(warehouseId));
  }

  query += ` ORDER BY stock_status DESC, r.name`;
  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/resources/low-stock — Uses the DB view ──────────
const getLowStockAlerts = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`SELECT * FROM v_low_stock_alerts ORDER BY deficit ASC`);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/resources/warehouses ────────────────────────────
const getWarehouses = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT w.*, u.first_name + ' ' + u.last_name AS manager_name
    FROM warehouse w
    LEFT JOIN [user] u ON w.manager_id = u.user_id
    ORDER BY w.location
  `);
  res.json({ success: true, data: result.recordset });
};

// ── PATCH /api/resources/inventory — Update stock (Warehouse Manager only) ──
const updateInventory = async (req, res) => {
  const { resourceId, warehouseId, quantity, threshold } = req.body;

  if (!resourceId || !warehouseId || quantity === undefined)
    return res.status(400).json({ success: false, message: 'resourceId, warehouseId, quantity are required' });

  if (quantity < 0)
    return res.status(400).json({ success: false, message: 'Quantity cannot be negative' });

  const pool = await getPool();

  // Fetch old for audit
  const old = await pool.request()
    .input('rId', sql.Int, resourceId)
    .input('wId', sql.Int, warehouseId)
    .query(`SELECT quantity, threshold FROM inventory WHERE resource_id = @rId AND warehouse_id = @wId`);

  // trg_prevent_negative_inventory (INSTEAD OF trigger) guards against negatives at DB level too
  await pool.request()
    .input('quantity',    sql.Int, quantity)
    .input('threshold',   sql.Int, threshold  || old.recordset[0]?.threshold || 0)
    .input('resourceId',  sql.Int, resourceId)
    .input('warehouseId', sql.Int, warehouseId)
    .query(`
      UPDATE inventory
      SET quantity  = @quantity,
          threshold = @threshold
      WHERE resource_id = @resourceId AND warehouse_id = @warehouseId
    `);
  // trg_inventory_low_stock fires automatically if quantity just crossed below threshold

  await writeAuditLog({
    entityName: 'inventory',
    entityId:   resourceId,
    action:     'UPDATE',
    oldValue:   old.recordset[0],
    newValue:   { quantity, threshold },
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.json({ success: true, message: 'Inventory updated' });
};

// ── GET /api/resources/requests — Resource requests ──────────
const getResourceRequests = async (req, res) => {
  const pool = await getPool();
  const { status } = req.query;

  const isFieldOfficer = req.user.roles.includes('Field Officer') &&
                        !req.user.roles.includes('Administrator') &&
                        !req.user.roles.includes('Emergency Operator') &&
                        !req.user.roles.includes('Warehouse Manager');

  let query = `
    SELECT
      rreq.request_id,
      rreq.status,
      rreq.priority_level,
      rreq.created_at,
      u.first_name + ' ' + u.last_name AS requested_by,
      u.user_id AS requester_id,
      er.address AS incident_address,
      er.severity_level AS incident_severity
    FROM resource_request rreq
    JOIN [user]             u  ON rreq.user_id  = u.user_id
    LEFT JOIN emergency_report er ON rreq.report_id = er.report_id
    WHERE 1 = 1
  `;

  const request = pool.request();
  if (isFieldOfficer) {
    query += ` AND rreq.user_id = @userId`;
    request.input('userId', sql.Int, req.user.userId);
  }
  if (status) {
    query += ` AND rreq.status = @status`;
    request.input('status', sql.VarChar(20), status);
  }

  query += `
    ORDER BY
      CASE rreq.priority_level
        WHEN 'critical' THEN 1 WHEN 'high' THEN 2
        WHEN 'medium'   THEN 3 WHEN 'low'  THEN 4 ELSE 5
      END,
      rreq.created_at ASC
  `;

  const result = await request.query(query);
  res.json({ success: true, data: result.recordset });
};

// ── POST /api/resources/requests — Create resource request ───
const createResourceRequest = async (req, res) => {
  const { priorityLevel, reportId } = req.body;

  const pool   = await getPool();
  const result = await pool.request()
    .input('priorityLevel', sql.VarChar(10), priorityLevel || 'medium')
    .input('userId',        sql.Int,         req.user.userId)
    .input('reportId',      sql.Int,         reportId || null)
    .query(`
      INSERT INTO resource_request (priority_level, user_id, report_id)
      OUTPUT INSERTED.request_id, INSERTED.status, INSERTED.created_at
      VALUES (@priorityLevel, @userId, @reportId)
    `);

  const req2 = result.recordset[0];
  res.status(201).json({ success: true, message: 'Resource request created', data: req2 });
};

// ── POST /api/resources/allocate — Run sp_allocate_resource (ACID) ──
// Warehouse Manager / Admin only
const allocateResource = async (req, res) => {
  const { requestId, resourceId, warehouseId, quantity } = req.body;

  if (!requestId || !resourceId || !warehouseId || !quantity)
    return res.status(400).json({ success: false, message: 'requestId, resourceId, warehouseId, quantity required' });

  const pool = await getPool();

  // Call the stored procedure — it handles its own ACID transaction internally
  const spResult = await pool.request()
    .input('p_request_id',   sql.Int, requestId)
    .input('p_resource_id',  sql.Int, resourceId)
    .input('p_warehouse_id', sql.Int, warehouseId)
    .input('p_quantity',     sql.Int, quantity)
    .input('p_allocated_by', sql.Int, req.user.userId)
    .output('p_result', sql.VarChar(200))
    .execute('sp_allocate_resource');

  const message = spResult.output.p_result;

  if (!message.startsWith('SUCCESS'))
    return res.status(400).json({ success: false, message });

  res.json({ success: true, message });
};

module.exports = {
  getAllResources, getInventory, getLowStockAlerts, getWarehouses,
  updateInventory, getResourceRequests, createResourceRequest, allocateResource,
};
