// routes/auth.js
const express  = require('express');
const router   = express.Router();
const { login, logout, register, getMe } = require('../controllers/authController');
const { authenticate, authorize }        = require('../middleware/auth');
const { asyncHandler }                   = require('../middleware/errorHandler');

router.post('/login',    asyncHandler(login));
router.post('/logout',   authenticate, asyncHandler(logout));
router.post('/register', authenticate, authorize('CREATE_USER'), asyncHandler(register));
router.get('/me',        authenticate, asyncHandler(getMe));

module.exports = router;
