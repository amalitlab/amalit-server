#!/usr/bin/env bash
# Reproducible mutation check for #1381 (the #1316 GraphQL remainder).
#
# Each entry reverts ONE concealment (or weakens a shared helper), runs the
# suites that pin it, and reports KILLED (the suites red) or SURVIVED (green).
# A concealment that is judged again inside the transaction has every site
# reverted together: with one left, the other gives the same answer (#6215).
# Requires a clean worktree: it reverts each mutation with `git checkout --`, so
# an UNCOMMITTED baseline would be destroyed. A pattern that no longer matches is
# STALE and a run with no test summary is ERRORED; both fail the script, because
# either one otherwise reads as a result.
#
# Usage:  TEST_DATABASE_URL=postgresql://<user>@localhost:5432/<private_db> \
#           bash scripts/mutation-check-1381.sh
set -uo pipefail
cd "$(dirname "$0")/.."
if [ -n "$(git status --porcelain)" ]; then
  echo "REFUSING: worktree is dirty. This script reverts with 'git checkout --',"
  echo "which would discard uncommitted work. Commit or stash first."
  exit 1
fi
: "${TEST_DATABASE_URL:?set TEST_DATABASE_URL to a PRIVATE test database}"

H=src/modules/core/api/graphql/schema/resolvers.helpers.ts
N=src/modules/core/api/graphql/schema/resolvers.mutation.node.ts
M=src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts
AM=src/modules/platform/api/graphql/schema/resolvers.mutation.appMemory.ts
Q=src/modules/platform/api/graphql/schema/resolvers.query.session.ts
LA=src/modules/core/controller/operations/listMemoryAssets.ts
GM=src/tools/gh/api/graphql/schema/resolvers.mutation.gitMirror.ts
EA=src/modules/platform/api/graphql/schema/resolvers.query.effectiveAccess.ts
SPECS="src/modules/core/test/integration/graphql-existence-oracle-1381.test.ts
src/modules/core/test/integration/memory-existence-oracle-1316.test.ts
src/modules/platform/test/integration/mcp-existence-oracle-1316.test.ts
src/modules/core/api/graphql/schema/resolvers.accessControl.test.ts
src/modules/core/api/graphql/schema/resolvers.encryption041.test.ts
src/modules/platform/test/integration/resolvers.memoryType.test.ts
src/modules/platform/api/graphql/schema/resolvers.mutation.appMemory.test.ts
src/modules/analytics/api/graphql/schema/resolvers.usageEvents.access.test.ts
src/modules/core/controller/operations/listMemoryAssets.test.ts
src/modules/platform/test/integration/resolvers.effectiveAccess.test.ts
src/modules/platform/api/graphql/schema/resolvers.userOwnedAgent.test.ts
src/modules/core/test/integration/resolvers.impersonation.test.ts"

BAD=0
SURVIVORS=0

