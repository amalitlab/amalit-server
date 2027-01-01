#!/bin/sh
# Phase 1 of #2413: migration/owner credential is never used by the server.
set -eu

if [ -z "${DATABASE_URL:-}" ]; then
  echo 'db.runtime_role.database_url_missing' >&2
  exit 1
fi
if [ -z "${MIGRATE_DATABASE_URL:-}" ]; then
  echo 'db.runtime_role.owner_serving: MIGRATE_DATABASE_URL unset; legacy single-role boot' >&2
fi
migration_url=${MIGRATE_DATABASE_URL:-$DATABASE_URL}
# #7157: a production deploy without its own addresses (#7110) must not apply its schema changes and only then refuse to
# start, so the server's own check runs first (it asks for nothing outside production). Its message names the missing variables and never a value.
if [ "${NODE_ENV:-}" = production ]; then
  if ! address_check=$(node --import tsx -e "import('./src/shared/lib/ownAddresses.ts').then((m) => m.assertProductionAddresses())" 2>&1); then
    echo 'db.boot.addresses_missing: no migration ran' >&2
    # Anything but the address refusal (a broken toolchain) is shown whole: it carries no value of ours.
    printf '%s\n' "$address_check" | grep 'not set:' >&2 || printf '%s\n' "$address_check" >&2
    exit 1
  fi
fi
# Do not pass the owner credential to the serving process as a second env var.
unset MIGRATE_DATABASE_URL

# Keep raw command output private and short-lived: pg/Prisma may echo URLs.
# Report only a numeric exit status and an allowlisted Prisma error-code shape.
# These diagnostics retain failure identity without attempting to scrub arbitrary
# database messages (which can contain decoded passwords or multiline secrets).
startup_umask=$(umask)
umask 077
startup_log=$(mktemp "${TMPDIR:-/tmp}/hadron-start.XXXXXX")
umask "$startup_umask"
trap 'rm -f "$startup_log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 131' QUIT
run_setup() {
  setup_phase=$1
  setup_url=$2
  shift 2
  if DATABASE_URL="$setup_url" "$@" >"$startup_log" 2>&1; then
    return 0
  else
    setup_exit=$?
    setup_prisma=$(sed -n 's/^Error: \(P[0-9][0-9][0-9][0-9]\).*$/\1/p' "$startup_log" | head -n 1)
    echo "$setup_phase exit=$setup_exit prisma=${setup_prisma:-unknown}" >&2
    return 1
  fi
}
run_setup db.runtime_role.generate_failed "$DATABASE_URL" pnpm prisma generate || exit 1
# #3770: a migration whose preflight REFUSES on data (SQLSTATE HDPRF, see
# scripts/db/resolve-refused-migrations.ts) must not become an outage: a failed
# migration is re-tried into P3009 on every restart. Mark each refused migration
# rolled back, say so once, and serve the schema that exists; the next boot tries
# it again. Any other failure, or one we cannot classify, still stops boot.
# Never inherit a refusal list from outside: only this boot's own refusals reach the server.
unset AMALIT_MIGRATIONS_REFUSED HADRON_MIGRATIONS_REFUSED
refused_file=$(mktemp "${TMPDIR:-/tmp}/hadron-refused.XXXXXX")
failed_file=$(mktemp "${TMPDIR:-/tmp}/hadron-failed.XXXXXX")
trap 'rm -f "$startup_log" "$refused_file" "$failed_file"' EXIT
migrate_attempts=0
while ! run_setup db.runtime_role.migrate_failed "$migration_url" pnpm prisma migrate deploy; do
  migrate_attempts=$((migrate_attempts + 1))
  [ "$migrate_attempts" -le 3 ] || exit 1
  case $setup_prisma in P3009|P3018) ;; *) exit 1 ;; esac
  failed_code=$setup_prisma
  # The helper writes its answer to a private file: pnpm prints banner lines on stdout that a capture cannot tell apart.
  : >"$refused_file"
  : >"$failed_file"
  if ! DATABASE_URL="$migration_url" REFUSED_MIGRATIONS_FILE="$refused_file" FAILED_MIGRATIONS_FILE="$failed_file" pnpm tsx scripts/db/resolve-refused-migrations.ts >/dev/null 2>&1; then
    # #3794: not a refusal, so boot still stops, but say WHICH migration failed (name and Prisma code only,
    # never SQL text, the ledger's logs or a URL). Names are re-checked here before they are printed.
    for failed_name in $(cat "$failed_file"); do
      case $failed_name in
        *[!A-Za-z0-9_]*) ;;
        [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_?*) echo "db.migration.failed migration=$failed_name prisma=$failed_code" >&2 ;;
      esac
    done
    exit 1
  fi
  refused=$(cat "$refused_file")
  [ -n "$refused" ] || exit 1
  # Only well-formed migration names are acted on or printed (command output may carry URLs).
  for refused_name in $refused; do
    case $refused_name in
      *[!A-Za-z0-9_]*) exit 1 ;;
      [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_?*) ;;
      *) exit 1 ;;
    esac
  done
  for refused_name in $refused; do
    run_setup db.migration.resolve_failed "$migration_url" pnpm prisma migrate resolve --rolled-back "$refused_name" || exit 1
    # P3018: the refusal just happened in THIS deploy, so say so (once per migration per boot).
    # P3009 is a failure an earlier boot left: clear it silently and try the migration again below.
    if [ "$failed_code" = P3018 ]; then
      AMALIT_MIGRATIONS_REFUSED="${AMALIT_MIGRATIONS_REFUSED:+$AMALIT_MIGRATIONS_REFUSED }$refused_name"
      export AMALIT_MIGRATIONS_REFUSED
      echo "db.migration.refused_preflight migration=$refused_name action=rolled_back_and_serving_existing_schema: later migrations were not applied; fix the data it reported, the next boot retries" >&2
    fi
  done
  # P3018: running it again would only refuse again. P3009: the data may have been repaired since, so try once more.
  [ "$failed_code" = P3009 ] || break
