/**
 * What `auth` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * `auth` is at the bottom of the memory layer and imports no module above it. Where it has to ask one, it declares
 * the question here as a slot, and the composition (`src/composition/hooks.ts`) fills the slot. The first two slots
 * are optional: a deployment without the module that fills one gets the stated default. A process that reads a slot
 * without having loaded the composition gets no default; it is refused (`NeedsNotComposedError`).
 *
 * | Slot | What `auth` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `refuseReservedHandle` | May a user take this handle, or does a module above reserve it? The filler throws its own refusal. | `platform` (the team tag prefix) | No handle is reserved. |
 * | `organizationsOnceNamed` | Which organizations did this URN name before a rename? (P4 of the discussion, turn 077) | `core` (the alias map, `urn_aliases`) | No organization has an old name. |
 *
 * | `userMergeCollisions` | Readable collision rows for an approved merge preview | `platform` (which asks core for its rows) | Preview refuses per call. |
 * | `userMergeOpenAlarmCount` | Count open alarms naming an approved pair | `proj` | Preview refuses per call. |
 *
 * QOJ: both answers are read-only and awaited after the proof and caller gate; no writes or row locks.
 *
 * ## Asking the registry (amalit-server#8921; the list is Bo's ruling on that issue)
 *
 * A server that has joined a registry asks it before it gives out a name. `fed` holds what that takes, and `auth` asks
 * through these slots. Each has the answer of a server with no registry (an island), except the erasure slot, which is
 * required like every slot of an erasure. A slot that is not in this table is raised on the issue before it is built.
 *
 * | Slot | What `auth` asks | When nothing fills it |
 * |---|---|---|
 * | `registryMode` | Has this server joined a registry? Read on every use. | `'island'` |
 * | `erasePersonRegistryRows` | Remove a deleted or merged account's registry rows, in `auth`'s transaction. | Required: the server does not start. |
 * | `registrySourceUnlinked` | Was this account never connected to another server? (#8923, QAMJ) | `false`: an account with an identity id never merges away. |
 * | `reserveRoot` | Reserve a name, before the transaction that claims it (a network call). Throws `RootNameTakenError` or `RootNameInvalidError`. | No reservation (`null`). |
 * | `confirmRootInTx` | Confirm the reservation at the registry and record the open claim, as the LAST statement of the claiming transaction (a network call of at most 3 seconds, inside the 5-second transaction limit). Answers the identity id of a user's claim. Throws `ReservationExpired` when the registry no longer holds the reservation. | Nothing (`identityId: null`). |
 * | `reportRoot` | Tell the registry the commit happened, store the receipt and delete the claim row, after the commit. | Nothing. |
 * | `releaseRoot` | Give the reservation back when the claim was rolled back. | Nothing. |
 * | `rootHolderServer` | Which server holds this principal's receipt, when it is not this one (its id, address and state)? | None (`null`): the name is local. |
 * | `registryFeedSilent` | Has the suspension feed been silent too long? | `false`. |
 * | `accountLinkedServers` | The servers this account asked links to. | None. |
 * | `registryRowsWithoutSettings` | Does the database hold registry receipts or open claims while the registry settings are not set (a joined server that lost them)? A host script asks it before it writes a name (amalit-server#8925). | `false`. |
 *
 * `erasePersonRegistryRows` runs in `auth`'s transaction, which may be run again after a serialization failure: it
 * touches the database only, makes no registry call, and is idempotent on a rerun. `confirmRootInTx` (amalit-server#8924)
 * is the one slot that calls the registry inside a transaction, by the plan's decision B4 (a crash between the
 * confirm and the local commit must leave a claim the server can recover, so the confirm cannot move out of it). It is
 * used only by the sign-up paths, whose transaction runs once (no serialization retry), and it is the last statement
 * that can fail. The three questions about what is recorded answer from local tables, never from a registry call:
 * `auth` reads them on request paths.
 *
 * ## Deleting an owner (slice D; Holger, 2026-12-08, turn 140 of the discussion)
 *
 * Erasing a person (`controller/operations/deleteUser.ts`) and deleting an organization
 * (`controller/operations/softDeleteOrganization.ts`) each run in ONE transaction that also removes what the modules
 * above hold for that owner. `auth` owns the transaction and its order; the rows belong to the modules above. So each
 * place where the transaction leaves `auth`'s tables is a slot, AT THE PLACE IT HAS IN THE ORDER TODAY, and the
 * owning module fills it. No statement changed place when the slots were cut
 * (`controller/operations/deleteUserStatementOrder6153.test.ts` holds the sequence against a recording made before,
 * and `composition/test/ownerDeletionNeeds6153.test.ts` holds the fillers a server has to the same recording).
 * Merging two of these slots, or moving one, changes the order of locks and deletes of an erasure: a change of
 * behaviour that needs its own decision.
 *
 * **All of them are required.** A composition that leaves one empty does not start, and the deletion throws: an
 * absent module must never mean that an erasure silently skipped its rows.
 *
 * **What every filler can rely on, and must keep to:** it runs inside the caller's SERIALIZABLE transaction, on the
 * client it is given; the person's row (or the organization's) is locked `FOR UPDATE` by the caller before the first
 * slot; the whole transaction may be run again after a serialization failure or a deadlock, so a filler has no effect
 * outside the database. What must happen outside it (a call to a tool, a purge of file bytes) is returned as an
 * {@link AfterCommit} and run by the caller once, after the commit, in the order the caller states.
 *
 * | Slot, in the order of a person's erasure | Filled by | What it does there |
 * |---|---|---|
 * | `ownerLedgerSnapshotFresh` | `billing` | Refuses (stale snapshot, retried) when a credit ledger entry for the owner committed after the transaction's snapshot. Also asked once per organization that dies with the person. |
 * | `beforePersonMemoriesErased` | `core` | Asks, for every memory the erasure removes, whether a module holds it (the question log); locks those memory rows. |
 * | `erasePersonOwnedData` | `platform` | Detaches other people's memories from the person's Apps, collects the file keys of the doomed memories, deletes the person's agent imports, runs, Apps, counters, worker castings and Agents, then their memories. Returns the purge of the file bytes. |
 * | `releasePersonHoldsAndSessions` | `platform` | Clears the worker names the person held and deletes the person's sessions. |
 * | `erasePersonConnections` | `platform` | Deletes the person's mailbox, calendar and drive connections and the grants on them. Returns the teardown at the tools. |
 * | `erasePersonMemberships` | `platform` | Deletes the person's memory shares and memberships, App memberships, subscriptions, dashboard, config templates and pending setups; other people's Channel member `added_by`, `removed_by` and `paused_by` naming the person take the marker `erased` (hrn:node:hadronmemory.com:specs:cor:dmo:090:00). |
 * | `erasePersonChatbotValues` | `platform` | Deletes every chatbot value about the person, in every App, shared or not (amalit-server#6332; the slot ruling, issue comment 8195079814). Answers only how many rows went. |
 * | `deleteOwnerSecrets` | `platform` | Deletes the owner's own secrets (a person's, or an organization's). |
 * | `erasePersonRegistryRows` | `fed` | Removes the account's registry rows, while the principal id is still on the row. A merge asks it too, for its source. |
 * | `detachOwnerFromLedger` | `billing` | Removes the owner link from the owner's credit ledger entries, which are kept. Asked after the owner's row is soft-deleted (the ledger's trigger admits it only then). |
 * | `endPersonGrants` | `platform` | Ends the grants the person held and removes the person as issuer and requester. The last locks of the transaction. |
 * | `removeOrganizationChatTools` (an organization only) | `platform` | Soft-deletes the organization's Telegram and Slack registrations. Returns the teardown at the tools. |
 * | `removeOrganizationAgentMemoryLinks` (an organization only, #8736) | `platform` | Removes the Agents' links to every memory the organization owns. |
 *
 * ## A member leaves an organization
 *
 * Removing a member (`removeOrgMember`, `api/graphql/schema/resolvers.mutation.org.ts`) soft-deletes the membership
 * and revokes the invitations the person issued, in one SERIALIZABLE transaction, and then asks the module above for
 * what the person held in that organization. Required, for the reason the deletion slots are: an absent module must
 * never mean that a removed member silently kept something. The filler runs in the caller's transaction, AFTER the
 * membership row is soft-deleted, and may be run again with the whole transaction. It is asked after
 * `personAccessReduced` (below).
 *
 * | Slot | Filled by | What it does there |
 * |---|---|---|
 * | `endDepartedMemberGrants` | `platform` | Ends the person's `owner`-role memberships of the organization's Apps (#6516, cor:dmo:050:04: never refused, deleted not demoted, no one made owner) and the session credentials that rested on them (#1880), then the grants the person holds in those Apps (#4171), recording whether the person left or was removed (#4180). The last statements of the transaction. |
 *
 * ## A person's access is reduced
 *
 * Three doors (`api/graphql/schema/resolvers.mutation.org.ts`) lower what a person may do without deleting them:
 * `removeOrgMember`, `updateOrgMember` to a lower role, and `updateUserRoles` when it takes a platform role away. Each
 * states the fact here, and the module above ends what rested on the access the person no longer has (#1880 S2b).
 * Required: an absent module must never mean that a person silently kept something.
 *
 * The filler runs in the caller's transaction, AFTER the write, so it judges what is left. It is never asked for a
 * change that took nothing away. It has no effect outside the database, because the transaction may be run again. Two
 * of the doors are SERIALIZABLE and keep the snapshot from before they waited for their locks, so a filler that finds
 * its rows stale throws `AuthoritySnapshotStale` and the caller's retry runs the whole transaction again. In
 * `removeOrgMember` it comes BEFORE `endDepartedMemberGrants`, whose grant rows are the last locks of the transaction;
 * that filler takes more access away, so it ends what rested on it itself.
 *
 * | Slot | Filled by | What it does there |
 * |---|---|---|
 * | `personAccessReduced` | `platform` | Ends the session credentials of the workers the person may no longer hold. |
 *
 * ## A worker session's credential
 *
 * The token step (`middleware/auth.ts`) knows a worker session's credential by its prefix and asks the module above
 * whether it is live (#1880 S3). Everything else about it is that module's: the session, the hold, the holder's standing,
 * whether this deployment accepts such credentials yet, and since when. Required: with nobody to ask, the token step
 * must fail loudly, never read an ended credential as a bad one or a good one. A server without worker sessions fills it
 * with `async () => ({ live: false, reason: 'unknown' })`.
 *
 * **The filler WRITES**: a credential it finds ended is stamped as ended, for good. So it gets the request's own client,
 * never a transaction that may roll back, and it is asked once per presentation.
 *
 * | Slot | Filled by | What it does there |
 * |---|---|---|
 * | `checkWorkerSessionCredential` | `platform` | Answers the live credential's session, worker, App and holder, or why it is not live. The reason is for a log, never for the caller. |
 * | `workerSessionCredentialLiveInTx` | `platform` | Inside an authorized transaction: is the credential still live? Takes every row an end is decided by (sign-in, key, worker, session, the credential) `FOR SHARE` when asked to lock, and writes nothing (#7701 item 2). |
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';
import type { OwnerRef } from './lib/owner.js';
import type { RootHolder } from './lib/registry/renameRefusals.js';
import type { AuthRequest } from './lib/auth/authRequest.js';

/** What a filler leaves to be done once the deletion has committed: started by the caller through `runAfterCommit` (`lib/runAfterCommit.ts`), never awaited, never failing the deletion: a callback that throws or rejects is logged and the next still runs. */
export type AfterCommit = () => void;

