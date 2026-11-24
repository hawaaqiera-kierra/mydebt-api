-- Cached derived attribute: debt-to-income ratio.
-- DTI = total monthly instalments of active debts / monthly income * 100.
-- Written by the API after every change to income, debts or payments, and
-- recalculated again whenever GET /api/dti is read.
-- DECIMAL(7,2) because the calculation is not capped at 100.
ALTER TABLE debtor
  ADD COLUMN dtiRatio DECIMAL(7,2) DEFAULT NULL AFTER monthlyExpenses;

-- Backfill existing rows from stored income and active debts.
UPDATE debtor d
   SET dtiRatio = CASE
     WHEN COALESCE(d.monthlyIncome, 0) > 0
       THEN ROUND((
         SELECT COALESCE(SUM(x.monthlyInstallment), 0)
           FROM debts x
          WHERE x.debtorID = d.debtorID AND x.status = 'active'
       ) / d.monthlyIncome * 100, 2)
     ELSE 0
   END;
