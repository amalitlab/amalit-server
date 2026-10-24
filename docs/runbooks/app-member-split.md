# Offline App/member holding split

Private implementation for internal#5 option A. This entry point is not exposed
through GraphQL or MCP. The runtime companion remains paired with access-control
0.4.0. Publication, neutral landing, deployment and production execution need
their separately recorded operator authority; a code-review receipt is not it.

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
node --import tsx src/admin/splitAppMemberHoldings.ts --proof-file /private/proof.json
```

Preview is the default and performs no writes. Output contains the exact proof
hash, artifact mappings, destination locs and blockers. It omits the owner id and
never returns node content, data payloads, keys, filenames or account identity.
Keep proof/mapping output private. Source and canonical destination state,
dependencies, provenance and ordered JSON values participate in the digest.
Database row-set ordering does not affect it.

For an explicitly reviewed same-App loc collision, a proof may carry
`placements: [{rootNodeId, destinationLoc, evidenceRef}]`. The relocation applies
to that root and its descendants. It does not change their derived App assignment.
No overwrite, automatic merge, removal or duplication is available. Re-preview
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
`STALE_SPLIT_PROOF` identifies proof drift; `SPLIT_LOCK_UNAVAILABLE` identifies
a held maintenance fence. Neither code includes database detail or input.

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

Fresh targets are unmarked and have no inherited shares, grants or integrations.
The shared mover retains ids, schema/role checks, revision snapshots, aliases,
source-owned edges and indexing behavior. Its offline capability validates the
exact node set, owner and destination App; generic public chat/encryption move
refusals remain in place. Channel identity and address reservation move together.
Current encrypted fields and historical snapshots are decrypted/re-encrypted with
verified supplied keys, never persisted in plaintext. Historical capture-memory
ids are retained in the private completion receipt while readable snapshots use
their new access/encryption memory.

Exclusively attributable asset rows keep their ids and underlying object key.
The existing encryption primitive wraps the storage-key column; this operation
does not copy, rewrite or stage object bytes, and introduces no new presigned
path. The row's memory and wrapped storage key change in the DB transaction.
Scan/public-download gates remain unchanged. A shared or unknown reference blocks
migration; foreign opaque encrypted payloads are not treated as proof of absence.
For a foreign encrypted memory, an explicitly supplied key must match its stored
verifier before the census reads and decrypts payloads. A verified, readable
payload with no source-asset reference clears that part of the census; an actual
reference still requires disposition. Missing or wrong keys leave the opaque
blocker in place. Foreign plaintext stays out of the report and receipt.

At the end, all mapped node locs/memories and asset destinations are checked.
Only then are target holdings marked canonical. Empty legacy sources are
soft-deleted, never hard-deleted. Sessions map only through their recorded App.
A throw at any stage rolls back the entire group, including marker changes and
the receipt. There is no partially committed user group.

## Resume and limits

`app_member_split_runs` records the exact source/artifact mapping, original
history capture ids, final destinations, input proof digest and completed-state
digest in the promotion transaction. An unchanged exact retry returns that
receipt without new rows. Substituted proof or changed completed data refuses;
normal post-migration activity is a reason to inspect the receipt, not to replay
an old migration over newer data. Failed transactions have no completion receipt
and can resume using the same proof only while their inventory is unchanged.

Blocked groups keep the runtime migration-required refusal. No blocked group is
counted as migrated. Current explicit blockers include cross-App edges/shared
assets, ambiguous external asset references, foreign snapshot capture, unresolved
pending edges, source shares/configuration, incompatible comment destinations, deleted
node dispositions and source policy/integration shapes the shared seam cannot
carry safely. These are not automatically removed or copied. Cross-App edge or
shared-asset transformations require their separately ruled contract. No-App
identity remains a separate unchanged remainder.

Acceptance requires private exact-head CI plus independent before/after
read/write/search/asset and interrupted/resumed execution in an owned stack.
Focused unit/DB tests do not replace that QA or authorize a production run.
