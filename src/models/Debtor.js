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

  set debtorName(value) {
    const name = String(value).trim();
    if (!name) throw new Error('Debtor name cannot be empty.');
    this.#debtorName = name;
  }

  set debtorEmail(value) {
    const email = String(value).trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Invalid email address.');
    this.#debtorEmail = email;
  }

  set monthlyIncome(value) {
    if (value === null || value === '') {
      this.#monthlyIncome = null;
      return;
    }
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Monthly income cannot be negative.');
    }
    this.#monthlyIncome = amount;
  }

  set monthlyExpenses(value) {
    if (value === null || value === '') {
      this.#monthlyExpenses = null;
      return;
    }
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Monthly expenses cannot be negative.');
    }
    this.#monthlyExpenses = amount;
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
