class Payment {
  #paymentID;
  #debtID;
  #amount;
  #paymentDate;
  #paymentTime;
  #scheduledDate;
  #paymentStatus;

  constructor({
    paymentID,
    debtID,
    amount,
    paymentDate = null,
    paymentTime = null,
    scheduledDate = null,
    paymentStatus = 'pending',
  }) {
    this.#paymentID = paymentID;
    this.#debtID = debtID;
    this.#amount = Number(amount);
    this.#paymentDate = paymentDate;
    this.#paymentTime = paymentTime;
    this.#scheduledDate = scheduledDate;
    this.#paymentStatus = paymentStatus;
  }

  get paymentID() { return this.#paymentID; }
  get debtID() { return this.#debtID; }
  get amount() { return this.#amount; }
  get paymentDate() { return this.#paymentDate; }
  get paymentTime() { return this.#paymentTime; }
  get scheduledDate() { return this.#scheduledDate; }
  get paymentStatus() { return this.#paymentStatus; }

  set amount(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Payment amount must be greater than 0.');
    }
    this.#amount = amount;
  }

  set paymentDate(value) {
    if (value === null || value === undefined || value === '') {
      this.#paymentDate = null;
      return;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('Invalid payment date.');
    this.#paymentDate = value;
  }

  set paymentTime(value) {
    if (value === null || value === undefined || value === '') {
      this.#paymentTime = null;
      return;
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(value))) {
      throw new Error('Invalid payment time.');
    }
    this.#paymentTime = value;
  }

  set scheduledDate(value) {
    if (value === null || value === undefined || value === '') {
      this.#scheduledDate = null;
      return;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('Invalid scheduled date.');
    this.#scheduledDate = value;
  }

  set paymentStatus(value) {
    if (!['pending', 'overdue', 'completed'].includes(value)) {
      throw new Error('Invalid payment status.');
    }
    this.#paymentStatus = value;
  }

  get isCompleted() {
    return this.#paymentStatus === 'completed';
  }

  get isOverdue() {
    return this.#paymentStatus === 'overdue';
  }

  get isPending() {
    return this.#paymentStatus === 'pending';
  }

  toJSON() {
    return {
      paymentID: this.#paymentID,
      debtID: this.#debtID,
      amount: this.#amount,
      paymentDate: this.#paymentDate,
      paymentTime: this.#paymentTime,
      scheduledDate: this.#scheduledDate,
      paymentStatus: this.#paymentStatus,
    };
  }
}

module.exports = Payment;
