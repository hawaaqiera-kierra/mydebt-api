-- New payment rows start as pending. A row becomes completed only after the
-- user logs the payment through the API.
ALTER TABLE payments
  MODIFY paymentStatus varchar(20) NOT NULL DEFAULT 'pending';
