// Shared SQL fragments.
//
// DEBT_ROW_SELECT replaces the old `debt_details` view: it joins the parent
// debt row with both subtype tables and derives debtType. debt_ptptn and
// debt_bnpl both use debtID as their primary key, so each LEFT JOIN matches at
// most one row and no duplicate rows can appear.
const DEBT_ROW_SELECT = `
  SELECT d.debtID,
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
         bn.bnplType,
         bn.lateCharge,
         d.penalty,
         pt.institutionName,
         pt.studyLevel,
         pt.studyEndDate
    FROM debts d
    LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
    LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID`;

module.exports = { DEBT_ROW_SELECT };
