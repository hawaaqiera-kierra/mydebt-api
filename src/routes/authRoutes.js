const express = require('express');
const AuthController = require('../controllers/AuthController');

const router = express.Router();
const controller = new AuthController();

router.post('/register', controller.registerAccount);
router.post('/register/verify', controller.verifyAccount);
router.post('/register/resend', controller.resendVerificationCode);
router.post('/login', controller.login);
router.post('/forgot-password', controller.forgotPassword);
router.post('/reset-password/verify', controller.verifyResetCode);
router.post('/reset-password', controller.resetPassword);
router.post('/profile', controller.viewProfile);
router.post('/profile/update', controller.updateFinances);
router.post('/profile/password', controller.updatePassword);

module.exports = router;
