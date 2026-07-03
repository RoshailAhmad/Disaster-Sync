// controllers/authController.js
// ─────────────────────────────────────────────────────────────
// Handles: login, logout, register (admin only), get current user
// ─────────────────────────────────────────────────────────────

const bcrypt         = require('bcryptjs');
const jwt            = require('jsonwebtoken');
const { getPool, sql } = require('../config/db');
const { writeAuditLog } = require('../utils/auditLogger');

// ── POST /api/auth/login ──────────────────────────────────────
const login = async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.status(400).json({ success: false, message: 'Email and password are required' });

  const pool = await getPool();

  // Fetch user with roles and permissions in one query
  const result = await pool.request()
    .input('email', sql.VarChar(100), email)
    .query(`
      SELECT
        u.user_id,
        u.first_name,
        u.last_name,
        u.email,
        u.password,
        u.status,
        u.is_active,
        u.failed_login_attempts,
        STRING_AGG(r.role_name,        '|') AS roles,
        STRING_AGG(p.permission_name,  '|') AS permissions
      FROM [user] u
      LEFT JOIN user_role       ur ON u.user_id       = ur.user_id
      LEFT JOIN [role]          r  ON ur.role_id       = r.role_id
      LEFT JOIN role_permission rp ON r.role_id        = rp.role_id
      LEFT JOIN permission      p  ON rp.permission_id = p.permission_id
      WHERE u.email = @email
      GROUP BY u.user_id, u.first_name, u.last_name, u.email,
               u.password, u.status, u.is_active, u.failed_login_attempts
    `);

  const user = result.recordset[0];

  // User not found
  if (!user)
    return res.status(401).json({ success: false, message: 'Invalid email or password' });

  // Account locked
  if (user.status === 'locked')
    return res.status(403).json({ success: false, message: 'Account locked. Contact admin.' });

  // Account inactive
  if (!user.is_active || user.status === 'inactive')
    return res.status(403).json({ success: false, message: 'Account is inactive' });

  // Validate password
  const passwordMatch = await bcrypt.compare(password, user.password);
  if (!passwordMatch) {
    // Increment failed attempts and lock after 5
    const attempts = user.failed_login_attempts + 1;
    const newStatus = attempts >= 5 ? 'locked' : user.status;

    await pool.request()
      .input('attempts', sql.Int,         attempts)
      .input('status',   sql.VarChar(10), newStatus)
      .input('userId',   sql.Int,         user.user_id)
      .query(`
        UPDATE [user]
        SET failed_login_attempts = @attempts, status = @status
        WHERE user_id = @userId
      `);

    return res.status(401).json({
      success: false,
      message: newStatus === 'locked'
        ? 'Account locked after too many failed attempts'
        : 'Invalid email or password',
    });
  }

  // Successful login — reset failed attempts, update last_login
  await pool.request()
    .input('userId', sql.Int, user.user_id)
    .query(`
      UPDATE [user]
      SET failed_login_attempts = 0,
          last_login            = GETDATE()
      WHERE user_id = @userId
    `);

  // Create login session record
  const sessionResult = await pool.request()
    .input('userId',    sql.Int,          user.user_id)
    .input('ipAddress', sql.VarChar(45),  req.ip)
    .input('device',    sql.VarChar(200), req.headers['user-agent'] || null)
    .query(`
      INSERT INTO login_session (user_id, ip_address, device_info)
      OUTPUT INSERTED.session_id
      VALUES (@userId, @ipAddress, @device)
    `);

  const sessionId = sessionResult.recordset[0].session_id;

  // Sign JWT — embed userId and sessionId
  const token = jwt.sign(
    { userId: user.user_id, sessionId },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '8h' }
  );

  // Audit log
  await writeAuditLog({
    entityName: 'login_session',
    entityId:   sessionId,
    action:     'LOGIN',
    newValue:   { email: user.email },
    userId:     user.user_id,
    ipAddress:  req.ip,
  });

  res.json({
    success: true,
    message: 'Login successful',
    token,
    user: {
      userId:    user.user_id,
      firstName: user.first_name,
      lastName:  user.last_name,
      email:     user.email,
      roles:       user.roles       ? [...new Set(user.roles.split('|'))]       : [],
      permissions: user.permissions ? [...new Set(user.permissions.split('|'))] : [],
    },
  });
};

// ── POST /api/auth/logout ─────────────────────────────────────
const logout = async (req, res) => {
  const pool = await getPool();

  // Close the active session
  await pool.request()
    .input('userId', sql.Int, req.user.userId)
    .query(`
      UPDATE login_session
      SET logout_time = GETDATE(),
          is_active   = 0
      WHERE user_id = @userId
        AND is_active = 1
    `);

  await writeAuditLog({
    entityName: 'login_session',
    entityId:   req.user.userId,
    action:     'LOGOUT',
    userId:     req.user.userId,
    ipAddress:  req.ip,
  });

  res.json({ success: true, message: 'Logged out successfully' });
};

// ── POST /api/auth/register  (Admin only) ─────────────────────
const register = async (req, res) => {
  const { firstName, lastName, email, password, roleId, phone } = req.body;

  if (!firstName || !lastName || !email || !password || !roleId)
    return res.status(400).json({ success: false, message: 'All fields are required' });

  const pool = await getPool();

  // Check email uniqueness
  const existing = await pool.request()
    .input('email', sql.VarChar(100), email)
    .query(`SELECT user_id FROM [user] WHERE email = @email`);

  if (existing.recordset.length)
    return res.status(409).json({ success: false, message: 'Email already registered' });

  // Hash password
  const hashedPassword = await bcrypt.hash(password, 12);

  // Insert user + role + phone in a transaction
  const transaction = new (require('mssql').Transaction)(pool);
  await transaction.begin();
  try {
    const userResult = await transaction.request()
      .input('firstName', sql.VarChar(50),  firstName)
      .input('lastName',  sql.VarChar(50),  lastName)
      .input('email',     sql.VarChar(100), email)
      .input('password',  sql.VarChar(255), hashedPassword)
      .query(`
        INSERT INTO [user] (first_name, last_name, email, password)
        OUTPUT INSERTED.user_id
        VALUES (@firstName, @lastName, @email, @password)
      `);

    const newUserId = userResult.recordset[0].user_id;

    // Assign role
    await transaction.request()
      .input('userId', sql.Int, newUserId)
      .input('roleId', sql.Int, roleId)
      .query(`INSERT INTO user_role (user_id, role_id) VALUES (@userId, @roleId)`);

    // Optionally add phone
    if (phone) {
      await transaction.request()
        .input('userId', sql.Int,         newUserId)
        .input('phone',  sql.VarChar(20), phone)
        .query(`INSERT INTO user_phone (user_id, phone) VALUES (@userId, @phone)`);
    }

    await transaction.commit();

    await writeAuditLog({
      entityName: 'user',
      entityId:   newUserId,
      action:     'INSERT',
      newValue:   { email, roleId },
      userId:     req.user.userId,
      ipAddress:  req.ip,
    });

    res.status(201).json({ success: true, message: 'User registered successfully', userId: newUserId });
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

// ── GET /api/auth/me ──────────────────────────────────────────
const getMe = async (req, res) => {
  res.json({ success: true, user: req.user });
};

module.exports = { login, logout, register, getMe };
