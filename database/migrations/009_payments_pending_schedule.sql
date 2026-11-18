-- Pending and overdue payment rows are scheduled, not paid.
-- Keep the actual payment date/time empty until the user pays, and use
-- scheduledDate to identify the due date/month of the scheduled row.

ALTER TABLE payments MODIFY paymentDate date NULL;
ALTER TABLE payments MODIFY paymentTime time NULL;
ALTER TABLE payments ADD COLUMN scheduledDate date DEFAULT NULL AFTER paymentTime;

UPDATE payments
   SET scheduledDate = paymentDate,
       paymentDate = NULL,
       paymentTime = NULL
 WHERE paymentStatus IN ('pending', 'overdue')
   AND scheduledDate IS NULL
   AND paymentDate IS NOT NULL;
