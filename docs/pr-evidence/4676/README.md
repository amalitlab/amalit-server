# #4676 local evidence: the #4649 S2 follow-ups

Base: `origin/main` at `6876630e8d`. No migration, no schema change, no production probe. The one production change is test-visible only through a refusal's wording and the types ([`cor:acl:130:02`](https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:specs:cor:acl:130:02); its Built line: PR #4702, for #1213 S3).

## Mutation evidence (F8): how to read and reproduce a row

Each row is one mutation of production source, run alone, then restored. Reproduce: apply the *delta*, run the *command*, expect exit 1 with the named failing test, restore the file, rerun the command and expect exit 0 (the *restored control*). Commands run through `test-slot run -- pnpm vitest run <file> [-t <name>]`.

| # | Mutation delta (file) | Command (file / `-t`) | Failing test (exit 1) | Restored control |
| --- | --- | --- | --- | --- |
| 1 | `cloneNode` drops `await lockMemoryStructures(tx, [source, dest])` (`resolvers.mutation.node.ts`) | `src/composition/test/cloneMoveInterleaving4676.test.ts` | the move queues on the clone's first memory key holding nothing, and both finish without a deadlock (the clone is never granted the first key); fails in BOTH hash orders (the pin runs the source-sorts-first and destination-sorts-first cases) | 6 of 6 pass |
| 2 | `cloneNode` skips `ensureCurrentNodeRevisionInTransaction` (same file) | same file | the source reconciliation (a revision for a raw content change) is written with the clone and rolled back with a refused one (it spies the reconciliation, sees its revision inside the refused transaction, then sees it rolled back) | 6 of 6 pass |
| 3 | the out-of-set refusal's `extensions.code` changed from `NODE_WRITE_CONFLICT` to `NODE_NOT_FOUND` | `src/modules/platform/test/integration/resolvers.governanceMemory1213.test.ts` `-t "predeclared set"` | a caller-owned transaction refuses an endpoint outside its predeclared set instead of appending a late key (code pin) | passes |
| 4 | the refusal text reverted to the old sentence | same file and `-t` | same test (wording pin: `different memory`) | passes |
| 5 | `coordinationSetOf` returns `[memoryId, ...endpoints]` without removing duplicates (`governedRole.ts`) | `src/modules/core/lib/governanceParticipation1213.test.ts` | #4676 F4: one coordination-set definition | 12 of 12 pass |

F3 has no mutant: it is a type. The evidence is `pnpm tsc --noEmit -p .` clean with `mayChangeGovernance(mode: NodeWriteMode, …)` and the `mode as string` cast gone; a caller passing a bare `string` no longer compiles.

### Why the #1213 S2 table has 12 rows for 19 variants

`docs/pr-evidence/1213-s2/mutants.json` lists 19 mutants; its README table groups those that the same assertion detects. The mapping, so each row is checkable:

| Table row | Mutants in `mutants.json` |
| --- | --- |
| Remove participation | `remove-participation` |
| Truthiness instead of definedness | `truthiness` |
| Unconditional participation | `unconditional` |
| Omit kind/create/individual role/individual runnable branch | `omit-kind`, `omit-create`, `omit-role-branch`, `omit-runnable-branch` |
| Add unread `GovernedState` member | `new-state-member` |
| Infer participation from unlocked existing row | `stale-existing-decision` |
| Omit source key on memory or node clone | `omit-clone-memory`, `omit-clone-node` |
| Omit task-export entry key | `omit-task-entry` |
| Omit declared-set guard | `omit-late-set-guard` |
| Omit extract/merge relocate entry key | `omit-extract`, `omit-relocate-entry` |
| Omit restore/node merge/GraphQL move key | `omit-restore`, `omit-merge-node`, `omit-graphql-move` |
| Omit source from MCP move set | `omit-mcp-source` |

That is 1+1+1+4+1+1+2+1+1+2+3+1 = 19. `mutants.json` records `exit: 1` only; the failing assertion per row is the table's right-hand column in `docs/pr-evidence/1213-s2/README.md`. Rows 1-5 above record the test name as well, which the S2 file does not.

## What the new tests pin

- `cloneMoveInterleaving4676.test.ts` (Billie's DESIGN addendum, recorded on #4676: pin a two-way clone/move over one memory pair): a clone M1 to M2 and a move M2 to M1 over one memory pair. The clone is paused right after it is granted the lower memory key; the move must queue on that key holding no other memory key and no loc key, and both finish with no deadlock. The clone's source-node-lock then destination-loc-lock hold-and-wait only starts after both memory keys are held, which is why no cycle exists.
- F5: clone error precedence (a missing source, a placeholder source before an occupied destination, an occupied destination), and the source reconciliation rolling back with a refused clone. The post-commit callback behaviour is documented, not pinned (see the engineering doc).
- F6: `nodeLockCompatibility2054.test.ts` states per scenario which keys it covers; S2 and S3 now also assert that the owner holds the C key B queues on.
- F7: the advisory-key observers (`waitingOnAdvisoryKey`, `holdsAdvisoryKey`, `waitingOnPathKey`, `holdsPathKey`) live once in `src/shared/test/lockWait.ts`; each reads the exact backend pid, so a hit is attributed to that backend.

Not done here: a clone's `afterCommit` effect that throws synchronously rejects a call whose clone is already committed (documented in the engineering doc). Wrapping each effect is a behaviour change outside this gate; left for its own issue.
