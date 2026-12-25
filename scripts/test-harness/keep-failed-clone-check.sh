#!/usr/bin/env bash
# #8502: scripted failing-file fixture for AMALIT_TEST_KEEP_FAILED_CLONE (QA's check; also a handy hand check).
# Runs one deliberately failing test file twice against the local test database:
#   flag set   -> exit 1 from vitest, the failing file's worker clone is still there, with a keep note, and the three
#                 items were printed;
#   flag unset -> exit 1 from vitest, no clone of that run is left.
# It also runs a passing file with the flag set (no clone left) and a file whose beforeAll throws (kept). Then it drops
# the kept clones and removes the probe file. Needs the same local Postgres as `pnpm test`.
set -u
cd "$(dirname "$0")/../.."
PROBE=src/shared/test/keepFailedCloneProbe8502.tmp.test.ts
OUT=$(mktemp -d)
trap 'rm -f "$PROBE"; rm -rf "$OUT"' EXIT
cat > "$PROBE" <<'T'
import { it, expect } from 'vitest';
it('probe: fails on purpose (#8502)', () => { expect(1).toBe(2); });
T
URL=${TEST_DATABASE_URL:-${DATABASE_URL:-postgresql://holger@localhost:5432/hadron_test}}
ADMIN=$(node -e 'const u=new URL(process.argv[1]);u.pathname="/postgres";u.search=u.searchParams.get("host")?"?host="+u.searchParams.get("host"):"";console.log(u.toString())' "$URL")
clones() { psql "$ADMIN" -X -A -t -c "SELECT datname||'|'||coalesce(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname ~ '_r[lnu][0-9a-f]{20}_p[0-9]+_[0-9]+\$' AND datname LIKE 'hadron_test%'"; }
before=$(clones | sort)
fail=0
AMALIT_TEST_KEEP_FAILED_CLONE=1 pnpm -s vitest run "$PROBE" >"$OUT/set.log" 2>&1; rc=$?
[ "$rc" -ne 0 ] || { echo "FAIL: the probe passed with the flag set"; fail=1; }
after=$(clones | sort)
new=$(comm -13 <(echo "$before") <(echo "$after"))
echo "$new" | grep -q 'amalit-keep-failed-clone until=' || { echo "FAIL: no kept clone with a keep note after the flagged run"; fail=1; }
for pat in 'vector_dims' 'pg_relation_size' 'files that ran on pool' 'DROP DATABASE'; do
  grep -q "$pat" "$OUT/set.log" || { echo "FAIL: output lacks: $pat"; fail=1; }
done
kept=$(echo "$new" | head -1 | cut -d'|' -f1)
AMALIT_TEST_KEEP_FAILED_CLONE= pnpm -s vitest run "$PROBE" >"$OUT/unset.log" 2>&1; rc=$?
[ "$rc" -ne 0 ] || { echo "FAIL: the probe passed with the flag unset"; fail=1; }
after2=$(clones | sort)
extra=$(comm -13 <(echo "$after") <(echo "$after2"))
[ -z "$extra" ] || { echo "FAIL: the unflagged run left a clone: $extra"; fail=1; }
grep -q 'keep-failed-clone' "$OUT/unset.log" && { echo "FAIL: the unflagged run printed keep output"; fail=1; }
# A passing file and a file whose beforeAll throws, flag set: the first leaves no clone and passes; the second is kept.
cat > "$PROBE" <<'T'
import { it, expect } from 'vitest';
it('probe: passes (#8502)', () => { expect(1).toBe(1); });
T
AMALIT_TEST_KEEP_FAILED_CLONE=1 pnpm -s vitest run "$PROBE" >"$OUT/pass.log" 2>&1 || { echo "FAIL: a passing file failed with the flag set"; fail=1; }
after3=$(clones | sort)
[ -z "$(comm -13 <(echo "$after2") <(echo "$after3"))" ] || { echo "FAIL: a passing run with the flag set left a clone"; fail=1; }
cat > "$PROBE" <<'T'
import { it, beforeAll } from 'vitest';
beforeAll(() => { throw new Error('hook failure on purpose (#8502)'); });
it('never runs', () => {});
T
AMALIT_TEST_KEEP_FAILED_CLONE=1 pnpm -s vitest run "$PROBE" >"$OUT/hook.log" 2>&1
grep -q 'keeping clone' "$OUT/hook.log" || { echo "FAIL: a file whose beforeAll threw was not kept"; fail=1; }
after4=$(clones | sort)
kept2=$(comm -13 <(echo "$after3") <(echo "$after4") | head -1 | cut -d'|' -f1)
[ -n "$kept2" ] && psql "$ADMIN" -X -q -c "DROP DATABASE \"$kept2\" WITH (FORCE)" && echo "dropped $kept2"
[ -n "$kept" ] && psql "$ADMIN" -X -q -c "DROP DATABASE \"$kept\" WITH (FORCE)" && echo "dropped $kept"
grep -h 'keep-failed-clone' "$OUT/set.log"
[ "$fail" -eq 0 ] && echo "OK: flag set keeps the first failing clone and prints its state; flag unset drops it."
exit "$fail"