/** How a membership of an organization ended: the person removed it themselves, or another caller did. */
export type MemberDeparture = 'left' | 'removed';

/**
 * A collision row as the collision query reads it (#7312 item 5): `appId` names the App where the colliding row is keyed on
 * an App and another resource together (`app-memory-link`: `resourceId` is the memory, #6915), and is null on every other
 * kind.
 */
export type UserMergeCollisionRow = { kind: string; resourceId: string; rule: string; appId: string | null };

/**
 * A readable collision; rule names describe the merge, not a recomputed winner. {@link UserMergeCollisionRow} with a null
 * `appId` left out, so the field is present only where it names an App.
 */
export type UserMergeCollision = Omit<UserMergeCollisionRow, 'appId'> & { appId?: string };

/** Why a presented worker session credential is not live: the closed set, for a log. Never sent to the caller (#7702). */
export type WorkerSessionCredentialNotLiveReason =
  | 'unknown' | 'not-accepted-here' | 'session-dormant'
  | 'session-ended' | 'session-deleted' | 'session-expired' | 'session-rebound' | 'worker-retired' | 'hold-changed'
  | 'holder-deleted' | 'holder-may-not-hold' | 'lineage-withdrawn' | 'issued-before-switch-on' | 'rotated';

/** What the module above answers about a presented worker session credential. `reason` never reaches the caller. */
export type WorkerSessionCredentialAnswer =
  | {
    live: true;
    credential: {
      id: string; sessionId: string; workerId: string; appId: string; organizationId: string | null; holderUserId: string;
      /** amalit-server#9623: the holder's `users.registry_suspended_at`, as the liveness check read it; the token step judges it. */
      holderRegistrySuspendedAt: Date | null;
      /** amalit-server#9738: the holder's `users.local_suspended_at` (Suspend on this server), read with the same row. */
      holderLocalSuspendedAt: Date | null;
    };
  }
  | { live: false; reason: WorkerSessionCredentialNotLiveReason };

