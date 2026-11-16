-- Add backend-owned late-charge values to the BNPL subtype table.
--
-- lateCharge and penalty are copied from the backend policy for the provider.
-- The live late-fee calculation remains in server.js / DEBT_POLICIES; these
-- columns are a stored snapshot for reporting and database reference.
--
-- For SPayLater and Atome both values are the flat policy late penalty.
-- For GrabPayLater both are 0 because its fee is percentage-based and is
-- calculated from lateFeeRate / lateInterestRate at payment time.

ALTER TABLE debt_bnpl
  ADD COLUMN lateCharge DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER bnplType,
  ADD COLUMN penalty DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER lateCharge;

UPDATE debt_bnpl
SET
  lateCharge = CASE bnplType
    WHEN 'SPayLater' THEN 10.00
    WHEN 'Atome' THEN 23.00
    WHEN 'GrabPayLater' THEN 0.00
    ELSE 0.00
  END,
  penalty = CASE bnplType
    WHEN 'SPayLater' THEN 10.00
    WHEN 'Atome' THEN 23.00
    WHEN 'GrabPayLater' THEN 0.00
    ELSE 0.00
  END;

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
  bn.lateCharge,
  bn.penalty,
  pt.institutionName,
  pt.studyLevel
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;
