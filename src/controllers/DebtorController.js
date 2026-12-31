const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const express = require('express');
const {
  EMAIL_MODE,
  sendVerificationCodeEmail,
  sendPasswordResetEmail,
} = require('../../email');
const DebtorDAO = require('../repositories/DebtorDAO');
const { ApiError } = require('../utils/errors');
const { toDebtorId } = require('../utils/helpers');

const pending = new Map();
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 30 * 1000;

const isEmail = (value) => typeof value === 'string' && /^\S+@\S+\.\S+$/.test(value);
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const makeCode = () => String(Math.floor(Math.random() * 10000)).padStart(4, '0');

const sendError = (res, error) => {
  if (error instanceof ApiError) {
    return res.status(error.status).json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
  console.error(error);
  return res.status(500).json({ error: 'Server error. Please try again.' });
};

function emailFailureMessage(kind = 'verification') {
  return `We could not send the ${kind} email right now. Please try again in a few minutes.`;
}

function logEmailFailure(label, error) {
  console.error(
    `${label}:`,
    error?.providerStatus || '',
    error?.providerCode || '',
    error?.message || error
  );
}

function invalidCode() {
  return new ApiError(400, 'Invalid or expired code.');
}

/**
 * Account and profile controller.
 * Validation, hashing, verification codes and reset rules live here; the DAO
 * only executes SQL.
 */
class DebtorController {
  #repository;

  constructor(repository = new DebtorDAO()) {
    this.#repository = repository;
  }

  // ---------- Account rules ----------

  async #registerAccount({ debtorName, debtorEmail, debtorPassword }) {
    const name = String(debtorName || '').trim();
    const email = String(debtorEmail || '').trim().toLowerCase();
    const password = String(debtorPassword || '');

    if (!name) throw new ApiError(400, 'Please enter your full name.');
    if (name.length > 100) throw new ApiError(400, 'Full name must be 100 characters or fewer.');
    if (!isEmail(email) || email.length > 120) {
      throw new ApiError(400, 'Please enter a valid email address.');
    }
    if (password.length < 8) {
      throw new ApiError(400, 'Password must be at least 8 characters.');
    }

    const existing = await this.#repository.findIdByEmail(email);
    if (existing.length > 0) {
      throw new ApiError(409, 'An account with this email already exists.');
    }

    const old = pending.get(email);
    if (old && Date.now() - old.sentAt < RESEND_COOLDOWN_MS) {
      throw new ApiError(429, 'Please wait a few seconds before requesting another code.');
    }

    const code = makeCode();
    pending.set(email, {
      debtorName: name,
      hash: await bcrypt.hash(password, 10),
      codeHash: sha256(code),
      attempts: 0,
      expiresAt: Date.now() + CODE_TTL_MS,
      sentAt: Date.now(),
    });

    if (EMAIL_MODE === 'email') {
      try {
        await sendVerificationCodeEmail(email, code, 10);
      } catch (error) {
        pending.delete(email);
        logEmailFailure('Verification email failed', error);
        throw new ApiError(502, emailFailureMessage('verification'), 'EMAIL_SEND_FAILED');
      }
      return { ok: true, delivery: 'email' };
    }

    console.log(`[DEMO] signup code for ${email}: ${code}`);
    return { ok: true, delivery: 'device', devCode: code };
  }

  async #verifyAccount({ debtorEmail, code }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    const value = String(code || '').trim();
    if (!email || !/^\d{4}$/.test(value)) throw invalidCode();

    const registration = pending.get(email);
    if (!registration || registration.expiresAt < Date.now()) {
      pending.delete(email);
      throw invalidCode();
    }
    if (registration.attempts >= 5) {
      pending.delete(email);
      throw new ApiError(429, 'Too many wrong attempts. Please register again.');
    }
    if (sha256(value) !== registration.codeHash) {
      registration.attempts += 1;
      throw invalidCode();
    }

    let result;
    try {
      result = await this.#repository.createAccount(
        registration.debtorName,
        email,
        registration.hash
      );
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        pending.delete(email);
        throw new ApiError(409, 'An account with this email already exists.');
      }
      throw error;
    }
    pending.delete(email);

    return {
      status: 201,
      user: {
        debtorID: result.insertId,
        debtorName: registration.debtorName,
        debtorEmail: email,
        monthlyIncome: null,
        monthlyExpenses: null,
      },
    };
  }

  async #resendVerificationCode({ debtorEmail }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    const registration = pending.get(email);
    if (!registration || registration.expiresAt < Date.now()) {
      pending.delete(email);
      throw new ApiError(400, 'Session expired. Please register again.');
    }
    if (Date.now() - registration.sentAt < RESEND_COOLDOWN_MS) {
      throw new ApiError(429, 'Please wait a few seconds before requesting another code.');
    }

    const code = makeCode();
    if (EMAIL_MODE === 'email') {
      try {
        await sendVerificationCodeEmail(email, code, 10);
      } catch (error) {
        logEmailFailure('Verification email resend failed', error);
        throw new ApiError(502, emailFailureMessage('verification'), 'EMAIL_SEND_FAILED');
      }
    } else {
      console.log(`[DEMO] resend code for ${email}: ${code}`);
    }

    registration.codeHash = sha256(code);
    registration.attempts = 0;
    registration.sentAt = Date.now();
    registration.expiresAt = Date.now() + CODE_TTL_MS;

    return EMAIL_MODE === 'email'
      ? { ok: true, delivery: 'email' }
      : { ok: true, delivery: 'device', devCode: code };
  }

  async #login({ debtorEmail, debtorPassword }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    const password = String(debtorPassword || '');
    if (!email || !password) {
      throw new ApiError(400, 'Please enter your email and password.');
    }

    const user = await this.#repository.findForLogin(email);
    const valid = user && (await bcrypt.compare(password, user.debtorPassword));
    if (!valid) throw new ApiError(401, 'Incorrect email or password.');

    return {
      user: {
        debtorID: user.debtorID,
        debtorName: user.debtorName,
        debtorEmail: user.debtorEmail,
        monthlyIncome: user.monthlyIncome,
        monthlyExpenses: user.monthlyExpenses,
      },
    };
  }

  async #forgotPassword({ debtorEmail }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    if (!isEmail(email)) throw new ApiError(400, 'Please enter a valid email address.');

    const rows = await this.#repository.findIdByEmail(email);
    let devCode;
    if (rows.length) {
      const debtorID = rows[0].debtorID;
      const code = makeCode();
      await this.#repository.updateResetToken(debtorID, sha256(code));

      if (EMAIL_MODE === 'email') {
        try {
          await sendPasswordResetEmail(email, code, 30);
        } catch (error) {
          await this.#repository.clearResetToken(debtorID);
          logEmailFailure('Password reset email failed', error);
          throw new ApiError(502, emailFailureMessage('reset'), 'EMAIL_SEND_FAILED');
        }
      } else {
        console.log(`[DEMO] reset code for ${email}: ${code}`);
        devCode = code;
      }
    }

    return EMAIL_MODE === 'email'
      ? { ok: true, delivery: 'email' }
      : { ok: true, delivery: 'device', devCode };
  }

  async #verifyResetCode({ debtorEmail, code }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    const value = String(code || '').trim();
    if (!email || !/^\d{4}$/.test(value)) throw invalidCode();

    const user = await this.#repository.findResetAccount(email);
    if (!user || user.reset_attempts >= 5) throw invalidCode();
    if (sha256(value) !== user.reset_token) {
      await this.#repository.incrementResetAttempts(user.debtorID);
      throw invalidCode();
    }
    return { ok: true };
  }

  async #resetPassword({ debtorEmail, code, debtorPassword }) {
    const email = String(debtorEmail || '').trim().toLowerCase();
    const value = String(code || '').trim();
    const password = String(debtorPassword || '');
    if (!email || !/^\d{4}$/.test(value)) throw invalidCode();
    if (password.length < 8) {
      throw new ApiError(400, 'Password must be at least 8 characters.');
    }

    const user = await this.#repository.findResetAccount(email);
    if (!user || user.reset_attempts >= 5) throw invalidCode();
    if (sha256(value) !== user.reset_token) {
      await this.#repository.incrementResetAttempts(user.debtorID);
      throw invalidCode();
    }

    const hash = await bcrypt.hash(password, 10);
    await this.#repository.updatePassword(user.debtorID, hash);
    return { ok: true };
  }

  async #viewProfile(debtorID) {
    const profile = await this.#repository.viewProfile(debtorID);
    if (!profile) throw new ApiError(404, 'Account not found.');
    return { profile };
  }

  /** Validates the current/new password pair and returns the new hash. */
  async #passwordHashFor(debtorID, currentPassword, newPassword) {
    const current = String(currentPassword || '');
    const next = String(newPassword || '');
    if (!current) throw new ApiError(400, 'Please enter your current password.');
    if (next.length < 8) {
      throw new ApiError(400, 'New password must be at least 8 characters.');
    }

    const storedHash = await this.#repository.getPasswordHash(debtorID);
    if (!storedHash) throw new ApiError(404, 'Account not found.');

    const matches = await bcrypt.compare(current, storedHash);
    if (!matches) {
      throw new ApiError(
        401,
        'Current password is incorrect. Use "Forgot password?" if you cannot remember it.'
      );
    }
    if (await bcrypt.compare(next, storedHash)) {
      throw new ApiError(400, 'Your new password must be different from the current password.');
    }

    return bcrypt.hash(next, 10);
  }

  /**
   * Combined "Update profile": finances and password can be saved together
   * or independently. Everything is validated before the single UPDATE so a
   * wrong current password leaves the finances untouched as well.
   */
  async #updateProfile({ debtorID, monthlyIncome, monthlyExpenses, currentPassword, newPassword }) {
    const hasIncome = monthlyIncome !== undefined;
    const hasExpenses = monthlyExpenses !== undefined;
    const wantsPassword = newPassword !== undefined && String(newPassword) !== '';

    if (!hasIncome && !hasExpenses && !wantsPassword) {
      throw new ApiError(400, 'Nothing to update.');
    }

    const updates = {};

    if (hasIncome) {
      const rawIncome = String(monthlyIncome ?? '').replace(/,/g, '').trim();
      let income = null;
      if (rawIncome !== '') {
        income = Number(rawIncome);
        if (!Number.isFinite(income) || income < 0 || income >= 100000000) {
          throw new ApiError(400, 'Monthly income must be a valid number.');
        }
      }
      updates.monthlyIncome = income;
    }

    if (hasExpenses) {
      const rawExpenses = String(monthlyExpenses ?? '').replace(/,/g, '').trim();
      let expenses = null;
      if (rawExpenses !== '') {
        expenses = Number(rawExpenses);
        if (!Number.isFinite(expenses) || expenses < 0 || expenses >= 100000000) {
          throw new ApiError(400, 'Monthly expenses must be a valid number.');
        }
      }
      updates.monthlyExpenses = expenses;
    }

    if (wantsPassword) {
      updates.passwordHash = await this.#passwordHashFor(debtorID, currentPassword, newPassword);
    }

    await this.#repository.updateProfile(debtorID, updates);
    // Income changes the ratio, so the cached value is refreshed immediately.
    if (hasIncome || hasExpenses) await this.#repository.recalculateDTI(debtorID);
    return this.#viewProfile(debtorID);
  }

  async #updatePassword({ debtorID, currentPassword, newPassword }) {
    const passwordHash = await this.#passwordHashFor(debtorID, currentPassword, newPassword);
    await this.#repository.updateProfile(debtorID, { passwordHash });
    return { ok: true };
  }

  // ---------- HTTP handlers ----------

  registerAccount = async (req, res) => {
    try {
      res.json(await this.#registerAccount(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  verifyAccount = async (req, res) => {
    try {
      const result = await this.#verifyAccount(req.body);
      res.status(result.status).json({ user: result.user });
    } catch (error) {
      sendError(res, error);
    }
  };

  resendVerificationCode = async (req, res) => {
    try {
      res.json(await this.#resendVerificationCode(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  login = async (req, res) => {
    try {
      res.json(await this.#login(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  forgotPassword = async (req, res) => {
    try {
      res.json(await this.#forgotPassword(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  verifyResetCode = async (req, res) => {
    try {
      res.json(await this.#verifyResetCode(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  resetPassword = async (req, res) => {
    try {
      res.json(await this.#resetPassword(req.body));
    } catch (error) {
      sendError(res, error);
    }
  };

  viewProfile = async (req, res) => {
    try {
      const debtorID = toDebtorId(req.body.debtorID);
      if (!debtorID) throw new ApiError(400, 'Missing debtor.');
      res.json(await this.#viewProfile(debtorID));
    } catch (error) {
      sendError(res, error);
    }
  };

  updateProfile = async (req, res) => {
    try {
      const debtorID = toDebtorId(req.body.debtorID);
      if (!debtorID) throw new ApiError(400, 'Missing debtor.');
      const result = await this.#updateProfile({
        debtorID,
        monthlyIncome: req.body.monthlyIncome,
        monthlyExpenses: req.body.monthlyExpenses,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  updatePassword = async (req, res) => {
    try {
      const debtorID = toDebtorId(req.body.debtorID);
      if (!debtorID) throw new ApiError(400, 'Missing debtor.');
      const result = await this.#updatePassword({
        debtorID,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  // ---------- Routes ----------

  router() {
    const router = express.Router();
    router.post('/register', this.registerAccount);
    router.post('/register/verify', this.verifyAccount);
    router.post('/register/resend', this.resendVerificationCode);
    router.post('/login', this.login);
    router.post('/forgot-password', this.forgotPassword);
    router.post('/reset-password/verify', this.verifyResetCode);
    router.post('/reset-password', this.resetPassword);
    router.post('/profile', this.viewProfile);
    router.post('/profile/update', this.updateProfile);
    router.post('/profile/password', this.updatePassword);
    return router;
  }
}

module.exports = new DebtorController().router();
