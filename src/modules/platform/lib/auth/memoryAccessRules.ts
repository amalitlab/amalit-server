/**
 * #6153: `platform`'s record of the access rules `core`'s memory gate asks (`core/needs.ts`, "Who may read or write a
 * memory"). Each rule states its key (kind, operations, effect) here, and each of its answers loads the module that holds
 * the body when it is first asked: the bodies are `platform`'s existing functions, unchanged, so a rule answers exactly
 * what the direct call answered, with the client `core` hands over.
 *
 * This file imports two values at load, the answers the gate needs at once: `mayBeOwnAppMemory` (#6153 S5) and
 * `createSystemMemoryGrantBatch` (S6, the memo of a list's system records, from a file that imports only types), and
 * otherwise only types, so registering the record (the composition, and the test setup that stands in for it) loads
 * `appOwnMemory.ts` and `systemMemoryGrantBatch.ts` and none of `platform`'s other modules, and a test's `vi.mock` of a
 * module another body uses still applies when the body is loaded.
 */
import { credentialAppId } from '../../../auth/lib/auth/runPrincipal.js';
import type { MemoryAccessRules, SystemRecordMemo } from '../../../core/needs.js';
import { mayBeOwnAppMemory } from '../appOwnMemory.js';
import { createSystemMemoryGrantBatch, type SystemMemoryGrantBatch } from './systemMemoryGrantBatch.js';

const definitions = () => import('./managedSystemMemory.js');
const strictOwner = () => import('./strictOwnerHold.js');
const memberHolding = () => import('./memberHoldingLicensed.js');
const installAudience = () => import('./installMemory.js');
// The one body outside `lib/`: the fenced audience and the write-authority locks live beside the install memory's write
// door in `api/graphql/schema/installMemory.ts`, because most of them take the GraphQL request context and they are
// the locks that door itself takes; they were not moved for the register (#6153 keeps each body where it was). Loaded
// on the call like the others, so this file still loads no value at start.
const installFence = () => import('../../api/graphql/schema/installMemory.js');
const appIdFold = () => import('./appIdFold.js');
const participation = () => import('./appParticipation.js');
const workingMemory = () => import('./workingMemoryReach.js');
const appMemberRecord = () => import('./appIdMemberRecord.js');
const keyListing = () => import('./appKeyListing.js');
const boundSession = () => import('./boundSessionReach.js');
const credentialReach = () => import('./sessionCredentialReach.js');
const sessionScope = () => import('./sessionScopedMemoryIds.js');
const readGrants = () => import('../grants/readGrant.js');
const writeGrants = () => import('../grants/writeGrant.js');
const ownAppMemory = () => import('../appOwnMemory.js');
const personalKey = () => import('./personalAppKeyRead.js');
const systemRead = () => import('./systemMemoryRead.js');
const grantReach = () => import('../grants/grantReachesMemory.js');

