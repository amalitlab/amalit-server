# Restricted implementation review map — internal 39

Private build/review only. No production inventory, reset, re-clone or scrub
authority. Holger's chat #91276 and Ada's gate disposition 6977186370 supersede
the former internal-45 landing hold. That dependency remains a fact, not a veto.
Public publication still requires the private-mirror completion route and the
artifact exclusions below.

December 14 recovery comparison base: public main 1cb8b7ef3cf194918483e4e3706876e4a0bca3ea.
The PR base ref pins the current comparison; the later December 15 carry merges
public b409abd40884685db78a227a559ad3b427d5d6fb without rebasing.
Historical recovered remote head: 08744be802d414621681343a97a8605209f34776.
This recovery is not frozen or approved; all evidence below is historical unless
explicitly identified as a current recovery result.
Controlling gate: hadron-internal#39 comment 6680790615; design 6678526223;
FIT 6680763408. Selected R1–R5, R6(a), R8–R10. No configuration flip,
whole-sync refusal, native openat layer, new report code/version or migration.

## December 15 missing-checkout fixture correction (not frozen)

Hosted run 49417857088 at 9c486165 remains FAILURE: known admission:200
ECONNRESET and a separate missing-checkout sweep assertion. The latter fixture
removed the entire configured GRAPHS_PATH, leaving no canonical trust anchor.
Exact-head local red confirms that assertion. The corrected success case removes
only the organization and checkout beneath the anchor; a separate missing-anchor
pin requires no Git, unchanged debt and no recreation of the configured root.
Production guards are unchanged. The sweep plus actual-adapter selection passes
118/118 both before and after the refreshed main merge. No failed-head rerun.

## December 14 current-main carry (not frozen)

Holger directly confirmed the previously requested admission:200 complete-green
exception in Dorian's live conversation ("i granted that"). It is recorded in
the team authorization register and private35 comment 7716985361. The pending
human hold is superseded; both attempts of run 47208830529 at f4ed731d remain
FAILURE. The exception waives no T3 seat or QA condition and does not authorize
another failed-job rerun, public publication or deployment.

The merge of public main 1cb8b7ef retains the new module structure: the checkout
code and filesystem helpers live in `src/tools/gh/`; pure frontmatter builders
stay in `src/modules/core/`. The private confinement changes apply to the
filesystem helpers, not to the pure core builders. Main's new incremental
first-clone path uses the shared confinement boundary for parent creation,
temporary checkout publication and cleanup. Pins cover an ordinary first clone
through an operator root alias and refusal of a linked organization parent.
The existing lock probes observe the shared advisory primitive (domain/key)
without mocking another module. Module boundary counts do not increase.

Current main includes public #4579's projection-writer retirement and
hadron-internal#45 is closed; the older dependency discussion below is retained
as historical evidence, not a current landing veto. The diagnostic loader stays
locked, and the unused legacy bulk loader stays retired after a fresh caller
census. The separate CI-baseline commit and its four real-Git/shell pins remain
in the history. All five T3 seats must review the full integrated carry.

## December 3 recovery (not frozen)

Dorian merged public main b24702d89e6e1a3526d2e9c705b42953ca3830ff without
rebasing. The three textual conflicts retain the public workflow in full,
compose the public owner-limit/driver-error projections with the checkout
filesystem projection, and retain main's sweep due-ordering with the confined
checkpoint-copy fault injection. Ten source/workflow/test paths overlapped.

Fresh-main node-write triggers exposed three duplicate-obligation fixture setup
failures (P2002), not guard failures. The sweep fixture now upserts its exact key
into the intended retry state. The restored final selection passes 13 files /
344 tests. Both new error-projection mutants fail their intended assertions:
removing the checkout projection fails the EACCES case; removing the driver
projection fails the P1001 case. Source was restored. The operator diagnostic
was not run. Bulk-loader removal retires only its dedicated legacy tests;
actual live-loader and entrypoint tests remain. Fixture file names and synthetic
labels are neutralized before the future public artifact, with all executable
confinement pins retained. The private map itself must still be excluded.

