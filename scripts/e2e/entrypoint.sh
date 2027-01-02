#!/bin/sh
set -eu
# Refuse an initialized DB before any schema push or per-launch key changes.
initialized=$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public')")
if [ "$initialized" != f ]; then
  echo 'E2E startup refused: database is already initialized; reset with scoped stack.sh down, then up.' >&2
  exit 1
fi
# Per-launch secrets keep even synthetic JWT sessions isolated between stacks.
JWT_SECRET=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
AMALIT_ENCRYPTION_KEY=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
# #4747: the App-secret root key, dedicated to this launch (never AMALIT_ENCRYPTION_KEY's value or derived from it, never a
# dev, test or production value: R18). Assigned, not defaulted, so a root key in the launching shell is replaced. Safe per launch
# because the empty-database check above means this stack never holds a secret minted under another root (secret_root_check).
SECRET_ROOT_KEY=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
# #1793: only after the empty-DB check above; every process in this fresh stack shares this key.
# A private QA override supports multi-process/overlap probes; never use production key material here.
if [ -z "${RATE_LIMIT_KEYRING:-}" ]; then
  RATE_LIMIT_KEYRING=$(node -e "process.stdout.write(JSON.stringify({current:'e2e',keys:{e2e:require('crypto').randomBytes(32).toString('hex')}}))")
fi
export JWT_SECRET AMALIT_ENCRYPTION_KEY SECRET_ROOT_KEY RATE_LIMIT_KEYRING
# #10168 (registry mode only): a value the stack's init made into a file (a throwaway keyring, a throwaway Apple key) is read into the environment here,
# from the names below only; `E2E_ENV_FROM_FILES=NAME=/path,NAME=/path`. Unset in a default stack, which then changes nothing.
if [ -n "${E2E_ENV_FROM_FILES:-}" ]; then
  for pair in $(echo "$E2E_ENV_FROM_FILES" | tr ',' ' '); do
    name=${pair%%=*}; file=${pair#*=}
    case "$name" in REGISTRY_SERVER_KEYRING|APPLE_PRIVATE_KEY) ;; *) echo "E2E_ENV_FROM_FILES: $name is not allowed" >&2; exit 1 ;; esac
    [ -r "$file" ] || { echo "E2E_ENV_FROM_FILES: $file is not readable" >&2; exit 1; }
    export "$name=$(cat "$file")"
  done
fi
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/pre-push.sql
pnpm prisma db push --skip-generate
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/post-push.sql
# #4577: register the platform actions through the one upsert the normal boot runs (scripts/docker-start.sh), so signed-action
# fixtures (secret.reveal etc.) need no manual step. Idempotent; DATABASE_URL is this stack's own single-role database.
pnpm tsx scripts/db/upsert-actions.ts
# #10168 (registry mode only): the seed signs fixture users in, which claims their roots at the registry, so the forwarder to it must answer while the seed
# runs; supervise.mjs starts the long-lived one, so this one ends first. A default stack (no E2E_REGISTRY_FORWARD) runs exactly the two lines below.
if [ -n "${E2E_REGISTRY_FORWARD:-}" ]; then
  node scripts/e2e/registry-forward.mjs & seed_forwarder=$!
  trap 'kill $seed_forwarder 2>/dev/null || true' EXIT
  sleep 1
fi
# Server B of a registry-mode stack has no fixtures: a registry gives each handle root to one server, so B would seed `google-user-xxxx` and fail the seed's
# own handle check, and the run makes B's users from a link anyway. E2E_SKIP_SEED=1 is set only by compose.registry.yaml, for B.
if [ "${E2E_SKIP_SEED:-}" != 1 ]; then pnpm tsx scripts/e2e/seed.ts; fi
if [ -n "${seed_forwarder:-}" ]; then kill "$seed_forwarder" 2>/dev/null || true; wait "$seed_forwarder" 2>/dev/null || true; trap - EXIT; fi
exec node scripts/e2e/supervise.mjs