# Baseline on the unmutated tree: every spec green, and the TOTAL test count
# every mutant run must reproduce. A run reporting fewer tests (files that
# failed to load, a crashed worker, an exhausted DB) did not test the mutant,
# and must not read as a survivor — the third way this harness lied (PR #1383:
# a partial run of 13 tests was reported as SURVIVED).
# shellcheck disable=SC2086
# The EXIT STATUS counts too (@codex, PR #1383): a suite that fails to load
# can leave a `Tests … passed (N)` line with no "failed" in it, and a baseline
# measured on that would validate every mutant against a reduced count.
base_raw=$(TEST_DATABASE_URL="$TEST_DATABASE_URL" pnpm vitest run $SPECS 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
base_status=$?
base_line=$(echo "$base_raw" | grep -E '^ *Tests ')
BASELINE=$(echo "$base_line" | sed -nE 's/.*\(([0-9]+)\).*/\1/p')
if [ "$base_status" -ne 0 ] || [ -z "$BASELINE" ] || echo "$base_raw" | grep -qE '^ *(Tests|Test Files) .*failed'; then
  echo "REFUSING: the baseline is not green (vitest exit $base_status) — $base_line"
  echo "$base_raw" | tail -5 | sed 's/^/            /'
  exit 1
fi
echo "baseline: $BASELINE tests, all passing"
run() { # name file old new [occurrence] [old new occurrence]...
  # Occurrences are 1-based and counted in the UNMUTATED file. Every edit must
  # match, or the whole mutant is STALE and the file is left as it was.
  python3 - "${@:2}" <<'PY' || { echo "STALE     $1 — pattern no longer matches the implementation"; BAD=$((BAD+1)); return; }
import sys
p, args = sys.argv[1], sys.argv[2:]
if len(args) == 2: args.append('1')
assert args and len(args) % 3 == 0
s = open(p).read()
edits = []
for old, new, nth in zip(args[0::3], args[1::3], args[2::3]):
    at = -1
    for _ in range(int(nth)):
        at = s.find(old, at + 1)
        assert at >= 0
    edits.append((at, at + len(old), new))
edits.sort()
assert all(a[1] <= b[0] for a, b in zip(edits, edits[1:]))
for start, end, new in reversed(edits):
    s = s[:start] + new + s[end:]
open(p, 'w').write(s)
PY
  # shellcheck disable=SC2086
  raw=$(TEST_DATABASE_URL="$TEST_DATABASE_URL" pnpm vitest run $SPECS 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
  status=$?
  out=$(echo "$raw" | grep -E '^ *Tests ')
  git checkout -q -- "$2"
  if [ -z "$out" ]; then
    echo "ERRORED   $1 — no test summary; the run did not report on this mutant"
    echo "$raw" | tail -5 | sed 's/^/            /'
    BAD=$((BAD+1))
    return
  fi
  total=$(echo "$out" | sed -nE 's/.*\(([0-9]+)\).*/\1/p')
  if [ "$total" != "$BASELINE" ]; then
    echo "ERRORED   $1 — partial run: $total of $BASELINE tests reported ($(echo "$out" | tr -s ' '))"
    BAD=$((BAD+1))
    return
  fi
  # A nonzero exit with NO failed test is an operational failure (teardown,
  # an unhandled error), not a verdict on the mutant (@codex/@copilot, PR #1383).
  if [ "$status" -ne 0 ] && ! echo "$out" | grep -q failed; then
    echo "ERRORED   $1 — vitest exited $status without a failed test ($(echo "$out" | tr -s ' '))"
    BAD=$((BAD+1))
    return
  fi
  if echo "$out" | grep -q failed; then echo "KILLED    $1 — $(echo "$out" | tr -s ' ')"
  else echo "SURVIVED  $1 — $(echo "$out" | tr -s ' ')"; SURVIVORS=$((SURVIVORS+1)); fi
}

# A wrapper that runs the authorization with NO classification — what each
# concealUnreadableDenial call site reverts to.
PLAIN="await (async (run: () => Promise<void>) => run())("

# ── shared helpers ───────────────────────────────────────────────────────
run "1 resolveMemoryRefForWrite hides nothing" "$H" \
  "  if (await isMemoryHiddenForWrite(ctx, id, 'record')) throw new MemoryNotFoundError(ref);" ""
run "2 hidden-for-write never true" "$H" \
  "  return gate === 'node'
    ? !(await isMemoryReadableCached(ctx, memoryId))
    : !(await canOpenMemoryRecordById(ctx, memoryId));" "  return false;"
run "3 hidden-for-write hides readers too" "$H" \
  "  return gate === 'node'
    ? !(await isMemoryReadableCached(ctx, memoryId))
    : !(await canOpenMemoryRecordById(ctx, memoryId));" "  return true;"
run "4 hidden-for-write classifies every error" "$H" \
  "    return false;
  } catch (error) {
    if (!isAuthorizationDenial(error)) throw error;
  }" "    return false;
  } catch {
    // swallowed
  }"
run "5 conceal ignores the surface's own missing error" "$H" \
  "    if (await canOpenMemoryRecordById(ctx, memoryId)) throw error;
    throw missing();" "    if (await canOpenMemoryRecordById(ctx, memoryId)) throw error;
    throw new MemoryNotFoundError(ref);"