Historic hosted run44844330008 attempt2 remains NONPASS on08744be8. Fresh main
includes the independently landed pool-wait/load handling and delivery-test fix;
that provenance does not prove the cause of the historical 200-read rejections.
New CI uses the unchanged current public twelve-shard workflow; the prior private
90-minute amendment is retired, not extended. No third local full run, fresh HTTP
stack, old runtime allowance reuse or inherited review approval is claimed.

## Boundary and serialization

`withMirrorCheckoutLock` supplies the configured GRAPHS_PATH as the explicit trusted
anchor. Its canonical root is resolved once, lazily under the lock; the checkout
and leaf are never canonicalized. `confinedCheckoutPath` walks lstat from that
canonical anchor through the checkout and leaf. Standalone legacy helper callers
without an anchor retain the stricter filesystem-root walk; synthetic confinement
fixtures supply an explicit trusted fixture anchor. Missing tails are preflightable; creation walks, creates and rechecks
one directory at a time. Every file read/write and binary checkpoint copy opens
the leaf with O_NOFOLLOW and closes its descriptors. Deletes inspect the entire
target before removing any part and recheck as they traverse. ELOOP becomes the
fixed private error, without carrying the source path or link target.

Parents are still checked before use. This is **not** an openat implementation or
a guarantee against an arbitrary unlocked host writer. The per-memory local queue
plus PostgreSQL advisory checkout lock serializes the live application paths.
Internal 45 owns the known projection writer outside that lock. Its dependency
does not impose a landing hold under the superseding ruling above; no stronger
filesystem race guarantee is claimed.

| Live path | Lock and shared boundary |
|---|---|
| `syncGraphFromGithub` → git read branch → `loadGraphFromFs` | `withMirrorCheckoutLock` spans checkout and awaited filesystem load. Frontmatter, legacy YAML/body and sidecar reads use no-follow opens. |
| `writeNodeToGit` / `node.written` subscriber | `withMirrorCheckout` spans preparation, preflight/write, stage, commit and push. |
| `mirrorNodeMoveToGit` | Each affected memory uses `withMirrorCheckout`; all affected targets are preflighted before removals/writes. |
| `gitMirrorSweepTick` | Shared checkout boundary after admission; the initial server-owned .git existence hint and post-preflight boolean verifier still use existsSync (not an authorization or open). Each row preflights before its checkpoint and mutation. Checkpoint restoration uses the same IO helper. |
| `pushMemoryToGit` | `withMirrorCheckoutLock`; every node target, legacy removal and root README preflighted before the first write. |
| `nodeFilePath`, `readNodeFileId`, `preserveUnmanagedFrontmatter` | Actual callers are the locked writer paths above. Root existence and frontmatter reads use the boundary. |
| Git staging | Both commit producers inspect newly added/changed mode-120000 entries before committing. Existing unchanged links are not silently rewritten. |
| `diagnose-sync-collision.ts` | The operator-run diagnostic now holds `withMirrorCheckoutLock` across each filesystem load, including its configured anchor. It was not executed against any operator database. |
| `loadAllGraphsFromFs` / `localFs` exports | Removed the unused legacy bulk loader, its barrel export and its dedicated tests after fresh-main call census found no runtime callers. The actual live graph loader and its tests remain. This completes the triggered bound-or-remove follow-up in disposition 6977186370. |
| `createNode` → `saveNodeToFs`, projection snapshot/rollback | Explicitly outside this diff; internal 45 owns retirement. |

The `.git` checkpoint backup is freshly server-created under the checked checkout.
No automatic recovery removes a retained incomplete marker. A failed restore keeps
the marker, preventing subsequent commits, as before.

## Refused sources and compatibility

Present refused files enter `unreadable`; their existing rows remain protected by
the established unreadable-file guard. A refused sidecar makes its owning node
unreadable. Links of unknown subtree type supply cleanup-protected prefixes;
a refused `.hadron` root suppresses destructive cleanup for the unknown subtree.
The loader never follows those links to inspect target type or content.

Report v1 kinds/codes and serialization are unchanged. A committed sync with an
unsupported refusal has `outcome: unknown`, with no new entry. Existing live-row
unreadable refusal uses the existing failed-report behavior. Client-visible new
refusal text uses an intended loc or fixed sentence; no path/target fallback.
Existing durable mirror failure classes remain TREE_WRITE/PUSH_FAILED/LOCK_FAILED
as selected by the existing settlement boundary. UNSAFE_PATH is only a bounded
allowlisted provider diagnostic code; no database constraint expansion.