done
# Default ACLs can grant this table when Prisma first creates it. Revoke only
# after migrate, before verification, using the owner connection (no psql).
run_setup db.runtime_role.revoke_failed "$migration_url" pnpm tsx scripts/db/revoke-runtime-migrations.ts || exit 1
# #3668: the platform's actions are written ONLY here, as the owner, never by the running server. Idempotent; never deletes.
# #9262 (cor:acl:140:02): an action's meaning never changes under its name, so a definition that differs from its stored row is
# refused: the step writes nothing (the helper exits 3) and boot stops (exit 1), and the action and field are named here, once
# each. Recovery: nothing was written to `actions`, so the image before this one boots against the same table: roll back to it.
# That rollback holds only while the previous image tolerates the schema this boot already migrated (`migrate deploy` ran above and
# is not undone), so a migration that the previous image cannot read is not a migration to ship in the same release as a meaning
# change. If the CODE changed a meaning, ship it as a new action name. If the STORED ROW was changed outside a deploy (the code is the source), a
# recorded decision restores it, as a production write with its own register grant; scripts/db/check-action-drift.ts names the
# rows and fields read-only first (it exits 0 when rows are only missing: a missing name is no drift, the deploy inserts it, and the
# `db.actions_drift.missing` lines still name it; it exits 3 only for a changed meaning).
actions_refused_file=$(mktemp "${TMPDIR:-/tmp}/hadron-actions-refused.XXXXXX")
trap 'rm -f "$startup_log" "$refused_file" "$failed_file" "$actions_refused_file"' EXIT
ACTIONS_REFUSED_FILE=$actions_refused_file
export ACTIONS_REFUSED_FILE
if ! run_setup db.actions_upsert_failed "$migration_url" pnpm tsx scripts/db/upsert-actions.ts; then
  # Only well-formed action and field names are printed (the helper's own output, which a URL could reach, is never shown).
  # amalit-server#9392: when it names none (the upsert failed for another reason, or the refused file could not be written), say
  # what to do with a fixed line instead of stopping with nothing.
  actions_refused_printed=0
  while read -r refused_action refused_field refused_rest; do
    [ -z "$refused_rest" ] || continue
    case $refused_action in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    case $refused_field in source|parameters|tool|enforcement|issuerRule|summaryTemplate|maxUses|lifetimeSeconds) ;; *) continue ;; esac
    echo "db.actions_upsert.refused action=$refused_action field=$refused_field: an action's meaning never changes under its name; a change of meaning is a new action with a new name. nothing was written: boot the previous image; a code change ships under a new name, a stored row changed outside a deploy is restored by a recorded decision (register grant)" >&2
    actions_refused_printed=1
  done <"$actions_refused_file"
  if [ "$actions_refused_printed" = 0 ]; then
    echo 'db.actions_upsert.no_refusal_named: the actions step failed and named no action; nothing was written. Run scripts/db/check-action-drift.ts read-only against the database to see whether a stored row differs from the code; otherwise the database was unreachable or refused the write, so check it and boot again (nothing was written to the actions table, so the previous image boots against it if it tolerates the schema this boot already migrated)' >&2
  fi
  exit 1
fi
unset ACTIONS_REFUSED_FILE
# R3: verifier failure is deliberately warn-only during phase 1.
if ! run_setup db.runtime_role.verify_failed "$migration_url" pnpm tsx scripts/db/verify-runtime-role.ts; then
  echo 'db.runtime_role.verify_warning: phase-1 warning; continuing' >&2
fi
rm -f "$startup_log" "$refused_file" "$failed_file" "$actions_refused_file"
trap - EXIT INT TERM HUP QUIT
unset migration_url setup_url startup_log startup_umask refused_file failed_file actions_refused_file
# Epic #7095: run the server, and none of the steps above, on jemalloc: musl's allocator doubles the CPU of Prisma's engine
# threads. SERVER_ALLOCATOR=system (a restart, no rebuild) goes back to musl's. A missing library never stops boot.
server_allocator=jemalloc
case ${SERVER_ALLOCATOR:-} in
  ''|jemalloc) ;;
  system) server_allocator=system ;;
  *) echo 'server.allocator.unknown_value: SERVER_ALLOCATOR takes jemalloc or system; using jemalloc' >&2 ;;
esac
if [ "$server_allocator" = jemalloc ] && [ ! -r /usr/lib/libjemalloc.so.2 ]; then
  echo 'server.allocator.jemalloc_missing: /usr/lib/libjemalloc.so.2 is not readable; using the system allocator' >&2
  server_allocator=system
fi
echo "server.allocator=$server_allocator"
if [ "$server_allocator" = jemalloc ]; then
  LD_PRELOAD=/usr/lib/libjemalloc.so.2
  export LD_PRELOAD
fi
unset server_allocator
# #3021: exec node itself, not `pnpm tsx`. Under the pnpm and tsx CLI wrappers a SIGTERM ended the whole
# container in about 0.36 s (exit 143) and src/composition/index.ts's graceful path (stopping drain window, request drain,
# disconnect) never ran; `node --import tsx` leaves node as PID 1 to handle the signal itself.
exec node --import tsx src/composition/index.ts
