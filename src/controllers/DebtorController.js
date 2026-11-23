const AuthService = require('../services/AuthService');
const { ApiError } = require('../utils/errors');

const toDebtorId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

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

class DebtorController {
  #service;

  constructor(service = new AuthService()) {
    this.#service = service;
  }

  registerAccount = async (req, res) => {
    try {
      const result = await this.#service.registerAccount(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  verifyAccount = async (req, res) => {
    try {
      const result = await this.#service.verifyAccount(req.body);
      res.status(result.status).json({ user: result.user });
    } catch (error) {
      sendError(res, error);
    }
  };

  resendVerificationCode = async (req, res) => {
    try {
      const result = await this.#service.resendVerificationCode(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  login = async (req, res) => {
    try {
      const result = await this.#service.login(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  forgotPassword = async (req, res) => {
    try {
      const result = await this.#service.forgotPassword(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  verifyResetCode = async (req, res) => {
    try {
      const result = await this.#service.verifyResetCode(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  resetPassword = async (req, res) => {
    try {
      const result = await this.#service.resetPassword(req.body);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  viewProfile = async (req, res) => {
    try {
      const debtorID = toDebtorId(req.body.debtorID);
      if (!debtorID) throw new ApiError(400, 'Missing debtor.');
      const result = await this.#service.viewProfile(debtorID);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };

  updateFinances = async (req, res) => {
    try {
      const debtorID = toDebtorId(req.body.debtorID);
      if (!debtorID) throw new ApiError(400, 'Missing debtor.');
      const result = await this.#service.updateFinances({
        debtorID,
        monthlyIncome: req.body.monthlyIncome,
        monthlyExpenses: req.body.monthlyExpenses,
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
      const result = await this.#service.updatePassword({
        debtorID,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  };
}

module.exports = DebtorController;
