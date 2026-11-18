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

ALTER TABLE debtor DROP COLUMN currency;
ALTER TABLE debtor DROP COLUMN payoff_method;
ALTER TABLE debtor DROP COLUMN notify_reminders;
ALTER TABLE debtor DROP COLUMN notify_overdue;
