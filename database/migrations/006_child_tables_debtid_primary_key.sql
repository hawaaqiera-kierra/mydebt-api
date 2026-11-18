-- MyDebt subtype-table inheritance
-- Date: 2026-11-19
--
-- debt_ptptn and debt_bnpl are child tables of debts. They inherit debtID,
-- so they must not keep a separate auto-increment `id`.
--
-- TiDB does not support dropping a primary-key column. Rebuild each child
-- table instead: create a new table with debtID as primary key, copy the rows,
-- then swap the table names.
--
-- Back up the database before running this in production.

-- PTPTN child table ---------------------------------------------------------
DROP TABLE IF EXISTS debt_ptptn_new_pk;
CREATE TABLE debt_ptptn_new_pk (
  debtID int(11) NOT NULL,
  institutionName varchar(120) NOT NULL,
  studyLevel varchar(60) NOT NULL,
  PRIMARY KEY (debtID),
  CONSTRAINT debt_ptptn_ibfk_rebuild FOREIGN KEY (debtID)
    REFERENCES debts (debtID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO debt_ptptn_new_pk (debtID, institutionName, studyLevel)
SELECT debtID, institutionName, studyLevel FROM debt_ptptn;

RENAME TABLE debt_ptptn TO debt_ptptn_old_pk,
             debt_ptptn_new_pk TO debt_ptptn;
DROP TABLE debt_ptptn_old_pk;

-- BNPL child table ----------------------------------------------------------
DROP TABLE IF EXISTS debt_bnpl_new_pk;
CREATE TABLE debt_bnpl_new_pk (
  debtID int(11) NOT NULL,
  bnplType varchar(60) NOT NULL,
  lateCharge decimal(12,2) NOT NULL DEFAULT 0.00,
  PRIMARY KEY (debtID),
  CONSTRAINT debt_bnpl_ibfk_rebuild FOREIGN KEY (debtID)
    REFERENCES debts (debtID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO debt_bnpl_new_pk (debtID, bnplType, lateCharge)
SELECT debtID, bnplType, lateCharge FROM debt_bnpl;

RENAME TABLE debt_bnpl TO debt_bnpl_old_pk,
             debt_bnpl_new_pk TO debt_bnpl;
DROP TABLE debt_bnpl_old_pk;
