-- The API no longer reads debt_details: every query joins debts with
-- debt_ptptn and debt_bnpl in src/config/queries.js.
-- Run this only after the API version that removed the view is deployed,
-- otherwise the previously deployed code will fail on missing columns.
DROP VIEW IF EXISTS debt_details;