/** A name reserved at the registry, as `reserveRoot` answered it. The token is a bearer secret: it is never logged. */
export interface RootReservation {
  readonly name: string;
  readonly token: string;
}

export type { RootHolder };

export interface AuthNeeds {
  // Asking the registry: see the head of this file.
  registryMode: () => 'island' | 'registry';
  /**
   * Removes what `fed` stores for the account (receipt with its hops, open claims, link targets, refused and pending
   * links), in the caller's transaction. `principalId` and `identityId` are the account's as they were before the
   * caller clears them. Answers what was there before the removal: the servers the account asked links to, and whether
   * it had a stored receipt (the release reason `deletion` needs one, #8927): the receipt the erasure read and removed, so a
   * report that finished while it ran counts (#9757).
   */
  erasePersonRegistryRows: (
    tx: Prisma.TransactionClient, userId: string, principalId: string | null, identityId: string | null,
  ) => Promise<{ linkedServers: string[]; hadReceipt: boolean }>;
  /**
   * Receipt held here, no link targets, no pending links. Writes nothing. The merge passes its transaction (and its own client as `fresh`,
   * for the second read); the preview passes the request's client. Fails closed: a second read that cannot be had in time answers false.
   */
  registrySourceUnlinked: (
    client: Prisma.TransactionClient | PrismaClient, userId: string, identityId: string, fresh?: PrismaClient,
  ) => Promise<boolean>;
  /**
   * With `renameOfPrincipalId` (amalit-server#8926): a rename of that principal's name. Before any registry call the filler reads
   * the principal's stored receipt and refuses `RenameNotOnHolder` (the receipt names another server) or `RenameClaimOpen` (no
   * receipt yet, or a claim of it is open). `replacesClaimId` (amalit-server#8927): the open claim row this reservation replaces (a rename
   * claimed again past the commit window); that row does not count as an open claim.
   */
  reserveRoot: (name: string, opts?: { renameOfPrincipalId?: string; replacesClaimId?: string }) => Promise<RootReservation | null>;
  confirmRootInTx: (
    tx: Prisma.TransactionClient,
    reservation: RootReservation | null,
    input: { kind: 'user' | 'org'; principalId: string; renameOfPrincipalId?: string },
  ) => Promise<{ identityId: string | null }>;
  reportRoot: (db: PrismaClient, reservation: RootReservation | null) => Promise<void>;
  releaseRoot: (reservation: RootReservation | null) => Promise<void>;
  /**
   * Which server holds this principal's receipt, when it is not this one (amalit-server#8926): its id, address and state at the
   * registry. `null` on an island, when this server is the holder, and when the principal has no receipt.
   */
  rootHolderServer: (db: PrismaClient, principalId: string) => Promise<RootHolder | null>;
  registryFeedSilent: (db: PrismaClient | Prisma.TransactionClient) => Promise<boolean>;
  /**
   * The servers this account asked links to, with each one's address from the directory copy (`null` when the server is no longer in
   * it), ordered by id (amalit-server#8936). Read-only: no registry call. The server says only what it knows: it issued a link to each,
   * and does not know that the person used it.
   */
  accountLinkedServers: (db: PrismaClient | Prisma.TransactionClient, userId: string) => Promise<LinkedServer[]>;
  registryRowsWithoutSettings: (db: PrismaClient) => Promise<boolean>;

