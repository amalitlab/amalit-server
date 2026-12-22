# CHECK constraints: the lock and the scan (#6629)

A migration that adds or tightens a CHECK constraint on an existing table takes a table lock and, in its usual form,
scans every existing row. This note records what that costs, what the alternative is, and how the merged #5870 migration
used the first form. It is static guidance: nobody measured a table size, a duration, blocking or production behavior
for this note, and it grants no production read or operation (those need their own authorization, see `AGENTS.md`).

Sources, PostgreSQL 17:

- [ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html): `ADD table_constraint`, `NOT VALID`,
  `VALIDATE CONSTRAINT`.
- [Explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html): the table-level lock modes and which
  conflict.

Check the version you deploy on: the claims below are the documented behavior of 17.

## What each form does

| Statement | Table lock | Scans existing rows | Notes |
|---|---|---|---|
| `ALTER TABLE t ADD CONSTRAINT c CHECK (...)` (validated) | `ACCESS EXCLUSIVE` | yes, during the statement | Held until the end of the transaction. `ACCESS EXCLUSIVE` conflicts with every other lock mode, including the `ACCESS SHARE` a plain `SELECT` takes, so ordinary reads and writes of the table wait for it. A row that fails the check makes the statement fail with `23514`. |
| `ALTER TABLE t ADD CONSTRAINT c CHECK (...) NOT VALID` | a strong lock of its own (the ALTER TABLE reference gives `ACCESS EXCLUSIVE` for this form of `ADD table_constraint`) | no | Short, because there is no scan. Rows inserted or updated from now on are checked; rows already there are not, and the constraint is recorded as not validated. |
| `ALTER TABLE t VALIDATE CONSTRAINT c` | `SHARE UPDATE EXCLUSIVE` | yes, during the statement | Ordinary reads and writes continue while it scans. It fails with `23514` if an existing row violates the check. |

`NOT VALID` then `VALIDATE CONSTRAINT` therefore moves the long scan out from under the strong lock. It does not make the
deploy lock-free:

- The `ADD ... NOT VALID` still takes its strong lock, and still has to wait for any transaction that holds a
  conflicting lock on the table.
- The split only shortens the lock when the two statements are committed separately. In one transaction the strong lock
  from the first statement is held until the end of the transaction, through the validation scan, and nothing is gained.
- Until `VALIDATE CONSTRAINT` succeeds, the constraint does not vouch for the old rows. Code that assumes the
  invariant holds for every row must not assume it yet.
- Validation can still fail on old rows. The data check below is the same work in either form.

## The #5870 migration, as a historical example

`prisma/migrations/20261215000000_relaunch_stuck_reason_required/migration.sql` (from #5870 / #6450) tightens
`chk_relaunch_stuck_episodes_shape` on `relaunch_stuck_episodes`: a `RELAUNCH_REFUSED` or `RELAUNCH_FAILED` episode must
carry a `repair_reason`. It uses the validated form, on purpose:

1. A `DO` block runs `LOCK TABLE relaunch_stuck_episodes IN ACCESS EXCLUSIVE MODE`, counts rows the tightened check would
   refuse, and raises SQLSTATE `HDPRF` if there are any (`AGENTS.md`, "Things to know before editing"), so boot marks the
   migration rolled back and serves instead of crash-looping on a raw `23514`.
2. It then drops the old constraint and adds the new one, validated.

Taking the lock before the count is what makes the count exact: no such row can be written between the count and the
constraint. That is a reason to prefer the validated form when the table is small or the data check must be airtight. It
also means the table is unavailable to ordinary reads and writes for as long as the lock is held, and the lock is held for
the count, the drop and the scan, to the end of the transaction. Whether the runner executes the file as one transaction
is a property of the runner and of the file, and was not checked for this note.

What was not measured, and so is not claimed: the size of `relaunch_stuck_episodes` in any environment, how long the lock
was held, whether anything was blocked, or what happened in production. The table is a ledger of episodes a host reports
when it cannot bring a worker back, a small table by its purpose (the migration's own comments describe one open episode per worker); that is a reason to
expect a short lock, not a measurement of one.

The applied migration is not edited. Its notes explain the data refusal; this note is where the lock and scan are
explained.

## Choosing a form for the next migration

- **Small or write-rare table, and an exact data check wanted:** the validated form, behind a `LOCK TABLE` and a count
  that raises `HDPRF`, as in #5870. State in the migration's comment that it takes `ACCESS EXCLUSIVE`.
- **Large or busy table:** add `NOT VALID`, commit, then `VALIDATE CONSTRAINT` as a separate step (a second migration or a
  separate deploy step), and handle failing old rows before the validation. Say in the migration notes which step takes
  which lock. Do not describe the pair as lock-free.
- **Either way:** do not edit an applied migration to change its form; write a new one. A production table size or
  duration is read or measured only under a register grant, never for this note.

Related, not binding: the draft convention `hrn:node:hadronmemory.com:dev:conventions:expand-contract-migrations`.

Refs #5870, #6450.
