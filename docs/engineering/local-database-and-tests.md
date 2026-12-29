# Local databases and the test suite (hadron-server)

Moved out of `AGENTS.md`; the short form stays there.

## Local Postgres setup

The trust boundary is the LX container. The OS user (`root`) and the Postgres
user (`holger`) are intentionally different — that arrangement is fine and
should not be changed.

Local dev, the test databases and the disposable E2E stacks run **single-role**: `holger` owns
and serves, `.env` holds only `DATABASE_URL`, and `MIGRATE_DATABASE_URL` stays unset (the
entrypoint's legacy mode; `pnpm db:dev-setup`, `db:dev-reset` and the test harness never read it).
The owner/serve split is exercised in CI, not locally, and in production after the cutover; see
the "Production database" section.

| DB | Purpose | Owner | Connection string |
|---|---|---|---|
| `hadron` | Local development — **the canonical dev DB.** `.env` `DATABASE_URL` points here; the app, `prisma/seed.ts`, and `prisma db push` all use it. | `holger` | `postgresql://holger@localhost:5432/hadron` |
| `hadron_test` | Vitest's base name. **Parallel mode (default) never reads it** (#1922): each run clones `hadron_test_s<fingerprint>`, a template globalSetup builds from EMPTY for the checkout's schema. Serial mode (`AMALIT_TEST_PARALLEL=0`) runs against `hadron_test` itself, rebuilt by `pnpm db:test-setup`. | `holger` | `postgresql://holger@localhost:5432/hadron_test` |
| `hadron_dev` | **Deprecated / unused.** Older docs + the `db:dev-reset` script pointed here while `.env` actually used `hadron`; that split caused a long-running "phantom drift" confusion. Don't rely on it. | `holger` | `postgresql://holger@localhost:5432/hadron_dev` |

**Socket or TCP (#8236).** The connection strings above are the TCP form. Where Postgres has a unix socket at
`/var/run/postgresql/.s.PGSQL.5432` (orca1, where `holger` is admitted by `peer` through a pg_ident map), the harness and the
dev scripts default to the one accepted socket form, `postgresql://holger@localhost/<db>?host=/var/run/postgresql`: Prisma,
node-postgres and `psql` all read `host=` as the socket directory. The empty-host form (`postgresql://holger@/<db>?...`) is not
accepted: `new URL` throws on it, and `dbWorkers.ts` parses every URL with it. Where the socket file does not exist (macOS, a dev
box with TCP only, CI), the default is the TCP URL, unchanged. The rule lives in one helper,
`src/shared/test/defaultTestDbUrl.ts` (`vitest.config.ts` and `dbWorkers.ts`'s `baseTestDbUrl` both ask it); the three dev scripts
(`scripts/dev-setup.sh`, `scripts/reset-db.sh`, `scripts/dev-from-prod-snapshot.sh`) carry the same rule in shell. `TEST_DATABASE_URL`,
when set, wins, and it is the escape hatch: a socket that exists does not prove `holger` may log in over it (a `peer` rule with no
map for your OS user refuses), so a host in that state sets `TEST_DATABASE_URL` to its TCP URL; the helper looks only for the default
port's socket file `.s.PGSQL.5432` and tests that it is a socket, as the scripts' `-S` does. `isLocalDbHost` also inspects a `host=`
parameter: a socket directory or a local name counts as local, another machine's name does not. A checkout's `.env` `DATABASE_URL` is its own: it is not rewritten by this default. The merge train is not the
harness: `scripts/merge-train-test.mjs` keeps its TCP default and refuses a `host=` parameter, so the batch stays on TCP as
`hadron_train` (pinned in `scripts/merge-train5976-boundary.test.ts`).

Both `hadron` and `hadron_test` are managed via `prisma db push` (no migration
history on these DBs — `prisma migrate dev/deploy` does not work cleanly because
older migrations reference the dropped `stations` table).

**`.env` (gitignored) is the single source of truth for which DB local dev uses**
— currently `hadron`. It holds the dev `DATABASE_URL` plus per-host secrets
(JWT_SECRET, AMALIT_ENCRYPTION_KEY); anything Prisma-related picks it up
automatically. For tests, `vitest.config.ts` pins `DATABASE_URL` to
`hadron_test` regardless of `.env`, so test runs never touch dev data. Keep the
`db:dev-*` scripts following `.env` (don't reintroduce a hardcoded DB name —
that drift is what the deprecated `hadron_dev` row above warns about).

> **Don't run a bare `prisma db push` / `pnpm db:push` against the dev DB.**
> Prisma's schema language can't model the pgvector **HNSW index**
> (`node_embeddings_embedding_hnsw`, created by raw SQL in `post-push.sql`), so
> every `db push` / `migrate diff` reports it as drift and a bare push **drops
> it** (and never rebuilds it). The push can also abort on a "possible data
> loss" prompt for the nullable `users` composite-unique even when no row data
> is at risk — which silently blocks unrelated additive changes behind it. Use
> **`pnpm db:dev-setup`** (push **then** `post-push.sql`, which rebuilds the
> HNSW index) to sync schema without wiping, or **`pnpm db:dev-reset`** for a
> clean wipe + reseed. Both follow `.env`.
>
> A bare `prisma db push` also **fails** on a database where `app_runs.duration_ms` is already the generated column
> (#855): Prisma reads the generation expression as a default and Postgres refuses to drop it. `pnpm db:dev-setup`
> handles it (`prisma/app-run-duration-pre-push.sql` drops the generated column before the push, `post-push.sql`
> re-creates it), so use that, never a bare push.
>
> **Test databases are built from empty, per schema (#1922).** Pushing one
> checkout's schema over a database another checkout built mixes two versions:
> an older push silently drops newer columns, and no push removes the newer
> branch's raw-SQL triggers and functions. So parallel runs clone
> `hadron_test_s<fingerprint>`, which globalSetup builds from `template0`. The
> fingerprint (`src/shared/test/schemaTemplate.ts`) covers `schema.prisma`, every
> `prisma/*.sql` and the Prisma version. It is built once per fingerprint
> (about 5s), reused after that, and dropped after 2 idle days. A template with an
> open connection is never dropped, and a dropped one is rebuilt on the next run
> with its fingerprint. `pnpm db:test-setup` is only for serial mode: it empties
> `public`, rebuilds, and stamps the fingerprint, and a serial run refuses a base
> stamped for another schema. Never push into a test template by hand.

**Test-database collation prerequisite (#3872).** The byte-exact golden hashes in
`src/modules/core/mcp/server.batchAllocation2774.test.ts` (the `Referenced by` order) hold only where the
connected test database's collation is `en_US.UTF-8` on the libc provider (the shared host's
databases report that spelling; the CI cluster reports the same locale as `en_US.utf8`, the only
other spelling admitted). On any other database (for example a private cluster made with
`C.UTF-8`) that test group fails ONCE with a named `LOCALE_PREREQUISITE` error carrying the
observed and required collation, and its 12 golden comparisons skip behind it; it never
rebaselines or canonicalises the hashes. The guard (`src/shared/test/goldenCollation3872.ts`) reads the
actual connected database, not `LANG`/`LC_*` or an assumed template, and admits no other
spelling or provider without evidence (admit one by adding it, with the evidence, to the helper). For a private cluster use
`initdb -E UTF8 --locale=en_US.UTF-8`; never change the locale of a shared or canonical
database. This is a test-environment constraint, not a product-wide locale rule.
`scripts/db/golden-collation-oracle-3872.mjs` judges a `vitest --reporter=json` report from a
non-matching cluster (one named failure, zero opaque mismatches) or a matching one (all green).


## Disposable E2E stacks

For isolated QA on a fresh seeded DB, see [`scripts/e2e/README.md`](../../scripts/e2e/README.md).
`./scripts/e2e/stack.sh up <worker> <api-port> <portal-port>` creates a private
stack; `down <worker>` tears down only that stack. It never uses the canonical
dev DB or `hadron_test`. Use distinct names and ports for concurrent stacks.


## Common commands

```bash
# A fresh clone or worktree has no generated Prisma client, and `.env` is not there
# to supply DATABASE_URL to the generator. Generate it once (it does not connect):
#   DATABASE_URL=postgresql://holger@localhost:5432/hadron_test pnpm exec prisma generate
# Until then `pnpm test` refuses the run with that command (#6401). It does not
# notice a STALE client: generate again after the schema changes.
#
# Run the test suite. Files run in PARALLEL, each vitest worker against its own
# clone (`hadron_test_r<scope>_p<pid>_<poolId>`, created lazily by
# src/shared/test/perWorkerDb.ts and dropped at teardown) — ~6-7x faster than the old
# serial mode. The clones come from `hadron_test_s<fingerprint>`, which
# globalSetup builds from empty for this checkout's schema (#1922), so no setup
# step is needed. Set AMALIT_TEST_PARALLEL=0 to fall back to the single-DB
# serial mode (e.g. to debug a suspected cross-file ordering issue); that mode
# needs `pnpm db:test-setup` after any schema change. A test that
# opens its OWN raw pg connection must read `process.env.DATABASE_URL` (the
# per-worker URL), NOT `TEST_DATABASE_URL`, or it splits across two DBs.
#
# #1137: AMALIT_TEST_RUN_ID remains the bare vitest-main PID. globalSetup
# overwrites AMALIT_TEST_RUN_SCOPE from Linux boot identity + PID namespace
# device/inode; workers inherit it unchanged. DBs use
# `<base>_r<scope>_p<pid>_<pool|tpl>` and graph roots use
# `<tmpdir>/hadron-test-graph-runs/r<scope>_p<pid>`. Shared loopback or Unix
# sockets do not prove PID-namespace locality. Native non-Linux uses an explicit
# platform/machine scope with the existing local-machine assumption. Unverifiable
# Linux parallel mode refuses; serial mode uses an unknown, non-collectible scope.
#
# Automatic cleanup selects only the exact own token, or a provably dead PID
# in the same verified scope. Prior-boot, foreign, unknown and legacy DBs/roots
# are preserved: crashed runs can accumulate WITHOUT BOUND in disk/inode use.
# Legacy graph roots retain the #1951 inode risk. Manual removal requires ALL
# namespaces sharing that Postgres/tmpdir to be quiescent, not local PID absence.
# The legacy-prune tool below is not proof of that quiescence and does not
# collect pid-only r<pid> clones or old graph roots. No automatic boot-mismatch
# deletion rule exists. Use a private disk-backed TMPDIR for checkouts/fixtures
# when the host's tmpfs inode cap is tight.
#
# On a shared host, cap the forks (each holds its own Postgres clone) with
# AMALIT_TEST_MAX_WORKERS=<positive int>. Unset keeps vitest's default; an
# invalid value warns and keeps it too (src/shared/test/dbWorkers.ts testMaxWorkers).
#
# To read a flake after the fact (#8502), set AMALIT_TEST_KEEP_FAILED_CLONE=1: the FIRST failing file's worker
# clone is kept for 24 hours (a database comment the orphan sweep honours). The failing worker reads the node_embeddings
# vector_dims counts and the HNSW index size at the failure; the teardown prints that, then the same two as the run ended
# (files that ran on the pool after the failing one kept writing), the files before and after it, and the
# drop command: DROP DATABASE "<name>" WITH (FORCE) from the postgres database. Unset: every clone is dropped as
# before. Hand check: scripts/test-harness/keep-failed-clone-check.sh. Train runs: merge-train.mjs test --keep-failed-clone.
#
# A WHOLE-SUITE `pnpm test` LEAVES OUT THE SLOW TESTS listed in
# src/shared/test/slowTestList.ts (74 tests of 3.6-120 s each: rate windows, statement
# timeouts, large fixtures, migration replays, inner vitest runs; rules in src/shared/test/slowTests.ts).
# They are reported as skipped, so a green whole-suite run on your machine does
# not cover them. They run:
# - when the command names files or directories AS ARGUMENTS (`pnpm test
#   src/modules/auth/lib/rateLimit` runs every test in there), so run the files your change
#   touches by name. `--dir`, `-t`, `--changed`, `vitest related` and watch mode
#   name no file this way and still leave the slow tests out;
# - with `pnpm test:all` (AMALIT_TEST_SLOW=1): everything. CI sets it on every
#   suite job and the local merge train (scripts/merge-train-test.mjs) on its
#   runs, so the merge gate is unchanged;
# - with `pnpm test:slow` (AMALIT_TEST_SLOW=only): just the listed tests.
# AMALIT_TEST_SLOW=0 leaves them out even of a run that names files; any other
# value refuses to start. Renaming or deleting a listed test fails its file
# until the list entry is fixed.
pnpm test
pnpm test:all
pnpm test:slow

# #7101: the database-operation budget of the most common requests (node get, task
# list, chat read, event read, roster, wake poll, delivery-batch read, one
# acknowledgement; as a platform admin who holds workers, a plain member and the
# host key). Left out of every run above: it runs only here and in its own
# workflow (db-ops-budget.yml, advisory). It seeds the world of
# src/composition/test/dbOpsBudget7101.fixture.ts (20 workers, then 40 for the
# per-worker rows; 300 chat messages; 200 tasks; a small and a large node; its
# header says the rest) and compares each request's dbOps (#7097) with
# scripts/dbops/dbops-baseline.tsv. A count may only fall: a rise fails (a rise
# that is right is a hand edit of the row, with its reason in the pull request),
# and so does a fall until `pnpm dbops:lower` keeps it. A count that grows with
# the workers fails unless its row states the slope (`per_worker`), which may
# only fall too. About 45 s locally.
pnpm test:dbops
pnpm dbops:lower

# Drop pre-#1091 `hadron_test_<n>` clones (from a checkout older than run-scoped
# names). The automated sweep leaves these alone on purpose — it can prove a
# run-scoped clone is dead, and can prove nothing about an unscoped one. They
# cost disk only; no run can adopt one. Lists by default, drops with --apply.
pnpm db:test-prune-legacy

# Typecheck
pnpm tsc --noEmit

# Inspect dev data
psql -U holger -h localhost -d hadron -c '\dt'
psql postgresql://holger@localhost:5432/hadron   # interactive

# Sync the dev DB to the current schema WITHOUT wiping data (push +
# post-push.sql, which rebuilds the HNSW index). Use this instead of a bare
# `pnpm db:push`, which would drop the pgvector index. Works for AI agents.
pnpm db:dev-setup

# Reset + reseed the dev DB from scratch (the human runs this; Prisma blocks
# AI agents from invoking --force-reset without explicit consent)
pnpm db:dev-reset

# Re-seed without resetting (works for AI agents)
DATABASE_URL='postgresql://holger@localhost:5432/hadron' pnpm tsx prisma/seed.ts

# Re-apply CHECK constraints + the pgvector HNSW index after a bare `db push`
# (Prisma's schema language models neither)
psql postgresql://holger@localhost:5432/hadron -v ON_ERROR_STOP=1 -f prisma/post-push.sql

# Restore a PROD snapshot into a SEPARATE local DB (refuses to touch `hadron`).
# Excludes _prisma_migrations; restores as `holger`. The copy holds no credential
# that opens another system (see below); it still holds real people's data and the
# hashes of API keys. Don't copy the prod key here. Add --sync to bring the
# snapshot up to your working schema.prisma.
PROD_DATABASE_URL='postgresql://…prod…' pnpm db:dev-from-prod

# Mint the FIRST hdr_user_* token for a portal-less server (issue #300,
# Option 3 — no browser, no IdP). A selector requires an EXISTING user and
# never creates one: exactly one of --email / --user-id / --handle. The one
# exception is --create-service-user <handle> (#5012): it CREATES a service
# user (no email, no identity provider) whose only platform role is BILLING
# (it may write credit grants and adjustments and nothing else), refuses a
# taken handle (a user's or an organization's name), and mints its key
# (label `billing-service` unless --label). Runs against DATABASE_URL; raw key
# printed once. After this, `amalit auth token create` (hadron-cli#68) covers
# the rest. Core logic: src/modules/auth/admin/mint-bootstrap-token.ts.
pnpm admin:mint-token --email you@example.com

# Fill nodes.stored_bytes / nodes.revision_bytes (a node's recorded size, #5018) on rows written before the
# triggers existed: dry run by default, bounded (--batch default 1000, --limit), resumable (--after <node id>
# from the partial report), idempotent, writes only those two columns. Hand-run, never part of a migration;
# production needs its own register grant (ops step O2a (5)).
pnpm tsx scripts/jobs/backfillNodeBytes.ts [--apply] [--batch N] [--limit N] [--after <node id>]
```

**What the restored copy holds (#8364).** Right after the restore, and before `--sync`, `scripts/dev-from-prod-snapshot.sh` runs
`scripts/dev-from-prod-inert.sql` in one transaction. The copy holds no credential that opens another system, as far as the list and
its name rule reach.

- **Made inert.** Every column on `scripts/dev-from-prod-credential-columns.tsv` with an action: `null`; `value`, a fixed text, where a
  constraint demands a value; `random`, a new unique value (the rows stay); `strip-url`, an address a person typed keeps its scheme, host, port and path and loses its
  user-info, query and fragment (a key can ride in any of them; for the path see "Still unsafe"); `strip-url-path`, the same without the path
  (`mcp_servers.url`, `webfetch_poll_bindings.url`: hook addresses, bot tokens and a hosted tool's secret segment live there); an address that is
  not a plain scheme-and-host form once its user-info is stripped (an `@` that could be user-info or query or path text, a `/`, `?` or `#`
  in the user-info, an `@` left after the user-info strip such as `/@user` in a path, leading whitespace, a host outside letters, digits, `.`, `-` and `_`) is replaced by `https://inert.invalid/`; `empty-array`; `delete-rows`.
- **Left, with the reason.** A column that holds a name, a flag, a count or data stays and says why on its line. The content and asset
  bytes of an `is_encrypted` memory are data and stay as restored, and so does free-form Json (`ai_service_configs.params`, `secrets.metadata`,
  `secret_change_requests.metadata`, `auth_handoff_codes.login_evidence`): no rule reads Json content, so a person who knows of a credential
  there clears it by hand.
- **The check.** A column whose name has `encrypt`, `_enc`, `cipher`, `secret`, `token`, `passw`, `private_key`, `key_material`,
  `wrapped_key`, `api_key`, `signing_key`, `salt`, `verifier`, `credential` or `slug` (and is not a `_hash`, `_id`, `_ids`, `_preview`,
  `_at` or a token count; the exact rule is in the SQL) must be on the list, or the run stops and the copy is dropped. A migration that
  adds such a column adds a line to the list; `scripts/dev-from-prod-inert.test.ts` fails first. It is a name rule: a credential kept under
  another name is not found, so a reviewer of a new column reads it.
- **Left-out tables.** `secret_app_keys`, `secret_versions`, `secret_change_requests` and `secret_root_check` must come back empty, or the run stops.
- **When the copy is dropped.** Any exit between the restore and the end of the inert step drops it. A hard kill (`SIGKILL`) skips the
  trap: drop `$TARGET_DB` by hand. The triggers of the listed tables fire during the step, as they do for any update.
- **Still unsafe.** A key carried in the PATH of an address stays in the
  three columns that keep it (`hadron_server.url`, `home_assistant_instances.url`, `ai_service_configs.endpoint`: an address by design; the
  key is a header there). Free-form Json stays too. The copy holds real people's data, the hashes of API keys, real addresses and due jobs: a server started on it can
  mail or call web addresses with the developer's own settings. Treat it as production-classified.
- **Manual check of the drop** (the shell path has no automated test): point `PROD_DATABASE_URL` at a scratch database with the schema, add
  a column such as `ALTER TABLE ai_service_configs ADD COLUMN extra_token text` to it, and run the script; it must stop on that column,
  exit 1 and leave no `hadron_prod_snapshot` behind.
