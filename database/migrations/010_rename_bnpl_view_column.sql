-- Recreate the read model with the canonical bnplType name.
-- Older migrations used the alias bnplProvider for this column.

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
  bn.bnplType AS bnplType,
  bn.lateCharge,
  d.penalty,
  pt.institutionName,
  pt.studyLevel,
  pt.studyEndDate
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;