# ── reads ────────────────────────────────────────────────────────────────
run "6 usageEvents back to []" "$Q" \
  "          throw new MemoryNotFoundError(memoryId);" "          return [];"
run "7 memoryAssets back to PERMISSION_DENIED" "$LA" \
  "    throw new AssetUploadError('NOT_FOUND', 'memory not found');
  }

  const where" "    throw new AssetUploadError('PERMISSION_DENIED', 'caller does not have read access to memory');
  }

  const where"

# ── node mutations ───────────────────────────────────────────────────────
run "8 resolveExistingNode forWrite ignored" "$N" \
  "  if (opts?.forWrite && (await isMemoryHiddenForWrite(ctx, node.memoryId, 'node'))) {" "  if (false) {"
run "9 moveNode source not resolved for write" "$N" \
  "resolveExistingNode(ctx, sourceRef, { forWrite: true, movesContent: true })" \
  "resolveExistingNode(ctx, sourceRef, { movesContent: true })"
run "10 relocation targetMemoryRef" "$N" \
  "await resolveMemoryRefForWrite(ctx, targetMemoryRef as string)" "await resolveMemoryRef(ctx.db, targetMemoryRef as string)"
run "11 relocation targetUrn" "$N" \
  "await resolveMemoryRefForWrite(ctx, memoryUrn)" "await resolveMemoryRef(ctx.db, memoryUrn)"
run "12 replaceSubtree" "$N" \
  "await resolveMemoryRefForWrite(ctx, memoryId);" "await resolveMemoryRef(ctx.db, memoryId);"

# ── memory mutations ─────────────────────────────────────────────────────
run "13 mergeMemories source" "$M" \
  "await resolveMemoryRefForWrite(ctx, rawSource)" "await resolveMemoryRef(ctx.db, rawSource)"
run "14 mergeMemories target" "$M" \
  "await resolveMemoryRefForWrite(ctx, rawTarget)" "await resolveMemoryRef(ctx.db, rawTarget)"
# The closure both of deleteMemory's judgements call, so one edit covers both.
run "15 deleteMemory" "$M" \
  "concealUnreadableDenial(authCtx, resolvedId, ref, async () => {" "(async (run: () => Promise<void>) => run())(async () => {"
# encryptMemory conceals three times. Occurrence 1 of the first text is linkMemoryToUser.
run "16 encryptMemory" "$M" \
  "await concealUnreadableDenial(ctx, resolvedMemoryId, memoryRef, async () => {" "${PLAIN}async () => {" 2 \
  "await concealUnreadableDenial(txCtx, resolvedMemoryId, memoryRef, async () => {" "${PLAIN}async () => {" 1 \
  "await concealUnreadableDenial({ ...ctx, db: tx } as Context, resolvedMemoryId, memoryRef, async () => {" "${PLAIN}async () => {" 1
run "17 updateMemory conceal" "$M" \
  "await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory));" \
  "await requireMemoryManageAccess(ctx, memory);" 1 \
  "await concealUnreadableDenial(txCtx, id, ref, () => requireMemoryManageAccess(txCtx, lockedMemory));" \
  "await requireMemoryManageAccess(txCtx, lockedMemory);" 1
run "18 setMemorySourceToken conceal" "$M" \
  "await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory));" \
  "await requireMemoryManageAccess(ctx, memory);" 2 \
  "await concealUnreadableDenial(txCtx, id, ref, () => requireMemoryManageAccess(txCtx, current));" \
  "await requireMemoryManageAccess(txCtx, current);" 1
run "19 syncMemory conceal" "$GM" \
  "await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory, 'CONTRIBUTOR'));" \
  "await requireMemoryManageAccess(ctx, memory, 'CONTRIBUTOR');"
run "20 pushMemoryToGit conceal" "$GM" \
  "await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory));" \
  "await requireMemoryManageAccess(ctx, memory);"
run "21 updateMemory back to the raw id" "$M" \
  "      ({ id } = await resolveMemoryRef(ctx.db, ref));" "" 1
