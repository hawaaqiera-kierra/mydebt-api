-- MyDebt subtype-table inheritance
-- Date: 2026-11-19
--
-- debt_ptptn and debt_bnpl are child tables of debts. They inherit debtID,
-- so they must not keep a separate auto-increment `id`.
--
-- This migration:
-- 1. drops the legacy child `id` primary key,
-- 2. drops the old unique index on debtID (the primary key replaces it),
-- 3. makes debtID the primary key.
--
-- Back up the database before running this in production.

ALTER TABLE debt_ptptn
  DROP PRIMARY KEY,
  DROP COLUMN id,
  DROP INDEX uq_debt_ptptn_debt,
  ADD PRIMARY KEY (debtID);

ALTER TABLE debt_bnpl
  DROP PRIMARY KEY,
  DROP COLUMN id,
  DROP INDEX uq_debt_bnpl_debt,
  ADD PRIMARY KEY (debtID);