  /** QOJ / #838: platform returns only collision rows the requester may read. Read-only; no locks. */
  userMergeCollisions: (ctx: AuthRequest, sourceId: string, targetId: string) => Promise<UserMergeCollision[]>;
  /** QOJ / #838: proj counts unacknowledged alarm chains for the pair; no IDs, writes or locks. */
  userMergeOpenAlarmCount: (db: PrismaClient, sourceId: string, targetId: string) => Promise<number>;
  /**
   * Called with a handle already trimmed and lowercased, before `auth`'s own checks of it. Not in a transaction.
   * A filler that reserves the handle throws the refusal the caller should see; otherwise it returns.
   */
  refuseReservedHandle: (handle: string) => void;
  /**
   * The organizations `lookupUrn` (normalized for lookup) used to name. `findLive` receives candidate ids and applies
   * the caller's own liveness filter, so the filler never decides what the caller may see. Runs on the client it is
   * given, which may be the caller's transaction. Answers enough rows to tell one match from several.
   */
  organizationsOnceNamed: <T extends { id: string }>(
    db: Pick<PrismaClient, 'urnAlias'>,
    lookupUrn: string,
    findLive: (ids: string[]) => Promise<T[]>,
  ) => Promise<T[]>;

  // Deleting an owner: see the head of this file. Each runs in the caller's transaction `tx`.
  /** `db` is a client outside the transaction, for the fresh read the snapshot is compared with. Throws `AuthoritySnapshotStale`. */
  ownerLedgerSnapshotFresh: (tx: Prisma.TransactionClient, db: PrismaClient, owner: OwnerRef) => Promise<void>;
  /** Throws the refusal of the module that holds one of the memories; nothing has been written yet when it is asked. */
  beforePersonMemoriesErased: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  erasePersonOwnedData: (tx: Prisma.TransactionClient, userId: string) => Promise<AfterCommit>;
  releasePersonHoldsAndSessions: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  erasePersonConnections: (tx: Prisma.TransactionClient, userId: string) => Promise<AfterCommit>;
  erasePersonMemberships: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  /** amalit-server#6332: a count only, never a key, a value or a row id. Asked while `userId` still names the person, before the user row is scrubbed. */
  erasePersonChatbotValues: (tx: Prisma.TransactionClient, userId: string) => Promise<{ removed: number }>;
  deleteOwnerSecrets: (tx: Prisma.TransactionClient, ownerType: 'user' | 'org', ownerId: string) => Promise<void>;
  detachOwnerFromLedger: (tx: Prisma.TransactionClient, owner: OwnerRef) => Promise<void>;
  endPersonGrants: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  /** `deletedBy` is who the removed registrations are recorded as deleted by. */
  removeOrganizationChatTools: (tx: Prisma.TransactionClient, organizationId: string, deletedBy: string | null) => Promise<AfterCommit>;
  /** #8736: removes the links the module keeps to the memories the organization owns (for `platform`: the Agents' memory links). Asked after the organization's row is soft-deleted. */
  removeOrganizationAgentMemoryLinks: (tx: Prisma.TransactionClient, organizationId: string) => Promise<void>;

