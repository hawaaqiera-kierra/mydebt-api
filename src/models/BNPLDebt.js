const Debt = require('./Debt');

class BNPLDebt extends Debt {
  #bnplType;
  #lateCharge;

  constructor({ bnplType, lateCharge = 0, ...debt }) {
    super({ ...debt, debtType: 'BNPL' });
    this.#bnplType = bnplType;
    this.#lateCharge = Number(lateCharge);
  }

  get bnplType() { return this.#bnplType; }
  get lateCharge() { return this.#lateCharge; }

  toJSON() {
    return {
      ...super.toJSON(),
      debtType: 'BNPL',
      bnplType: this.#bnplType,
      lateCharge: this.#lateCharge,
    };
  }
}

module.exports = BNPLDebt;
