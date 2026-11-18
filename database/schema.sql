-- MyDebt database schema (fresh install)
-- Use this file when creating a new local or hosted MySQL/TiDB database.
-- Existing databases should run database/migrations/006_child_tables_debtid_primary_key.sql instead.

CREATE TABLE IF NOT EXISTS debtor (
  debtorID int(11) NOT NULL AUTO_INCREMENT,
  debtorName varchar(100) NOT NULL,
  debtorEmail varchar(120) NOT NULL,
  debtorPassword varchar(255) NOT NULL,
  monthlyIncome decimal(12,2) DEFAULT NULL,
  monthlyExpenses decimal(12,2) DEFAULT NULL,
  currency varchar(10) DEFAULT 'MYR',
  payoff_method varchar(10) DEFAULT 'avalanche',
  notify_reminders tinyint(1) DEFAULT 1,
  notify_overdue tinyint(1) DEFAULT 1,
  reset_token varchar(255) DEFAULT NULL,
  reset_expires datetime DEFAULT NULL,
  reset_attempts int(11) DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (debtorID),
  UNIQUE KEY debtorEmail (debtorEmail)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS debts (
  debtID int(11) NOT NULL AUTO_INCREMENT,
  debtorID int(11) NOT NULL,
  debtName varchar(100) NOT NULL,
  principalAmount decimal(12,2) NOT NULL,
  remainingAmount decimal(12,2) NOT NULL,
  interestRate decimal(5,2) NOT NULL DEFAULT 0.00,
  monthlyInstallment decimal(12,2) NOT NULL,
  startDate date NOT NULL,
  dueDate tinyint(4) NOT NULL,
  reminderDaysBefore int(11) NOT NULL DEFAULT 3,
  installmentDuration int(11) NOT NULL,
  notes varchar(255) DEFAULT NULL,
  status enum('active','paid','deleted') NOT NULL DEFAULT 'active',
  penalty varchar(255) NOT NULL DEFAULT '',
  created_at timestamp NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (debtID),
  KEY debtorID (debtorID),
  CONSTRAINT debts_ibfk_1 FOREIGN KEY (debtorID) REFERENCES debtor (debtorID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- PTPTN-specific fields (inheritance subtype).
-- debtID is the primary key and the foreign key to debts.debtID.
-- There is no separate subtype id: one subtype row exists per debt.
CREATE TABLE IF NOT EXISTS debt_ptptn (
  debtID int(11) NOT NULL,
  institutionName varchar(120) NOT NULL,
  studyLevel varchar(60) NOT NULL,
  PRIMARY KEY (debtID),
  CONSTRAINT debt_ptptn_ibfk_1 FOREIGN KEY (debtID) REFERENCES debts (debtID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- BNPL-specific fields (inheritance subtype).
-- debtID is the primary key and the foreign key to debts.debtID.
CREATE TABLE IF NOT EXISTS debt_bnpl (
  debtID int(11) NOT NULL,
  bnplType varchar(60) NOT NULL,
  lateCharge decimal(12,2) NOT NULL DEFAULT 0.00,
  PRIMARY KEY (debtID),
  CONSTRAINT debt_bnpl_ibfk_1 FOREIGN KEY (debtID) REFERENCES debts (debtID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS payments (
  paymentID int(11) NOT NULL AUTO_INCREMENT,
  debtID int(11) NOT NULL,
  amount decimal(12,2) NOT NULL,
  paymentDate date NOT NULL,
  paymentTime time NOT NULL,
  paymentStatus varchar(20) NOT NULL DEFAULT 'completed',
  PRIMARY KEY (paymentID),
  KEY debtID (debtID),
  CONSTRAINT payments_ibfk_1 FOREIGN KEY (debtID) REFERENCES debts (debtID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Read model used by the API. It restores debtType / bnplProvider without
-- duplicating those columns in the base debts table.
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
  d.penalty,
  pt.institutionName,
  pt.studyLevel
FROM debts d
LEFT JOIN debt_ptptn pt ON pt.debtID = d.debtID
LEFT JOIN debt_bnpl bn ON bn.debtID = d.debtID;