export const platformMemoryAccessRules: MemoryAccessRules = {
  definitionManagers: {
    kind: 'system-row',
    operation: ['write', 'read', 'record'],
    effect: 'widens',
    manages: async ({ db, caller, memoryId }) => (await definitions()).canManageAgentSystemMemory(db, caller, memoryId),
    managed: async ({ db, userId, onlyMemoryId, restrictToOrgId, memberships }) =>
      (await definitions()).getManagedSystemMemoryIds(db, userId, onlyMemoryId, restrictToOrgId, memberships),
    // The slot's name says what is asked; `liveAgentDefinitionIds` (managedSystemMemory.ts) is the platform query that answers it.
    liveAgentDefinitionMemoryIds: async ({ db, memoryIds }) => (await definitions()).liveAgentDefinitionIds(db, memoryIds),
  },
  strictOwnerHold: {
    kind: 'strict-owner-row',
    operation: ['read', 'write'],
    effect: 'narrows',
    legacyRowHeld: async ({ db, callAppId, userMemoryOfAgentId }) => (await strictOwner()).legacyRowHeld(db, callAppId, userMemoryOfAgentId),
    ownerHolds: async ({ db, userId, userMemoryOfAgentId }) => (await strictOwner()).ownerHolds(db, userId, userMemoryOfAgentId),
    batch: async ({ db, appId, userId, rows }) => (await strictOwner()).strictOwnerHoldBatch(db, appId, userId, rows),
  },
  memberHolding: {
    kind: 'member-holding-row',
    operation: ['read', 'write'],
    // The licence stands in for the per-Agent hold: a yes admits the holding's owner, a no refuses (cor:acl:020).
    effect: 'replaces',
    licensed: async ({ db, appId, userId }) => (await memberHolding()).memberHoldingLicensed(db, appId, userId),
  },
  installedRow: {
    kind: 'installed-row',
    operation: ['read', 'write', 'delete', 'list'],
    effect: 'replaces',
    audience: async ({ db, caller, row }) => (await installAudience()).installMemoryAudience(db, caller, row),
    fencedAudience: async ({ ctx, row }) => (await installFence()).fencedInstallAudience(ctx, row),
    readable: async ({ db, caller, onlyIds }) => (await installAudience()).readableInstallMemoryIds(db, caller, onlyIds),
    listable: async ({ db, caller }) => (await installAudience()).listableInstallMemoryIds(db, caller),
  },
  appIdReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller }) => (await appIdFold()).getPrincipalAppMemoryAccess(db, caller),
    participatingAppIds: async ({ db, caller }) => {
      const ids = await (await participation()).participantAppIds(db, caller, { includeMemberships: true });
      const scopedTo = credentialAppId(caller); // hadron-internal#287
      return scopedTo ? ids.filter((id) => id === scopedTo) : ids;
    },
    keyListing: async ({ db, appId, include }) => (await keyListing()).appKeyListing(db, appId, include),
  },
  workingMemoryReach: {
    kind: 'app-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller, onlyIds }) => (await workingMemory()).getWorkerMemoryAccess(db, caller, onlyIds),
    managesRecord: async ({ db, caller, memoryId, organizationId }) =>
      (await workingMemory()).orgManagerSeesWorkerRecord(db, caller, memoryId, organizationId),
  },
  personOwnedAppIdMembers: {
    kind: 'app-row',
    operation: ['read', 'write'],
    effect: 'widens',
    // `hold` absent is the read gate's call, which passed no options; present, the write gate's `{ hold: true }`.
    isMember: async ({ db, caller, row, hold }) =>
      (await participation()).isUserOwnedTeamSpaceMember(db, caller, row, hold === undefined ? undefined : { hold }),
    members: async ({ db, caller, rows }) => (await participation()).userOwnedTeamSpaceIdsForMember(db, caller, rows),
  },
  appIdMemberRecord: {
    kind: 'any-row',
    operation: ['record'],
    effect: 'widens',
    memberApp: async ({ db, userId, appId }) => (await appMemberRecord()).appMemberRowApp(db, userId, appId),
  },
  boundSessionReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'replaces',
    ids: async ({ db, appId, sessionId, caller }) => (await sessionScope()).sessionScopedMemoryIds(db, appId, sessionId, caller),
    reach: async ({ db, appId, sessionId, caller }) => (await boundSession()).boundSessionAccess(db, appId, sessionId, caller),
    writes: async ({ db, appId, sessionId, caller, memoryId }) => (await boundSession()).boundSessionWrites(db, appId, sessionId, caller, memoryId),
  },
  sessionCredentialReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'narrows',
    appliesTo: (caller) => !!caller.workerCredential?.id,
    allows: async ({ db, caller, memoryIds, operation }) =>
      // Asked only where appliesTo says yes; a caller with no credential id here reaches nothing (fails closed).
      caller.workerCredential?.id
        ? (await credentialReach()).sessionCredentialAllows(db, caller.workerCredential.id, memoryIds, operation)
        : new Set<string>(),
    appsReached: async ({ db, caller, apps }) =>
      // hadron-internal#202: as `allows`, a caller with no credential id here reaches no App (fails closed).
      caller.workerCredential?.id
        ? new Set((await (await credentialReach()).sessionCredentialAppsReached(db, caller.workerCredential.id, apps)).map((app) => app.id))
        : new Set<string>(),
    agentsReached: async ({ db, caller, agents }) =>
      // hadron-internal#203: as `allows`, a caller with no credential id here reaches no Agent (fails closed).
      caller.workerCredential?.id
        ? new Set((await (await credentialReach()).sessionCredentialAgentsReached(db, caller.workerCredential.id, agents)).map((agent) => agent.id))
        : new Set<string>(),
    organizationReached: async ({ db, caller }) =>
      // hadron-internal#213: as `allows`, a caller with no credential id here reaches no organization (fails closed).
      caller.workerCredential?.id ? (await credentialReach()).sessionCredentialOrganizationId(db, caller.workerCredential.id) : null,
  },
  readGrantReach: {
    kind: 'any-row',
    operation: ['read', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller, onlyIds }) => (await readGrants()).grantReadReachFor(db, caller, onlyIds),
    reachDetail: async ({ db, caller, onlyIds }) => (await readGrants()).grantReadReachDetailFor(db, caller, onlyIds),
    reachesAnyone: async ({ db, memoryId, organizationId }) => (await grantReach()).grantReachesTarget(db, memoryId, organizationId),
  },
  runWriteGrant: {
    kind: 'any-row',
    operation: ['write'],
    effect: 'widens',
    admits: async ({ db, caller, memoryId, destination }) => (await writeGrants()).userlessRunHoldsMemoryWriteGrant(db, caller, memoryId, destination),
  },
  ownAppIdMemory: {
    kind: 'app-row',
    operation: ['read', 'list'],
    effect: 'widens',
    mayBe: (caller, row) => mayBeOwnAppMemory(caller, row),
    reach: async ({ db, caller, onlyIds }) => (await ownAppMemory()).ownAppMemoryIds(db, caller, onlyIds),
  },
  personalKeyReach: {
    kind: 'strict-owner-row',
    operation: ['read', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller, onlyId }) => (await personalKey()).personalAppKeyReadIds(db, caller, onlyId),
  },
  // `core` reads only whether any grant is found (`length > 0`); the grants themselves stay here. The memo is the #1813
  // batch, bound to the caller object it was built from (`systemMemoryReadGrants` throws for another).
  systemRecordAudience: {
    kind: 'system-row',
    operation: ['record'],
    effect: 'replaces',
    opens: async ({ db, caller, memoryId, memo }) =>
      (await (await systemRead()).systemMemoryReadGrants(db, caller, memoryId, memo as SystemMemoryGrantBatch | undefined)).length > 0,
    batch: ({ caller }) => createSystemMemoryGrantBatch(caller) as unknown as SystemRecordMemo,
  },
  writeAuthorityLocks: {
    first: async ({ tx, ctx, memoryId }) => (await installFence()).lockInstallAuthorityFirst(tx, ctx, memoryId),
    allFirst: async ({ tx, ctx, memoryIds }) => (await installFence()).lockInstallAuthoritiesFirst(tx, ctx, memoryIds),
    definition: async ({ tx, actorUserId, memoryId }) => {
      await (await definitions()).lockAgentDefinitionAuthority(tx, actorUserId, memoryId);
    },
    anchors: async ({ db, caller, memoryId }) => (await installFence()).memoryAuthorityAnchors(db, caller, memoryId),
  },
};

/** The slot's filler: the record, at once. */
export const platformAccessRules = (): MemoryAccessRules => platformMemoryAccessRules;