  // A member leaves an organization: see the head of this file. Runs in the caller's transaction `tx`.
  /**
   * `departure` is `left` when the acting person removed their own membership and `removed` when someone else, or a
   * caller that is no person, did. Asked only for a membership this transaction ended, never for one already ended.
   */
  endDepartedMemberGrants: (tx: Prisma.TransactionClient, organizationId: string, userId: string, departure: MemberDeparture) => Promise<void>;

  // A person's access is reduced: see the head of this file. Runs in the caller's transaction `tx`.
  /**
   * `organizationId` is the organization the person's role fell in, or `null` when a platform role was taken away, which
   * can matter in every organization. `db` is a client outside the transaction, for the fresh read a SERIALIZABLE
   * snapshot is compared with; a READ COMMITTED caller passes `null`, because each of its statements already reads fresh
   * and the outside read would take a second pooled connection for nothing. Throws `AuthoritySnapshotStale`.
   */
  personAccessReduced: (tx: Prisma.TransactionClient, db: PrismaClient | null, userId: string, organizationId: string | null) => Promise<void>;

  // A worker session's credential: see the head of this file.
  /** `db` is the request's own client and never a transaction: the filler stamps a credential it finds ended. A store fault is thrown, never answered as not live. */
  checkWorkerSessionCredential: (db: PrismaClient, raw: string) => Promise<WorkerSessionCredentialAnswer>;
  /**
   * #7701 item 2: the credential the token step accepted, judged again inside `tx` after the caller's authority anchors
   * are held (`liveTxContext`), so one that ended while the request waited on a lock commits nothing. With `lock`, every
   * row an end is decided by is taken `FOR SHARE`, as a presented user key's is; a read-only snapshot passes `false`. It WRITES NOTHING: a
   * stamp would roll back with the refusal, and the next presentation stamps it.
   */
  workerSessionCredentialLiveInTx: (tx: Prisma.TransactionClient, credentialId: string, lock: boolean) => Promise<boolean>;
}

