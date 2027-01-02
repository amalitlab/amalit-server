# Offline App/member holding split

Implementation of internal#5 option A. This entry point is not exposed through
GraphQL or MCP. Deployment and production execution need their separately
recorded operator authority; a code-review receipt is not it.

Before a run, stop the application: the executor takes `EXCLUSIVE` locks on its
dependency tables (it fails fast with no queueing), which stop every writer for
the run (the transaction timeout is 10 minutes, below). It refuses to start against a
production `DATABASE_URL` only by this rule and the register grant, not by code.

One person's group is applied in one transaction, so a failed split changes nothing
and nobody reads a half-split home. The transaction's limit is 10 minutes
(`SPLIT_APPLY_TIMEOUT_MS`). Measured on a disposable stack with a chat of N
messages in one legacy home (lookups by map since #9266; before, the apply grew
with the cube of N and 1,500 nodes ran past 60 s): 1,500 nodes in about 20 s and
3,003 nodes in about 46 s, including the test's own setup and checks. On a disposable stack with
the real script (QA, 2026-12-29): 63 nodes 4 s, 1,503 nodes 52 s, 3,003 nodes 101 s; the preview's
estimate (76 s and 151 s for the last two) ran about 1.5 times above those. Plan a window from the
stack numbers, not the test ones.

The preview prints `sizing`: the person's node count, an estimate of the apply
(50 ms a node, deliberately above the measured cost), the limit, and
`mayExceedTimeout`. If it is true, or the home is far above 3,003 nodes (the
largest size tested), do not apply: a larger home needs its own design (batches
break the one-transaction rule and need a gate). An apply that runs out of time
rolls back completely, prints `SPLIT_TRANSACTION_TIMEOUT` and repeats on a retry
of the same proof. Count the nodes of each legacy home before a window is planned.

A run's record (`app_member_split_runs`) names the person's id and the ids of the
moved memories, nodes and edges (hashes, ids and destination locs, no content). It outlives the
account on purpose: account deletion does not remove it.

