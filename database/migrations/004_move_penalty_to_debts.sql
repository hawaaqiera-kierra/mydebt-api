-- Move penalty (human-readable consequence) to the shared debts table.
-- It applies to both PTPTN and BNPL, so it belongs in the base table.

ALTER TABLE debts
  ADD COLUMN penalty VARCHAR(255) NOT NULL DEFAULT '' AFTER status;

UPDATE debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID
SET d.penalty = COALESCE(
  NULLIF(pt.penalty, ''),
  NULLIF(bn.penalty, ''),
  d.penalty,
  ''
);

ALTER TABLE debt_ptptn
  DROP COLUMN penalty;

ALTER TABLE debt_bnpl
  DROP COLUMN penalty;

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
  d.penalty,
  d.created_at,
  bn.bnplType AS bnplProvider,
  bn.lateCharge,
  pt.institutionName,
  pt.studyLevel
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;
