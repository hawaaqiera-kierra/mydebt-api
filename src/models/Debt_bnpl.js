const Debt = require('./Debt');

class Debt_bnpl extends Debt {
  #bnplType;
  #lateCharge;

  constructor({ bnplType, lateCharge = 0, ...debt }) {
    super({ ...debt, debtType: 'BNPL' });
    this.#bnplType = bnplType;
    this.#lateCharge = Number(lateCharge);
  }

  get bnplType() { return this.#bnplType; }
  get lateCharge() { return this.#lateCharge; }

  set bnplType(value) {
    const type = String(value).trim();
    if (!['SPayLater', 'Atome', 'GrabPayLater'].includes(type)) {
      throw new Error('Invalid BNPL type.');
    }
    this.#bnplType = type;
  }

  set lateCharge(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Late charge cannot be negative.');
    }
    this.#lateCharge = amount;
  }

  toJSON() {
    return {
      ...super.toJSON(),
      debtType: 'BNPL',
      bnplType: this.#bnplType,
      lateCharge: this.#lateCharge,
    };
  }
}

module.exports = Debt_bnpl;
