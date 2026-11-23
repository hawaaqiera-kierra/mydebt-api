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
