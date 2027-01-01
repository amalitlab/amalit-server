#!/usr/bin/env bash
# Restore a snapshot of the PRODUCTION Amalit DB into a SEPARATE local DB.
#
# The "safe" path for pulling prod data down for local work:
#   • restores into a throwaway DB (default: hadron_prod_snapshot) and REFUSES
#     to touch `hadron` / `hadron_test`
#   • --no-owner --no-privileges  → restores as the local `holger` role
#   • excludes `_prisma_migrations` → keeps prod's migration ledger out of the
#     local DB (local dev is `db push`-managed — see AGENTS.md "Local Postgres
#     setup")
#   • excludes `secret_app_keys` (#3996, R18) → the wrapped per-App data keys never
#     reach a developer machine; the table comes back empty from the schema sync.
#   • excludes `secret_versions` (#3997, R18) → App secret ciphertext never reaches a developer
#     machine either. A later App-secret table (secret_change_requests) joins this list in the
#     slice that creates it.
#   • excludes `secret_root_check` (#4003, R18) → prod's key-check value names a root no developer
#     holds; with it copied (and no App keys), every local App-key mint would refuse.
#
#   • makes every credential column inert (amalit-server#8364): right after the restore and BEFORE --sync,
#     scripts/dev-from-prod-inert.sql nulls, replaces or deletes the columns that hold a credential, by the list in
#     scripts/dev-from-prod-credential-columns.tsv ("made inert" or "left, because …"; a credential-like column on neither
#     list stops the run). If that step fails, the script drops the copy: no half-cleaned database stays behind.
#
# ── READ BEFORE USING ────────────────────────────────────────────────────────
#   1. WHAT THE COPY HOLDS. Every column the list names is made inert, whatever key the local server runs with, and the run
#      stops on a credential-like column the list does not name. So the copy holds no credential that opens another system, as
#      far as the list and its NAME rule reach: a credential kept under a name the rule does not match is not found (a reviewer
#      of a new column reads the rule in scripts/dev-from-prod-inert.sql). It still holds hashes of API keys and the rest of
#      production's data. Do NOT copy the prod AMALIT_ENCRYPTION_KEY here: nothing needs it, and that one key unlocks every
#      tenant's secrets.
#        - made inert: the encrypted credential columns (GitHub App private key, memory source tokens, AI and mail provider
#          API keys, MCP headers, connection tokens, secret values, signing-key material, a pending setup's key) and the
#          plain-text ones: a NULL, a fixed value that opens nothing, a new random value, or the rows deleted, whichever
#          the column's constraints allow.
#        - left: memory content and asset bytes of an is_encrypted memory (data, as restored), key-derivation parameters and
#          other values that open nothing; each with its reason in the list.
#   2. REAL DATA. The snapshot holds production rows: people's names, addresses and work. Treat the target DB as
#      production-classified and disposable; it is not a fixture set. A server started on it can still act on real
#      addresses and due jobs with the developer's own settings.
#
# Usage:
#   PROD_DATABASE_URL='postgresql://…prod…' scripts/dev-from-prod-snapshot.sh
#   PROD_DATABASE_URL='…' scripts/dev-from-prod-snapshot.sh my_snapshot_db
#   PROD_DATABASE_URL='…' scripts/dev-from-prod-snapshot.sh --yes        # skip the prompt
#   PROD_DATABASE_URL='…' scripts/dev-from-prod-snapshot.sh --sync       # then run db:dev-setup on it
#
# Get PROD_DATABASE_URL from your secrets manager (e.g. Doppler) — never
# hardcode it. Use a pg_dump client whose major version >= the prod server's.

set -euo pipefail
cd "$(dirname "$0")/.."

# ── args ─────────────────────────────────────────────────────────────────────
TARGET_DB="hadron_prod_snapshot"
SYNC=0
for arg in "$@"; do
  case "$arg" in
    --sync)    SYNC=1 ;;
    -y|--yes)  ASSUME_YES=1 ;;
    --*)       echo "unknown flag: $arg" >&2; exit 2 ;;
    *)         TARGET_DB="$arg" ;;
  esac
done

# #8236: the default local database URL is the unix socket where there is one (`holger` is admitted by `peer` on it), else TCP as before.
local_db_url() {
  if [[ -S /var/run/postgresql/.s.PGSQL.5432 ]]; then
    echo "postgresql://holger@localhost/$1?host=/var/run/postgresql"
  else
    echo "postgresql://holger@localhost:5432/$1"
  fi
}
TARGET_URL="$(local_db_url "$TARGET_DB")"
ADMIN_URL="$(local_db_url postgres)"

# ── guards ───────────────────────────────────────────────────────────────────
if [[ -z "${PROD_DATABASE_URL:-}" ]]; then
  echo "error: PROD_DATABASE_URL is not set. Export it (e.g. from Doppler) and re-run:" >&2
  echo "       PROD_DATABASE_URL='postgresql://…' scripts/dev-from-prod-snapshot.sh" >&2
  exit 1
fi
case "$TARGET_DB" in
  hadron|hadron_test)
    echo "error: refusing to overwrite '$TARGET_DB' (the canonical dev/test DB)." >&2
    echo "       Pick a throwaway name, e.g. hadron_prod_snapshot." >&2
    exit 1 ;;
