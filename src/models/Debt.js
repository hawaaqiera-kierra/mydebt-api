/**
 * Shared debt domain model.
 * Private (#) fields expose a controlled public API.
 */
class Debt {
  #debtID;
  #debtorID;
  #debtName;
  #principalAmount;
  #remainingAmount;
  #interestRate;
  #monthlyInstallment;
  #dueDate;
  #status;
  #debtType;

  constructor({
    debtID,
    debtorID,
    debtName,
    principalAmount,
    remainingAmount,
    interestRate,
    monthlyInstallment,
    dueDate,
    status = 'active',
    debtType,
  }) {
    this.#debtID = debtID;
    this.#debtorID = debtorID;
    this.#debtName = debtName;
    this.#principalAmount = Number(principalAmount);
    this.#remainingAmount = Number(remainingAmount);
    this.#interestRate = Number(interestRate);
    this.#monthlyInstallment = Number(monthlyInstallment);
    this.#dueDate = Number(dueDate);
    this.#status = status;
    this.#debtType = debtType;
  }

  get debtID() { return this.#debtID; }
  get debtorID() { return this.#debtorID; }
  get debtName() { return this.#debtName; }
  get principalAmount() { return this.#principalAmount; }
  get remainingAmount() { return this.#remainingAmount; }
  get interestRate() { return this.#interestRate; }
  get monthlyInstallment() { return this.#monthlyInstallment; }
  get dueDate() { return this.#dueDate; }
  get status() { return this.#status; }
  get debtType() { return this.#debtType; }

  set debtName(value) {
    const name = String(value).trim();
    if (!name) throw new Error('Debt name cannot be empty.');
    this.#debtName = name;
  }

  set principalAmount(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Principal amount must be greater than 0.');
    }
    this.#principalAmount = amount;
  }

  set remainingAmount(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Remaining amount cannot be negative.');
    }
    this.#remainingAmount = amount;
  }

  set interestRate(value) {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error('Interest rate cannot be negative.');
    }
    this.#interestRate = rate;
  }

  set monthlyInstallment(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Monthly instalment must be greater than 0.');
    }
    this.#monthlyInstallment = amount;
  }

  set dueDate(value) {
    const day = Number(value);
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      throw new Error('Due date must be between 1 and 31.');
    }
    this.#dueDate = day;
  }

  set status(value) {
    if (!['active', 'paid', 'deleted'].includes(value)) {
      throw new Error('Invalid debt status.');
    }
    this.#status = value;
  }

  get isActive() {
    return this.#status === 'active';
  }

  get isPaid() {
    return this.#status === 'paid';
  }

  get paidPercentage() {
    if (this.#principalAmount <= 0) return 0;
    const paid = this.#principalAmount - this.#remainingAmount;
    return Math.min(100, Math.max(0, Math.round((paid / this.#principalAmount) * 100)));
  }

  getSummary() {
    return `${this.#debtName} has RM ${this.#remainingAmount.toFixed(2)} remaining.`;
  }

  toJSON() {
    return {
      debtID: this.#debtID,
      debtorID: this.#debtorID,
      debtName: this.#debtName,
      debtType: this.#debtType,
      principalAmount: this.#principalAmount,
      remainingAmount: this.#remainingAmount,
      interestRate: this.#interestRate,
      monthlyInstallment: this.#monthlyInstallment,
      dueDate: this.#dueDate,
      status: this.#status,
    };
  }
}

module.exports = Debt;
