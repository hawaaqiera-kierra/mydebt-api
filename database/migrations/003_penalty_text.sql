-- Penalty is a human-readable consequence, not a money amount.
--
-- Examples:
-- - SPayLater: "Account will be frozen"
-- - PTPTN: "CCRIS record will be affected"
--
-- lateCharge remains the numeric policy value; penalty stores the backend
-- explanation that is shown/reported alongside the debt.

ALTER TABLE debt_bnpl
  MODIFY COLUMN penalty VARCHAR(255) NOT NULL DEFAULT '';

ALTER TABLE debt_ptptn
  ADD COLUMN penalty VARCHAR(255) NOT NULL DEFAULT '' AFTER studyLevel;

UPDATE debt_bnpl
SET penalty = CASE bnplType
  WHEN 'SPayLater' THEN 'Account will be frozen'
  WHEN 'Atome' THEN 'Account may be restricted'
  WHEN 'GrabPayLater' THEN 'Account may be restricted'
  ELSE 'Late payment penalty applies'
END;

UPDATE debt_ptptn
SET penalty = 'CCRIS record will be affected';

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
  COALESCE(bn.penalty, pt.penalty) AS penalty,
  pt.institutionName,
  pt.studyLevel
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;