run "22 create/update do not refuse a hidden memory" "$M" \
  "  if (await canOpenMemoryRecordById(ctx, memoryId)) return;
  throw refArgNotFoundError('memory', memoryRef.trim());" "  return;"
# 23 and 24 drop BOTH calls of one mutation. 22 breaks the helper they share, so
# its kill does not show that each mutation calls it.
run "23 createMemorySubscription skips the hidden refusal" "$M" \
  "      await refuseHiddenSubscriptionMemory(ctx, resolvedMemoryId, memoryRef);" "" 1 \
  "          await refuseHiddenSubscriptionMemory(txCtx, resolvedMemoryId, memoryRef);" "" 1
run "24 updateMemorySubscription skips the hidden refusal" "$M" \
  "      await refuseHiddenSubscriptionMemory(ctx, resolvedMemoryId, memoryRef);" "" 2 \
  "          await refuseHiddenSubscriptionMemory(txCtx, resolvedMemoryId, memoryRef);" "" 2
run "24a deleteMemorySubscription missing error" "$M" \
  "        () => refArgNotFoundError('memory', chosen)," "        () => new Error('Forbidden'),"
run "24b deleteMemorySubscription lets an org error through" "$M" \
  "        if (memoryHidden && callerInput) {" "        if (false) {"
run "24c deleteMemorySubscription converts faults too" "$M" \
  "        if (memoryHidden && callerInput) {" "        if (memoryHidden) {"
run "24d ambiguous org alias leaks" "$M" \
  "          e instanceof AmbiguousLegacyUrnError ||" ""
# #6194: Query.effectiveAccess moved to its own file (#6153); 30, 31 and 35 rewritten for the current guards.
run "30 effectiveAccess conceal removed" "$EA" \
  "      if ((concealed || auditsSelf) && !(await callerCanOpenResource(ctx, resolved))) {" "      if (false) {"
run "31 effectiveAccess conceals a memory, node or Agent only for a self-audit" "$EA" \
  "      if ((concealed || auditsSelf) && !(await callerCanOpenResource(ctx, resolved))) {" "      if (auditsSelf && !(await callerCanOpenResource(ctx, resolved))) {"
run "32 effectiveAccess treats every non-memory kind as unopenable" "$EA" \
  "    return (await findOne()) != null;" "    return false;"
run "33 effectiveAccess judges a node by the record gate" "$EA" \
  "  if (resolved.kind === 'node') return isMemoryReadableCached(ctx, resolved.memory.id);" "  if (resolved.kind === 'node') return canOpenMemoryRecordById(ctx, resolved.memory.id);"
run "34 effectiveAccess lets a find-one denial through" "$EA" \
  "    if (isAuthorizationDenial(error)) return false;" ""
# Reintroduces app(ref:)'s swallowing re-resolution in front of the App's own gate (a faithful mutant of the current
# requireAppRead arm; calling appQueries.app would die on a missing import and "kill" for the wrong reason).
run "35 effectiveAccess re-resolves the App and swallows faults" "$EA" \
  "        await requireAppRead(ctx, resolved.app);
        return resolved.app;" "        try { await resolveAppRef(ctx.db, resolved.app.id); } catch { return null; }
        await requireAppRead(ctx, resolved.app);
        return resolved.app;"
run "25 missing subscription row does not conceal" "$M" \
  "  if (!(await canOpenMemoryRecordById(ctx, memoryId))) throw refArgNotFoundError('memory', memoryRef.trim());" ""
# Still refused, but no longer as a miss: the gate itself stays.
run "26 attachMemoryToApp" "$AM" \
  "if (!(await holdsContentReadIndependently(ctx, memoryId))) throw notFound();" \
  "if (!(await holdsContentReadIndependently(ctx, memoryId))) throw authorizationDenied();" 1 \
  "memoryId))) throw notFound();" "memoryId))) throw authorizationDenied();" 2

echo
echo "survivors: $SURVIVORS   stale/errored: $BAD"
# A survivor is a guard no test pins — a failure, not a note (@codex, PR #1383).
[ "$BAD" -eq 0 ] && [ "$SURVIVORS" -eq 0 ]
