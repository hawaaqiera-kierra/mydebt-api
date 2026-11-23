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
