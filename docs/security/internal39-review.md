# Restricted implementation review map — internal 39

Private build/review only. No publication, merge, deployment, production inventory,
reset, re-clone or scrub authority. Landing is held on internal 45's selected
projection retirement or the gate's independently reviewed alternative proof.

Comparison base: public main bc53b18e6eac34f1a0daa5b67f143f208980c056.
Controlling gate: hadron-internal#39 comment 6680790615; design 6678526223;
FIT 6680763408. Selected R1–R5, R6(a), R8–R10. No configuration flip,
whole-sync refusal, native openat layer, new report code/version or migration.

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
Internal 45 removes the known projection writer outside that lock; until then,
there is no low-residual or landing claim.

| Live path | Lock and shared boundary |
|---|---|
| `syncGraphFromGithub` → git read branch → `loadGraphFromFs` | `withMirrorCheckoutLock` spans checkout and awaited filesystem load. Frontmatter, legacy YAML/body and sidecar reads use no-follow opens. |
| `writeNodeToGit` / `node.written` subscriber | `withMirrorCheckout` spans preparation, preflight/write, stage, commit and push. |
| `mirrorNodeMoveToGit` | Each affected memory uses `withMirrorCheckout`; all affected targets are preflighted before removals/writes. |
| `gitMirrorSweepTick` | Shared checkout boundary after admission; the initial server-owned .git existence hint and post-preflight boolean verifier still use existsSync (not an authorization or open). Each row preflights before its checkpoint and mutation. Checkpoint restoration uses the same IO helper. |
| `pushMemoryToGit` | `withMirrorCheckoutLock`; every node target, legacy removal and root README preflighted before the first write. |
| `nodeFilePath`, `readNodeFileId`, `preserveUnmanagedFrontmatter` | Actual callers are the locked writer paths above. Root existence and frontmatter reads use the boundary. |
| Git staging | Both commit producers inspect newly added/changed mode-120000 entries before committing. Existing unchanged links are not silently rewritten. |
| `loadAllGraphsFromFs` / `localFs` exports | No live production caller found by fresh-main call census. They still inherit guarded file IO when invoked; no new lock or API surface is added. |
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
