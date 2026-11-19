# Database files

- `schema.sql` — clean schema for a fresh database.
- `migrations/001_remove_unused_columns.sql` — removed unused columns and added
  inheritance.
- `migrations/002_add_bnpl_late_charge.sql` — added BNPL lateCharge.
- `migrations/003_penalty_text.sql` — made penalty human-readable.
- `migrations/004_move_penalty_to_debts.sql` — moved penalty to `debts`.
- `migrations/005_remove_unused_debtor_columns.sql` — removed unused debtor
  `auth_provider` and `debtorPhoneNumber`.
- `migrations/006_child_tables_debtid_primary_key.sql` — made `debtID` the
  primary key of the subtype tables.
- `migrations/007_remove_debtor_preferences.sql` — removed debtor preference
  columns.
- `migrations/008_add_ptptn_study_end_date.sql` — added PTPTN study end date.
- `migrations/009_payments_pending_schedule.sql` — allows pending/overdue rows
  to have no payment date/time and adds `scheduledDate`.
- `migrations/010_rename_bnpl_view_column.sql` — exposes the BNPL provider as
  `bnplType` in the `debt_details` view.
- `migrations/011_payment_status_default_pending.sql` — makes `pending` the
  default status for new payment rows.

The hosted database is upgraded automatically on startup when
`DB_AUTO_MIGRATE=true` is set on Render.

## Local database

```text
host: 127.0.0.1
port: 3307
user: root
password: (empty locally)
database: mydebtsystem
```

## Applying the migration to another database

1. Back up the database first.
2. Run `migrations/001_remove_unused_columns.sql`.
3. Verify `debt_details` returns rows.
4. Restart the API.

## Fresh install

Run `schema.sql` against an empty database, then start the API.

## Inheritance

- `debts` contains shared debt fields, including `penalty`.
- `debt_ptptn` contains PTPTN-only fields.
- `debt_bnpl` contains BNPL-only fields plus the numeric `lateCharge`.
- `debt_details` is a read-only view used by the API to expose `debtType`,
  `bnplType`, `lateCharge` and `penalty` without storing the type/provider
  in `debts`.

The API always writes `lateCharge` and `penalty` from `DEBT_POLICIES`
(not from client input). Examples:

- SPayLater: `lateCharge = 10.00`, `penalty = "Account will be frozen"`
- PTPTN: `penalty = "CCRIS record will be affected"`

`penalty` is a human-readable consequence. The backend uses the debt's stored
`lateCharge` for flat-fee providers, and policy rates for percentage-based
providers such as GrabPayLater.
