-- MyDebt debtor cleanup
-- Date: 2026-11-19
--
-- These preferences are no longer stored or used by the app:
-- - currency
-- - payoff_method
-- - notify_reminders
-- - notify_overdue
--
-- Back up the database before running this in production.

ALTER TABLE debtor
  DROP COLUMN currency,
  DROP COLUMN payoff_method,
  DROP COLUMN notify_reminders,
  DROP COLUMN notify_overdue;
