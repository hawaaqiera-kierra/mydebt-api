-- Remove unused debtor columns.
-- auth_provider was never written or read (always defaulted to 'local').
-- debtorPhoneNumber was never used by the app.

ALTER TABLE debtor
  DROP COLUMN auth_provider,
  DROP COLUMN debtorPhoneNumber;
