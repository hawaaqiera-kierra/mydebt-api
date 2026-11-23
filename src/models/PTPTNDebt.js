const Debt = require('./Debt');

class PTPTNDebt extends Debt {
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

module.exports = PTPTNDebt;