const previewUnavailable = async (): Promise<never> => {
  throw new Error('Merge preview is unavailable because its owning module is not installed.');
};

/** A server an account asked a link to (amalit-server#8936): its id, and its address when it is still in the directory copy. */
export interface LinkedServer { id: string; url: string | null }

export const authNeeds = defineNeeds<AuthNeeds>('auth', {
  userMergeCollisions: { otherwise: previewUnavailable },
  userMergeOpenAlarmCount: { otherwise: previewUnavailable },
  refuseReservedHandle: { otherwise: () => {} },
  organizationsOnceNamed: { otherwise: async () => [] },
  ownerLedgerSnapshotFresh: { required: true },
  beforePersonMemoriesErased: { required: true },
  erasePersonOwnedData: { required: true },
  releasePersonHoldsAndSessions: { required: true },
  erasePersonConnections: { required: true },
  erasePersonMemberships: { required: true },
  erasePersonChatbotValues: { required: true },
  deleteOwnerSecrets: { required: true },
  detachOwnerFromLedger: { required: true },
  endPersonGrants: { required: true },
  removeOrganizationChatTools: { required: true },
  removeOrganizationAgentMemoryLinks: { required: true },
  endDepartedMemberGrants: { required: true },
  personAccessReduced: { required: true },
  checkWorkerSessionCredential: { required: true },
  workerSessionCredentialLiveInTx: { required: true },
  registryMode: { otherwise: () => 'island' },
  erasePersonRegistryRows: { required: true },
  registrySourceUnlinked: { otherwise: async () => false },
  reserveRoot: { otherwise: async () => null },
  confirmRootInTx: { otherwise: async () => ({ identityId: null }) },
  reportRoot: { otherwise: async () => {} },
  releaseRoot: { otherwise: async () => {} },
  rootHolderServer: { otherwise: async () => null },
  registryFeedSilent: { otherwise: async () => false },
  accountLinkedServers: { otherwise: async () => [] },
  registryRowsWithoutSettings: { otherwise: async () => false },
});
