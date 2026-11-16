# Database files

- `schema.sql` — clean schema for a fresh database.
- `migrations/001_remove_unused_columns.sql` — applied to the existing local
  database on 2026-11-17.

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

- `debts` contains shared debt fields.
- `debt_ptptn` contains PTPTN-only fields.
- `debt_bnpl` contains BNPL-only fields plus the backend policy snapshot
  `lateCharge` (numeric) and `penalty` (text).
- `debt_ptptn` contains PTPTN-only fields plus a `penalty` text value.
- `debt_details` is a read-only view used by the API to expose `debtType`,
  `bnplProvider`, `lateCharge` and `penalty` without storing the type/provider
  in `debts`.

The API always writes `lateCharge` and `penalty` from `DEBT_POLICIES`
(not from client input). Examples:

- SPayLater: `lateCharge = 10.00`, `penalty = "Account will be frozen"`
- PTPTN: `penalty = "CCRIS record will be affected"`

`penalty` is a human-readable consequence. The backend uses the debt's stored
`lateCharge` for flat-fee providers, and policy rates for percentage-based
providers such as GrabPayLater.
