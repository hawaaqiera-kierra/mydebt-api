/**
 * Debtor domain model.
 * JavaScript equivalent of the TypeScript access-modifier example:
 * fields are private (#) and exposed through controlled getters.
 */
class Debtor {
  #debtorID;
  #debtorName;
  #debtorEmail;
  #monthlyIncome;
  #monthlyExpenses;

  constructor({ debtorID, debtorName, debtorEmail, monthlyIncome = null, monthlyExpenses = null }) {
    this.#debtorID = debtorID;
    this.#debtorName = debtorName;
    this.#debtorEmail = debtorEmail;
    this.#monthlyIncome = monthlyIncome;
    this.#monthlyExpenses = monthlyExpenses;
  }

  get debtorID() {
    return this.#debtorID;
  }

  get debtorName() {
    return this.#debtorName;
  }

  get debtorEmail() {
    return this.#debtorEmail;
  }

  get monthlyIncome() {
    return this.#monthlyIncome;
  }

  get monthlyExpenses() {
    return this.#monthlyExpenses;
  }

  get incomeAfterExpenses() {
    if (this.#monthlyIncome === null || this.#monthlyExpenses === null) return null;
    return Math.max(0, Number(this.#monthlyIncome) - Number(this.#monthlyExpenses));
  }

  toJSON() {
    return {
      debtorID: this.#debtorID,
      debtorName: this.#debtorName,
      debtorEmail: this.#debtorEmail,
      monthlyIncome: this.#monthlyIncome,
      monthlyExpenses: this.#monthlyExpenses,
    };
  }
}

module.exports = Debtor;
