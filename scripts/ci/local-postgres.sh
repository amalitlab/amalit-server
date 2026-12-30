#!/usr/bin/env bash
# hadron-internal#264: on a PRIVATE copy of this repository the jobs run on the `team2-private` self-hosted runner
# (`runs-on` chooses by `github.event.repository.private`), whose container has no Docker, so a job's
# `services: postgres` gets an empty image and does not start. This step stands in for it there; on this public
# repository it is skipped and the service runs as before.
#
# The runner's base image starts Postgres 17 (cluster 17/main, pgvector installed) at container boot, one container
# per job, and the job user has no sudo, so this script never starts Postgres: it waits for it, checks it, and gives
# the job the database its service would have created. Same contract as the service: localhost:5432, user `postgres`,
# password `postgres`, `CREATE EXTENSION vector` available, and
#   - for a name other than `postgres`: an EMPTY database of that name (what POSTGRES_DB created);
#   - for `postgres`: the default database, which a service with no POSTGRES_DB also gave.
#
# Usage: scripts/ci/local-postgres.sh <the service's POSTGRES_DB, or postgres>
set -euo pipefail

db="${1:?usage: local-postgres.sh <database name>}"
# It drops and recreates a database: only in CI (Actions sets CI=true), never on a developer's machine.
[ "${CI:-}" = true ] || { echo '::error::local-postgres.sh runs only in CI (CI=true): it drops and recreates the database'; exit 1; }
# The name reaches dropdb/createdb as one argument (they quote it); refuse anything that is not a plain identifier
# anyway, so a typo fails here and not as a half-made database.
[[ "$db" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "::error::unexpected database name: $db"; exit 1; }

export PGHOST=localhost PGPORT="${PGPORT:-5432}" PGUSER=postgres PGPASSWORD=postgres
ready() { pg_isready -h "$PGHOST" -p "$PGPORT" -q; }
for _ in $(seq 1 "${LOCAL_POSTGRES_WAIT_S:-60}"); do ready && break; sleep 1; done
ready || { echo "::error::Postgres on localhost:$PGPORT is not ready (the runner image starts it at boot)"; exit 1; }

q() { psql -d postgres -v ON_ERROR_STOP=1 -X -tAc "$1"; }
q 'SELECT 1' >/dev/null || { echo '::error::cannot sign in to the runner Postgres as postgres/postgres'; exit 1; }
[ "$(q "SELECT count(*) FROM pg_available_extensions WHERE name = 'vector'")" = 1 ] \
  || { echo '::error::the pgvector extension is not installed in the runner Postgres'; exit 1; }
# Production and the PG17 lanes run 17. The test.yml PG16 floor lane runs no tests on a private copy (its own step says so).
major=$(q 'SHOW server_version_num' | cut -c1-2)
[ "$major" = 17 ] || { echo "::error::expected Postgres 17 on the runner, found $major"; exit 1; }

if [ "$db" != postgres ]; then
  dropdb --if-exists --force "$db"
  createdb "$db"
fi
echo "runner Postgres $major ready on localhost:$PGPORT, database $db"
