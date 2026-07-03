// controllers/hospitalController.js
// ─────────────────────────────────────────────────────────────
// Hospital capacity, patient admission (ACID), load balancing.
// Uses v_hospital_capacity view for the dashboard.
// ─────────────────────────────────────────────────────────────

const { getPool, sql }  = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');
const mssql             = require('mssql');

// ── GET /api/hospitals — Capacity dashboard (via view) ────────
const getAllHospitals = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT * FROM v_hospital_capacity ORDER BY occupancy_pct DESC
  `);
  res.json({ success: true, data: result.recordset });
};

// ── GET /api/hospitals/best-available — Recommend hospital ───
const getBestHospital = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request().query(`
    SELECT TOP (3)
      h.hospital_id,
      h.name,
      h.location,
      h.hospital_type,
      h.available_beds,
      COUNT(CASE WHEN p.condition = 'critical' THEN 1 END) AS current_critical_patients
    FROM hospital h
    LEFT JOIN patient p ON h.hospital_id = p.hospital_id
    WHERE h.available_beds > 0
    GROUP BY h.hospital_id, h.name, h.location, h.hospital_type, h.available_beds
    ORDER BY h.available_beds DESC, current_critical_patients ASC
  `);
  res.json({ success: true, data: result.recordset });
};

// ── POST /api/hospitals/admit — Admit patient (ACID transaction) ──
const admitPatient = async (req, res) => {
  const { name, condition, bloodType, emergencyContact, hospitalId } = req.body;

  if (!name || !condition || !hospitalId)
    return res.status(400).json({ success: false, message: 'name, condition, hospitalId are required' });

  const pool        = await getPool();
  const transaction = new mssql.Transaction(pool);

  await transaction.begin();
  try {
    // 1. Lock and check hospital has available beds
    const hospCheck = await transaction.request()
      .input('hospitalId', sql.Int, hospitalId)
      .query(`
        SELECT hospital_id, name, available_beds
        FROM hospital WITH (UPDLOCK, ROWLOCK)
        WHERE hospital_id = @hospitalId
      `);

    if (!hospCheck.recordset.length)
      throw Object.assign(new Error('Hospital not found'), { statusCode: 404 });

    const hospital = hospCheck.recordset[0];
    if (hospital.available_beds <= 0)
      throw Object.assign(new Error(`${hospital.name} has no available beds`), { statusCode: 409 });

    // 2. Insert patient
    const patientResult = await transaction.request()
      .input('name',             sql.VarChar(100), name)
      .input('condition',        sql.VarChar(20),  condition)
      .input('bloodType',        sql.VarChar(5),   bloodType || null)
      .input('emergencyContact', sql.VarChar(100), emergencyContact || null)
      .input('hospitalId',       sql.Int,          hospitalId)
      .query(`
        INSERT INTO patient (name, condition, blood_type, emergency_contact, hospital_id)
        OUTPUT INSERTED.patient_id, INSERTED.admitted_time
        VALUES (@name, @condition, @bloodType, @emergencyContact, @hospitalId)
      `);

    // 3. Decrement available beds
    await transaction.request()
      .input('hospitalId', sql.Int, hospitalId)
      .query(`
        UPDATE hospital
        SET available_beds = available_beds - 1
        WHERE hospital_id = @hospitalId
      `);

    await transaction.commit();

    const patient = patientResult.recordset[0];

    await writeAuditLog({
      entityName: 'patient',
      entityId:   patient.patient_id,
      action:     'INSERT',
      newValue:   { name, condition, hospitalId },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({
      success: true,
      message: `Patient admitted to ${hospital.name}`,
      data: patient,
    });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── PATCH /api/hospitals/patient/:id/status — Update patient status ──
const updatePatientStatus = async (req, res) => {
  const { status, condition } = req.body;
  const pool = await getPool();

  const old = await pool.request()
    .input('patientId', sql.Int, parseInt(req.params.id))
    .query(`SELECT patient_id, status, condition, hospital_id FROM patient WHERE patient_id = @patientId`);

  if (!old.recordset.length)
    return res.status(404).json({ success: false, message: 'Patient not found' });

  const oldData = old.recordset[0];

  // If patient is being discharged, free up a bed
  if (status === 'Discharged' && oldData.status !== 'Discharged') {
    const transaction = new mssql.Transaction(pool);
    await transaction.begin();
    try {
      await transaction.request()
        .input('status',    sql.VarChar(50), status)
        .input('condition', sql.VarChar(20), condition || oldData.condition)
        .input('patientId', sql.Int,         parseInt(req.params.id))
        .query(`UPDATE patient SET status = @status, condition = @condition WHERE patient_id = @patientId`);

      await transaction.request()
        .input('hospitalId', sql.Int, oldData.hospital_id)
        .query(`UPDATE hospital SET available_beds = available_beds + 1 WHERE hospital_id = @hospitalId`);

      await transaction.commit();
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } else {
    await pool.request()
      .input('status',    sql.VarChar(50), status || oldData.status)
      .input('condition', sql.VarChar(20), condition || oldData.condition)
      .input('patientId', sql.Int,         parseInt(req.params.id))
      .query(`UPDATE patient SET status = @status, condition = @condition WHERE patient_id = @patientId`);
  }

  await writeAuditLog({
    entityName: 'patient',
    entityId:   parseInt(req.params.id),
    action:     'UPDATE',
    oldValue:   oldData,
    newValue:   { status, condition },
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.json({ success: true, message: 'Patient status updated' });
};

// ── GET /api/hospitals/:id/patients ──────────────────────────
const getHospitalPatients = async (req, res) => {
  const pool   = await getPool();
  const result = await pool.request()
    .input('hospitalId', sql.Int, parseInt(req.params.id))
    .query(`
      SELECT p.*, h.name AS hospital_name
      FROM patient p
      JOIN hospital h ON p.hospital_id = h.hospital_id
      WHERE p.hospital_id = @hospitalId
      ORDER BY
        CASE p.condition
          WHEN 'critical'   THEN 1 WHEN 'serious'    THEN 2
          WHEN 'stable'     THEN 3 WHEN 'recovering' THEN 4 ELSE 5
        END
    `);
  res.json({ success: true, data: result.recordset });
};

module.exports = { getAllHospitals, getBestHospital, admitPatient, updatePatientStatus, getHospitalPatients };
