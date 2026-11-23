const Debt = require('./Debt');

class Debt_ptptn extends Debt {
  #institutionName;
  #studyLevel;
  #studyEndDate;

  constructor({ institutionName, studyLevel, studyEndDate = null, ...debt }) {
    super({ ...debt, debtType: 'PTPTN' });
    this.#institutionName = institutionName;
    this.#studyLevel = studyLevel;
    this.#studyEndDate = studyEndDate;
  }

  get institutionName() { return this.#institutionName; }
  get studyLevel() { return this.#studyLevel; }
  get studyEndDate() { return this.#studyEndDate; }

  set institutionName(value) {
    const name = String(value).trim();
    if (!name) throw new Error('Institution name cannot be empty.');
    this.#institutionName = name;
  }

  set studyLevel(value) {
    const level = String(value).trim();
    if (!level) throw new Error('Study level cannot be empty.');
    this.#studyLevel = level;
  }

  set studyEndDate(value) {
    if (!value) {
      this.#studyEndDate = null;
      return;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('Invalid study end date.');
    this.#studyEndDate = value;
  }

  /** Returns the 12-month full-settlement ujrah waiver deadline. */
  getWaiverDeadline() {
    if (!this.#studyEndDate) return null;
    const date = new Date(this.#studyEndDate);
    if (Number.isNaN(date.getTime())) return null;
    date.setMonth(date.getMonth() + 12);
    return date;
  }

  toJSON() {
    return {
      ...super.toJSON(),
      debtType: 'PTPTN',
      institutionName: this.#institutionName,
      studyLevel: this.#studyLevel,
      studyEndDate: this.#studyEndDate,
    };
  }
}

module.exports = Debt_ptptn;