esac
for bin in pg_dump pg_restore psql; do
  command -v "$bin" >/dev/null || { echo "error: '$bin' not found on PATH." >&2; exit 1; }
done

# ── loud warning banner ──────────────────────────────────────────────────────
cat >&2 <<'BANNER'
────────────────────────────────────────────────────────────────────────────
  PRODUCTION → LOCAL snapshot
  • Pulls REAL production data onto this machine. The target DB is
    production-classified and disposable — not a fixture set.
  • The credential columns the list names are made inert after the restore (a
    failure drops the copy), and a credential-like column it does not name stops
    the run: no credential that opens another system, as far as that name rule
    reaches. The copy still holds hashes of API keys and real people's data. Do
    NOT copy the prod AMALIT_ENCRYPTION_KEY here.
────────────────────────────────────────────────────────────────────────────
BANNER
echo "  Source : production (PROD_DATABASE_URL)" >&2
echo "  Target : $TARGET_URL  (will be DROPPED and recreated)" >&2
echo >&2

if [[ "${ASSUME_YES:-0}" != "1" ]]; then
  read -r -p "Proceed? [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "aborted."; exit 0; }
fi

# ── dump (custom format, minus the prod migration ledger) ────────────────────
DUMP="$(mktemp "${TMPDIR:-/tmp}/hadron_prod_snapshot.XXXXXX")"
COPY_CREATED=0   # set once the target DB is (re)created
COPY_INERT=0     # set once the credential columns are inert
cleanup() {
  rm -f "$DUMP"   # the dump holds prod data — always remove it
  # A copy that is not inert is never left behind (amalit-server#8364): any exit between the restore and the end of the inert step drops it.
  if [[ "$COPY_CREATED" == "1" && "$COPY_INERT" != "1" ]]; then
    echo "→ Dropping $TARGET_DB: it was not made inert." >&2
    psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE);" >&2 \
      || echo "error: could not drop $TARGET_DB; drop it by hand: it holds production data." >&2
  fi
}
trap cleanup EXIT

echo "→ Dumping production (custom format, excluding _prisma_migrations)…"
pg_dump -Fc --no-owner --no-privileges \
  --exclude-table='_prisma_migrations' \
  --exclude-table='secret_app_keys' \
  --exclude-table='secret_versions' \
  --exclude-table='secret_change_requests' \
  --exclude-table='secret_root_check' \
  --file="$DUMP" "$PROD_DATABASE_URL"

# ── (re)create the target DB locally ─────────────────────────────────────────
echo "→ Recreating $TARGET_DB locally…"
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE);" \
  -c "CREATE DATABASE \"$TARGET_DB\";"
COPY_CREATED=1

# pgvector must exist before the HNSW index restores; create it up front so the
# dump's own (idempotent) CREATE EXTENSION is a harmless no-op.
psql "$TARGET_URL" -v ON_ERROR_STOP=1 -q -c "CREATE EXTENSION IF NOT EXISTS vector;"

# ── restore ──────────────────────────────────────────────────────────────────
echo "→ Restoring into $TARGET_DB (benign 'already exists' notices are expected)…"
set +e
pg_restore --no-owner --no-privileges --dbname="$TARGET_URL" "$DUMP"
restore_rc=$?
set -e
[[ $restore_rc -ne 0 ]] && \
  echo "  (pg_restore exited $restore_rc — usually benign extension/comment notices; verifying…)"

# Distinguish benign notices from an actual failure: a core table must exist.
if ! psql "$TARGET_URL" -tAc "SELECT to_regclass('public.memories') IS NOT NULL;" | grep -q '^t$'; then
  echo "error: restore verification failed — 'memories' table not present. See pg_restore output above." >&2
  exit 1
fi

# ── make every credential column inert (before --sync; a failure drops the copy) ──
echo "→ Making the credential columns inert…"
INERT_LIST="$PWD/scripts/dev-from-prod-credential-columns.tsv" \
  psql "$TARGET_URL" -v ON_ERROR_STOP=1 -q -1 -f "$PWD/scripts/dev-from-prod-inert.sql" || {
  echo "error: could not make the copy inert (see above); the copy is dropped." >&2
  exit 1
}
COPY_INERT=1

# ── summary ──────────────────────────────────────────────────────────────────
echo
echo "→ Restored. Row counts:"
psql "$TARGET_URL" -tA -c \
  "SELECT 'memories='||count(*) FROM memories
   UNION ALL SELECT 'users='||count(*) FROM users
   UNION ALL SELECT 'nodes='||count(*) FROM nodes;" 2>/dev/null || true

cat <<EOF

Done → $TARGET_URL

Next:
  • One-off run against it:  DATABASE_URL='$TARGET_URL' <your dev server command>
  • Prod may be BEHIND your working schema.prisma (e.g. Memory.data). To bring
    the snapshot up to the local schema:  scripts/dev-setup.sh $TARGET_DB
  • The credential columns are inert (scripts/dev-from-prod-credential-columns.tsv;
    the check is by column name). The copy still holds production's data and the
    hashes of API keys: treat it as production-classified.
EOF

if [[ "$SYNC" == "1" ]]; then
  echo
  echo "→ --sync: bringing $TARGET_DB up to the local schema (db:dev-setup)…"
  scripts/dev-setup.sh "$TARGET_DB"
fi
