-- MyDebt schema cleanup
-- Date: 2026-11-17
--
-- Goals:
-- 1. Move debt type out of the base debts table (inheritance via debt_ptptn/debt_bnpl).
-- 2. Remove duplicated BNPL provider from debts (stored in debt_bnpl).
-- 3. Remove unused debtor settings: notify_weekly, biometric_lock.
-- 4. Keep AUTO_INCREMENT on debtor, debts and payments; subtype tables inherit debtID.
--
-- IMPORTANT: back up the database before running this file in production.
-- Run this file before 006_child_tables_debtid_primary_key.sql.
-- MySQL DDL statements commit automatically, so run this during a maintenance window.

-- ---------------------------------------------------------------------------
-- 1. Make sure every existing debt has exactly one subtype row.
-- ---------------------------------------------------------------------------

INSERT INTO debt_ptptn (debtID, institutionName, studyLevel)
SELECT d.debtID, 'PTPTN', 'Bachelor'
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
WHERE d.debtType = 'PTPTN' AND pt.debtID IS NULL;

INSERT INTO debt_bnpl (debtID, bnplType)
SELECT d.debtID, COALESCE(NULLIF(d.bnplProvider, ''), 'SPayLater')
FROM debts d
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID
WHERE d.debtType = 'BNPL' AND bn.debtID IS NULL;

-- Remove duplicate subtype rows, keeping the oldest row per debt.
DELETE pt FROM debt_ptptn pt
JOIN debt_ptptn keep ON keep.debtID = pt.debtID AND keep.id < pt.id;

DELETE bn FROM debt_bnpl bn
JOIN debt_bnpl keep ON keep.debtID = bn.debtID AND keep.id < bn.id;

-- One subtype row per debt.
ALTER TABLE debt_ptptn
  ADD UNIQUE KEY uq_debt_ptptn_debt (debtID);

ALTER TABLE debt_bnpl
  ADD UNIQUE KEY uq_debt_bnpl_debt (debtID);

-- ---------------------------------------------------------------------------
-- 2. Remove the duplicated/unused base-table columns.
-- ---------------------------------------------------------------------------

ALTER TABLE debts
  DROP COLUMN debtType,
  DROP COLUMN bnplProvider;

ALTER TABLE debtor
  DROP COLUMN notify_weekly,
  DROP COLUMN biometric_lock;

-- ---------------------------------------------------------------------------
-- 3. Read model that restores debtType / bnplProvider for the API.
--    Writes still go to the base table; reads use this view.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW debt_details AS
SELECT
  d.debtID,
  d.debtorID,
  d.debtName,
  CASE
    WHEN pt.debtID IS NOT NULL THEN 'PTPTN'
    WHEN bn.debtID IS NOT NULL THEN 'BNPL'
    ELSE NULL
  END AS debtType,
  d.principalAmount,
  d.remainingAmount,
  d.interestRate,
  d.monthlyInstallment,
  d.startDate,
  d.dueDate,
  d.reminderDaysBefore,
  d.installmentDuration,
  d.notes,
  d.status,
  d.created_at,
  bn.bnplType AS bnplProvider,
  pt.institutionName,
  pt.studyLevel
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;

-- ---------------------------------------------------------------------------
-- 4. IDs
-- ---------------------------------------------------------------------------
-- All current primary keys are already AUTO_INCREMENT:
--   debtor.debtorID
--   debts.debtID
--   payments.paymentID
-- New rows receive the next ID automatically; updates keep the existing ID.
--
-- Note: the child subtype tables no longer have their own `id`.
-- See 006_child_tables_debtid_primary_key.sql; they use debtID as the
-- primary key because they inherit from debts.
