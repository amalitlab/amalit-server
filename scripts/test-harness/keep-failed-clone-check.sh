#!/usr/bin/env bash
# #8502: scripted failing-file fixture for AMALIT_TEST_KEEP_FAILED_CLONE (QA's check; also a handy hand check).
# Runs deliberately failing probe files against the local test database:
#   flag set   -> vitest fails, the clone the teardown NAMES is still there with its keep note, and the items were printed;
#   flag unset -> vitest fails, nothing is kept and nothing is printed;
#   a passing file with the flag set keeps nothing; a file whose beforeAll throws is kept.
# It DROPs only a clone whose name the teardown printed ("keeping clone <name>") AND that carries the keep note, never
# one chosen from a list of the database's clones, so a concurrent run's clone is never touched. The "nothing kept"
# checks compare the database's clone list before and after, so run it on a quiet database host: a concurrent run's new
# clone can make them report a false FAIL (never a drop).
# Needs the same local Postgres as `pnpm test`: TEST_DATABASE_URL, else the suite's own default URL.
set -u
cd "$(dirname "$0")/../.."
PROBE=src/shared/test/keepFailedCloneProbe8502.tmp.test.ts   # named to match the include glob, removed on exit
OUT=$(mktemp -d)
trap 'rm -f "$PROBE"; rm -rf "$OUT"' EXIT
# The same default the suite uses (src/shared/test/defaultTestDbUrl.ts: the socket form where the socket exists).
URL=${TEST_DATABASE_URL:-$(pnpm -s tsx -e 'import { defaultTestDbUrl } from "./src/shared/test/defaultTestDbUrl.ts"; console.log(defaultTestDbUrl());')}
ADMIN=$(node -e 'const u=new URL(process.argv[1]);u.pathname="/postgres";u.search=u.searchParams.get("host")?"?host="+u.searchParams.get("host"):"";console.log(u.toString())' "$URL")
clones() { psql "$ADMIN" -X -w -A -t -c "SELECT datname||'|'||coalesce(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname ~ '_r[lnu][0-9a-f]{20}_p[0-9]+_[0-9]+\$' AND datname LIKE 'hadron_test%'" | sort; }
suite() { # <logfile> <flag value or "-" for unset>
  if [ "$2" = "-" ]; then env -u AMALIT_TEST_KEEP_FAILED_CLONE -u HADRON_TEST_KEEP_FAILED_CLONE pnpm -s vitest run "$PROBE" >"$1" 2>&1
  else env -u HADRON_TEST_KEEP_FAILED_CLONE AMALIT_TEST_KEEP_FAILED_CLONE="$2" pnpm -s vitest run "$PROBE" >"$1" 2>&1; fi
}
# Drop the clone a log named, if and only if it is a worker clone of this database that carries the keep note.
drop_named() {
  local name; name=$(grep -oE 'keeping clone [A-Za-z0-9_]+' "$1" | head -1 | awk '{print $3}')
  [ -n "$name" ] || { echo "FAIL: no 'keeping clone <name>' in $1"; fail=1; return; }
  clones | grep -qF "$name|amalit-keep-failed-clone until=" || { echo "FAIL: $name is missing or has no keep note"; fail=1; return; }
  psql "$ADMIN" -X -w -q -c "DROP DATABASE \"$name\" WITH (FORCE)" && echo "dropped $name"
}
fail=0

cat > "$PROBE" <<'T'
import { it, expect } from 'vitest';
it('probe: fails on purpose (#8502)', () => { expect(1).toBe(2); });
T
before=$(clones)
suite "$OUT/set.log" 1; [ $? -ne 0 ] || { echo "FAIL: the probe passed with the flag set"; fail=1; }
for pat in 'at the failure' 'vector_dims' 'pg_relation_size' 'files that ran on pool' 'DROP DATABASE'; do
  grep -q "$pat" "$OUT/set.log" || { echo "FAIL: output lacks: $pat"; fail=1; }
done
drop_named "$OUT/set.log"

mid=$(clones)
suite "$OUT/unset.log" -; [ $? -ne 0 ] || { echo "FAIL: the probe passed with the flag unset"; fail=1; }
extra=$(comm -13 <(echo "$mid") <(clones))
[ -z "$extra" ] || { echo "FAIL: the unflagged run left a clone: $extra"; fail=1; }
grep -q 'keep-failed-clone' "$OUT/unset.log" && { echo "FAIL: the unflagged run printed keep output"; fail=1; }

cat > "$PROBE" <<'T'
import { it, expect } from 'vitest';
it('probe: passes (#8502)', () => { expect(1).toBe(1); });
T
mid=$(clones)
suite "$OUT/pass.log" 1 || { echo "FAIL: a passing file failed with the flag set"; fail=1; }
[ -z "$(comm -13 <(echo "$mid") <(clones))" ] || { echo "FAIL: a passing run with the flag set left a clone"; fail=1; }

cat > "$PROBE" <<'T'
import { it, beforeAll } from 'vitest';
beforeAll(() => { throw new Error('hook failure on purpose (#8502)'); });
it('never runs', () => {});
T
suite "$OUT/hook.log" 1
drop_named "$OUT/hook.log"

grep -h 'keep-failed-clone' "$OUT/set.log"
[ "$fail" -eq 0 ] && echo "OK: flag set keeps the first failing clone and prints its state; flag unset drops it."
exit "$fail"
