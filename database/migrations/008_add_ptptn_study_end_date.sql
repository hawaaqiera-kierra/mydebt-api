-- MyDebt PTPTN study completion date
-- Date: 2026-11-19
--
-- The PTPTN ujrah waiver depends on when the borrower finished studying.
-- The free/waiver option itself is derived by the API; only the date is stored.

ALTER TABLE debt_ptptn
  ADD COLUMN studyEndDate date DEFAULT NULL AFTER studyLevel;