An API authored write still commits according to its existing contract. A refused
asynchronous mirror leaves failed obligations rather than rolling back that DB
write or pretending the repository was updated. No extra mirror revision/usage
record is introduced.

## Author verification and limits

Red-first a9bbee8c19: five intended safety failures, one ordinary control passed.
Hermetic repositories are actual Git clones of local synthetic seeds; the adapter
substitutes only transport to a local bare repository, never a real remote.
Private Vitest worker databases and synthetic outside sentinels only.

The entrypoint suite covers importer through sync/DB effects, actual GraphQL
update resolver → event subscriber → incremental mirror, move, retry sweep,
bulk, parent/leaf/legacy/sidecar links, dangling README and ordinary controls.
Boundary pins cover final-open leaf interleaving, ancestor confinement, checkpoint
preflight, rollback under an injected parent swap, staged-link refusal and an old
core.symlinks=false checkout. No production or real external push was executed.

Named applied mutants (all fail their intended oracle; source restored): final
O_NOFOLLOW removal (read/write), parent walk removal, leaf walk removal, bulk
preflight removal, README preflight removal, checkpoint preflight removal,
unreadable-source protection removal, prefix cleanup protection removal, legacy
read bypass, rollback boundary removal, staged-link backstop removal and refused
prefix advisory-fence removal. A second transaction can take the prefix key on
87105aa877 (the red pin) and cannot take it with the fix.

Broader focused run: 789 passed / 8 failed at the first diagnostic harness shape;
the eight diagnostic-only failures never reached their intended injected errors
because the old existsSync stub no longer supplied a checkout. The harness now
supplies its synthetic checkout at the new boundary; all 18 diagnostic cases pass.
The restored boundary/entrypoint/rollback/diagnostic selection passes 59/59;
current entrypoint matrix passes 23/23. Typecheck passes with 8 GiB heap; default
4 GiB attempt exhausted its heap. Local generated-client type re-export was fixed
in ignored node_modules only (two existing @prisma/client type imports).

Author full suite and hosted CI are pending, not green claims. Fresh HTTP stack,
independent LOCAL/FULL BLIND/second engineering read/final security review remain
the frozen-head schedule. No seat is replaced by this author evidence.

## Pre-freeze checkpoint-copy correction

At ab053b11 the new copier omitted cpSync's self/descendant-destination refusal.
Two bounded red pins at ff7b563686 demonstrate same-file truncation and attempted
self-descendant allocation (an injected first-mkdir ceiling bounds that red run).
The correction refuses before any allocation/open. Removing the new guard gives
both intended reds; restored boundary/importer/mirror/rollback selection 47/47.
This is a correction to this implementation of R4, not a new production-reach
claim or a change to the selected design. A fresh exact-head hosted run is needed;
prior ab053b11 hosted results do not serve the changed production code.

Two local broad attempts were interrupted under Eden's host-load rule (4 workers:
90s, load20.98; 2 workers:155s, load21.34). Neither emitted counts or a product
verdict; both remain INCOMPLETE. Xavier6681861100 selected the complete ordinary
hosted four-shard run as the author-broad verification location; the corrected
head needs that exact-head disposition confirmed. No third local full run.


## Failed recovery and publication preparation

An interrupted clone containing refused links is not automatically removed or
re-cloned. The whole tree and unpublished history remain intact; bulk returns
fixed operator-repair context. It cannot self-heal until a separately authorized
operator establishes ownership/quiescence and repairs it. No command or grant is
added here. Ordinary non-link interrupted-clone recovery retains baseline behavior.

A core.symlinks=false materialized link can be modified/staged before the commit
backstop refuses; those dirty bytes can block later siblings until operator repair.
No publication occurs, but zero partial checkout files is NOT claimed for that path.

Any eventual public-patch preparation must exclude this private review map and the
private CI scheduling delta, neutralize private issue/fixture labels, and retain
all executable pins under non-sensitive names. This task grants no publication.