The holding's organization is the App's, else the provisioning Agent's: for a
person-owned App, the organization whose Agent starts first owns the member's
holding (the behaviour of hadron-internal#99, now one holding per App and user).

## Proof and preview

Prepare a private JSON file with `ownerUserId` and `proofs`. Each proof has a
`sourceMemoryId` and `provenance`:

```json
{
  "ownerUserId": "synthetic-owning-user-id",
  "proofs": [{
    "sourceMemoryId": "synthetic-source-memory-id",
    "provenance": {
      "creatingApp": {"appId": "app-A", "evidenceRef": "reviewed-origin-record"},
      "chats": [{"rootNodeId": "chat-root-id", "appId": "app-B", "evidenceRef": "persisted-chat-record"}]
    }
  }]
}
```

Use the owning user, not createdBy. Evidence references must identify reviewed
persisted provenance or explicit human disposition. Current App membership,
installation and the old memory's App/Agent pointer do not prove chat provenance.
Both `nodeType=chat` channel roots and record roots with `data.scope=private`
are recognized at arbitrary locs. Comment threads follow their target independently of their loc. Ordinary nodes map to the proven creating App.
An unresolved or conflicting proof blocks the complete user group.

Run against an owned disposable fixture database first:

```sh
node --import tsx scripts/db/split-app-member-holdings.ts --proof-file /private/proof.json
```

Run it from a checkout of the commit under review, with `tsx` installed and the database URL of the target in the
environment: the tool imports `src/`. The production image copies `scripts/`, but the disposable e2e stack's image
copies only `scripts/e2e` and `scripts/db/upsert-actions.ts` (`scripts/e2e/Dockerfile`), so
`scripts/db/split-app-member-holdings.ts` is not under that image's `/app`: a run there fails to find the file.

Preview is the default and performs no writes. Output contains the exact proof
hash, artifact mappings, destination locs and blockers. It omits the owner id and
never returns node content, data payloads, keys, filenames or account identity.
Keep proof/mapping output private. Source and canonical destination state,
dependencies, provenance and ordered JSON values participate in the digest.
Database row-set ordering does not affect it.

For an explicitly reviewed same-App loc collision, a proof may carry
`placements: [{rootNodeId, destinationLoc, evidenceRef}]`. The relocation applies
to that root and its descendants. It does not change their derived App assignment.
No overwrite or automatic merge is available. R203 alone rules the cross-App
link removals and shared-file copies described below. Re-preview
and review the changed exact mapping. Conflicting subtree placements refuse.

## Keys

Encrypted sources require a supplied key matching their stored verifier. A new
encrypted destination requires an explicit key keyed as `app:<App id>`; an
existing canonical encrypted destination uses its memory id. New targets use
raw-key unlocking; this tool does not invent a passphrase, distribute a key or
place it in the session key cache. Establish the owner's post-migration unlock
path before execution. An encrypted source never moves to a plaintext target.

Supply the key map through an already-open file descriptor numbered 3 or above,
using `--key-fd 3`. Keys never appear as command arguments, environment values,
proof fields or receipt fields. The caller owns opening/closing that private
stream. CLI key buffers are zeroed after the operation. Missing/wrong keys refuse;
there is no keyless fallback. Errors are reduced to a fixed code.
`STALE_SPLIT_PROOF` identifies proof drift. `SPLIT_TABLES_BUSY` (#9361) means a
writer holds one of the tables the apply fences (it takes them without waiting):
nothing was changed, retry when the writers are quiet. `SPLIT_LOCK_UNAVAILABLE`
is what the CLI prints for any other 55P03 (lock not available) the apply raises:
`splitFailureCode` maps every one, wherever in the apply it happened. No code includes
database detail or input.

## Apply and transaction boundary

Only after the exact preview has been reviewed, pass `--apply <64-character hash>`
with the same proof file and required key stream. Apply re-reads and re-hashes
state under its fences; a changed source, canonical destination, dependency or
proof refuses before promotion.

One owning-user group is one transaction. Runtime first-use provisioning and the
operator take the same per-user advisory fence before pair locks. The operator
then takes fail-fast EXCLUSIVE locks on the affected dependency TABLES, including
nodes/memories/assets/history/channels/sessions. These are endpoint-wide write
fences, not per-user row locks: execution needs an operator maintenance window.
An in-flight writer causes a fail-fast refusal rather than queued migration.
Ordinary MVCC reads continue to see the pre-commit state. Pair and loc locks use
the shared resolved-key ordering before mover re-entry.

Split first, then link. While a user holds an unmarked App-scoped personal or private
holding, `startChat`, first-use provisioning and an encrypting `linkMemoryToUser` (one
with a key) all refuse `APP_MEMBER_HOLDING_MIGRATION_REQUIRED`, judged under the same
per-user fence and before any write (#8859 D2). The link without a key is not affected.
A split does not always unblock the link: for an unmarked holding in the calling App it yields a marked canonical holding there, and the link then answers `APP_MEMBER_HOLDING_EXISTS`.

Fresh targets are unmarked and inherit no grants or integrations; their only shares are those a creating App keeps (see below).
The shared mover retains ids, schema/role checks, revision snapshots, aliases,
source-owned edges and indexing behavior. Its offline capability validates the
exact node set, owner and destination App; generic public chat/encryption move
refusals remain in place. Channel identity and address reservation move together.
Current encrypted fields and historical snapshots are decrypted/re-encrypted with
verified supplied keys, never persisted in plaintext. Historical capture-memory
ids are retained in the private completion receipt while readable snapshots use
their new access/encryption memory.

A moved chat's chatbot values (`channel.` and `channel.user.`, amalit-server#6332 A6)
move with it to the destination memory, in the same transaction: opened under the
source's verified key and sealed under the destination's, never persisted in
plaintext when the destination is encrypted. Their write times are kept. Each takes
the chat's destination App: a turn stamps a value with the App of the chat's memory,
so a value kept with the source carries the source's App and is restamped, or the
destination App's turns would not read it. The manifest's `movedChatValues` lists, per
moved chat, the App they leave (`fromAppId`, the source memory's), the destination App,
how many values move and how many of them are restamped (counts only, never a key
or a value). The proof hashes the rows whole; the `movedChatValues` entries are hashed
beside them as belt and braces (#10046 .93 F3): each is derived from rows and a mapping the
proof already covers, so no test can tell a proof with them from one without, and none pins
them. A value that moves, written after the preview, makes the proof stale.
A row of a moved chat kept with another source memory is not in what moves,
so it does not.
If the apply would move a different number of values than the manifest counted, it refuses with
`SPLIT_CHATBOT_VALUE_DRIFT` and nothing moves. The apply fences
`chatbot_values` with the other tables.

What does NOT move stays with the retired source memory, and the manifest reports it (#10046 F5):
`leftChatbotValues` lists, per source memory and scope (`APP`, `TASK`, `CHANNEL`), how many
chatbot values remain kept with it: the memory's own values (`user.` values kept with it, not with a
chat) and the values of any chat that does not move, and a row of a moved chat kept with another source memory than the chat's own (the apply moves only the rows kept with the chat's source). Counts only, never a key, place or value. The
field is additive: a reader of the manifest that predates it ignores it (the readers are the
operator script `scripts/db/split-app-member-holdings.ts`, which prints the manifest as JSON, the
apply, which stores it whole in `app_member_split_runs.manifest`, and this runbook), and a run stored
before it has none. It is not part of the proof: what the apply stores is what it counted under its
own table lock. No GraphQL shape changes; the operator script's JSON output gains this additive field. A split that ran before A6 moved its chats without
their values, so a chat moved then can still have values kept with the memory it left.

Exclusively attributable asset rows keep their ids and underlying object key;
only the row's memory and verified storage-key wrapping change. R203 shared files
instead get independent rows and object copies in every destination App. Preview
hashes source bytes and includes the per-App copy ids and byte digests. Apply
rechecks the bytes, copies through a private `staging/member-split/<proof>/`
namespace, verifies full SHA-256 and length at both staging and final keys, then
creates the DB references inside the group transaction. Each encrypted target's
storage-key column is re-wrapped under its verified key; object bytes use the
existing platform representation (no new byte cipher or presign path). Copies
start with public-link opt-in OFF. Live and historical asset references are
remapped per App. The original shared row becomes a non-public tombstone; its
object is never overwritten by migration.

R203 cross-App links are removed in the same transaction and reported with edge
id, endpoints and both Apps in preview and receipt. Active derived include tags
for those links are removed from the migrating node and its snapshots so resync
cannot recreate the relationship; literal code stays untouched.

An unknown external reference still blocks. A foreign encrypted memory is read
only after an explicitly supplied key matches its stored verifier. Readable
payloads with no source-asset reference clear that part of the census; a real
foreign reference still needs disposition. Missing/wrong keys leave the opaque
blocker. Foreign plaintext stays out of reports and receipts.

At the end, all mapped node locs/memories and asset destinations are checked.
Only then are target holdings marked canonical. Empty legacy sources are
soft-deleted, never hard-deleted. Sessions map only through their recorded App.
A throw at any stage rolls back the entire group, including marker changes and
the receipt. There is no partially committed user group.

## Resume and limits

`app_member_split_runs` records the exact source/artifact mapping, original
history capture ids, final destinations, input proof digest and completed-state
digest in the promotion transaction. An unchanged exact retry returns that
receipt without new rows, after re-verifying copied objects as well as DB state.
Substituted proof, changed completed data or changed copied bytes refuses;
normal post-migration activity is a reason to inspect the receipt, not to replay
an old migration over newer data. Failed transactions have no completion receipt
and can resume using the same proof only while their inventory is unchanged.
Interrupted object work may leave private, proof-owned orphans. Retry re-hashes
existing staging/final copies and refuses a conflicting object rather than
replacing it. Successful staging removes its temporary object. Final orphan
cleanup requires an authorized maintenance pass proving no active transaction or
completed asset references that copy; never delete a source or possibly committed
copy merely because a process exited.

Blocked groups keep the runtime migration-required refusal. No blocked group is
counted as migrated. R203 covers cross-App links and shared files only.
Current explicit blockers include ambiguous external asset references, foreign snapshot capture, a chat
whose persisted App or Agent differs from the one it moves to, a sealed chatbot value
of a moved chat that does not open under its source's key (`CHATBOT_VALUE_UNREADABLE`,
by row id), a chatbot value of a moved chat stamped with an App other than its source
memory's (`CHATBOT_VALUE_APP_CONFLICT`, by row id; no turn there writes one, so it is
refused, never restamped, even when it already carries the chat's destination App), a
chatbot value of a moved chat already kept with its destination memory
(`CHATBOT_VALUE_DESTINATION_OCCUPIED`, by row id: it would collide with or silently join
the arriving values) or kept with no memory (`CHATBOT_VALUE_UNKEPT`, by row id), unresolved
pending edges, source configuration, incompatible comment destinations
and source policy/integration shapes the shared seam cannot
carry safely. These unruled classes are not automatically removed or copied. No-App
identity remains a separate unchanged remainder.

## Retention and census limits

These are availability and provenance limits found in review (private#20); none lets a
caller read another tenant's data.

- **Soft-deleted nodes stay on the retired old memory** (Holger, QAOC = A and QAOD = a,
  amalit-server#9350). The plan does not block on them, and the apply does not move, delete
  or alter them: no new memory holds a deleted node. The preview's `deletedNodes` lists each
  one (old memory, node id, and the App it would have gone to, or `null` when no proof names
  the chat it sat in): read it with the owner. A deleted chat root needs no proof entry unless
  a live node sits under it. A deleted node's revisions, and an edge between two deleted
  nodes, stay with it; an edge between a live and a deleted node still needs a disposition
  (`EDGE_ENDPOINT_DISPOSITION_REQUIRED`). A file used only by deleted nodes still
  needs a disposition (`ASSET_REFERENCE_DISPOSITION_REQUIRED`): a deleted attachment must not
  surface in a live memory. What changes for a person: a deleted node can no longer be restored into
  their new memory; an operator can still read it on the retired, soft-deleted memory, where it stays (no job
  purges a retired memory's nodes today). The check at the end of the apply (`SPLIT_INCOMPLETE`) counts live nodes only.
  To clear `ASSET_REFERENCE_DISPOSITION_REQUIRED` for a file used only by deleted nodes: restore the node, or delete the
  file, then run the preview again (the proof changes, so apply the new one; the old one answers `STALE_SPLIT_PROOF`).
  Deleting a file only soft-deletes it, so the group stays blocked, now also with `DELETED_ASSET_DISPOSITION_REQUIRED`,
  until the asset janitor purges the row (24 hours after the deletion); restoring the node clears the block at once
  (both pinned in `appMemberSplitDeletionErasure9372.test.ts`).
  A node deleted or restored between the preview and the apply changes the proof: the apply answers `STALE_SPLIT_PROOF`
  and moves nothing; preview again (pinned in `appMemberSplitDeletionErasure9372.test.ts`).
  **Erasing the person reaches the retired memory.** Deleting the account erases every memory with the person's `userId`
  or `ownerUserId`, whether or not it is soft-deleted, and the cascade takes its nodes (soft-deleted ones included),
  their revisions, edges and comments, and its files; the files' object-store keys are collected first, as for any
  memory. One exception: another person's personal or private memory stays, with its files, even when it carries this
  person's `ownerUserId` (`foreignStrictOwner` in `erasePersonMemories.ts`). A retired memory is therefore not a place
  data outlives its person (pinned in `appMemberSplitDeletionErasure9372.test.ts`; it fails if the erasure skips
  soft-deleted memories, drops the `ownerUserId` clause, or drops the exception).
- **Tombstones and retention.** The original shared asset row becomes a non-public
  tombstone, and a soft-deleted source asset blocks the group with
  `DELETED_ASSET_DISPOSITION_REQUIRED` until the asset janitor purges it (24 hours
  after deletion). When `ASSET_ORPHAN_REAP_ENABLED=true`, the orphan reaper also
  collects old row-less staging and final objects. Neither is durable audit storage;
  keep the receipt, not the tombstone, as the record.
- **Reference census.** Only the canonical v2 asset URN and the `data.asset.id` /
  `data.assetId` fields are recognized. Hotlinks and bare ids are not. Foreign
  memories' historical snapshots (`node_revisions`) are not censused, so a foreign
  snapshot that cites a source asset can dangle after a copy or move. A foreign
  node's authored include tag stays, and a resync may recreate the link; reading its
  target stays access-gated.
- **Encrypted promotion and unmigrated legacy holdings.** Promoting an anonymous
  memory into an encrypted holding does not wait for an unmigrated legacy holding of
  the same user and App. Run and complete the split for that user first, or the legacy
  holding stays live and stranded until a later apply.
- **Chat Agent attribution.** A migrated chat is stamped with its source memory's
  Agent (`memories.user_memory_of_agent_id`, which every source memory has). A chat
  whose persisted `data.agentId` is any other value (another Agent's id, or something
  that is not an Agent id) is refused: the preview lists `CHAT_PERSISTED_AGENT_CONFLICT`
  with the chat's node id only (never the persisted value, which may be encrypted), the
  apply is blocked, and nothing is restamped silently (#8859 D1). The expected value
  is the source memory's Agent id, which is not secret. To resolve it, correct the
  chat's stored `data.agentId` to that value and preview again. No split-specific tool
  exists for this and none is needed: the ordinary node-data merge writes it (GraphQL
  `updateNodeData`, MCP `amalit_update_node_data`), by someone with write access to the
  memory, under the usual write gate; an encrypted memory must be unlocked with its key
  for the write. Do not change the memory's Agent instead: that would change every
  chat in it. A chat with no `data.agentId`, or a null one, is a legacy
  chat and takes the stamp. This is the same shape as `CHAT_PERSISTED_APP_CONFLICT` for
  a differing persisted App. The chat's counter row (`chat_root_counters.agent_id`) is
  not judged here: it keeps an Agent it already recorded. How many production groups
  this refuses is not known here: read it from the preview, which a production run
  needs its own grant for.
- **A share stays only where nobody sees more than before** (QAKP "creating", QANW,
  `cor:cht:010:02`). A share of an old memory is a candidate only on the new memory of the
  App named as its `creatingApp` in the proof; every other App's new memory starts unshared,
  so the person it was shared with no longer reaches those chats. An App has ONE new memory
  per person, so the person keeps a share on it only when every old memory that lands there
  (nodes, files, files copied in) was shared with that person, and so was the person's
  existing memory in that App when it holds anything (files included) or carries its own
  share. If all were shared on different terms, the share stays on the narrower: the lower
  role (reader below writer) and the earlier end time (a date before none), with the grantor
  of the first old memory by id. Otherwise the share is dropped. A share that has ended
  is carried as ended (the owner keeps seeing it, `cor:dmo:060:08`); the earlier end time makes
  an ended share win over a live one. A new memory that would be private (an encrypted source or memory)
  or belongs to another organization than the old one takes no share. A dropped share also
  removes the person's existing share row on an existing App memory, but only when something
  arrives in that memory that was not shared with them; when nothing arrives, its shares
  (ended ones included) stay exactly as they are. The split does not refuse any of these; the owner can share again
  afterwards. The preview's `shares` lists one decision per App and person: `kept`,
  `narrowed` or `dropped` (with the reason: `NOT_SHARED_BY_ALL`, `PRIVATE_MEMORY`,
  `OTHER_ORGANIZATION`, `TENANT_UNREADABLE`), the old memories, and `droppedAppIds`, the Apps
  that take those old memories' nodes and whose new memory the person no longer reaches.
  Read it with the owner before you apply. The decisions are part of the proof. The old memory's
  own share rows stay on the retired memory. A new memory inherits no subscriptions,
  integrations or licence grants. Memory configuration rows (`memory_configs`) are still
  refused with `SOURCE_CONFIG_DISPOSITION_REQUIRED`; the operator removes the configuration,
  or records it elsewhere to set again on the new memory, then previews again.
- **Boot takes table locks.** The first migration adds a `CHECK` constraint and a
  non-concurrent unique index on `memories`, so the boot that applies it holds those locks
  for a scan and an index build. Apply it in a quiet period on a large table.
- **Legacy-home refusal is per user.** While a user has any unmarked App-scoped personal or
  private holding, a member `startChat` for that user refuses
  `APP_MEMBER_HOLDING_MIGRATION_REQUIRED` in every App until the split has run for them;
  an existing canonical holding of the App is returned first.

Acceptance requires private exact-head CI plus independent before/after
read/write/search/asset and interrupted/resumed execution in an owned stack.
Focused unit/DB tests do not replace that QA or authorize a production run.
