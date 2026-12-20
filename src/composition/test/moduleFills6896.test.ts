/**
 * hadron-server#6896 (slice 32; Q1 as Braxton answered it, issue comment 7889626765): `core` fills its own slots from
 * its `fill.ts`, which its manifest re-exports and `hooks.ts` lists in `moduleFills`.
 *
 * - The list and the manifests stay in step: every manifest with a `fill` is in `moduleFills` under its name, with
 *   that same function, and nothing else is.
 * - The fill does not change the order of any register's providers. Read from emptied registers, not the live ones:
 *   the test setup fills first, and a name provided again keeps its place
 *   (`hrn:node:hadronmemory.com:hadron-server:findings:test-setup-fixes-the-order-of-several-fillers`). The expected
 *   value is main's at 342783bf, read the same way (every register emptied, then the composition's fills in order).
 * - `provideAuthNeeds()` and `provideDbClientNeeds()` still fill their whole register, for the tests that empty one
 *   and call them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fillRegisters, moduleFills, provideAuthNeeds, provideDbClientNeeds } from '../hooks.js';
import { moduleManifests } from '../modules.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { projNeeds } from '../../modules/proj/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';

const REGISTERS = [authNeeds, coreNeeds, platformNeeds, analyticsNeeds, projNeeds, dbClientNeeds];

/** Every register's providers by slot, in run order: main at 342783bf, read from emptied registers. */
const MAIN_PROVIDERS = {
  'auth': {
    userMergeCollisions: ['platform'],
    userMergeOpenAlarmCount: ['proj'],
    refuseReservedHandle: ['platform'],
    organizationsOnceNamed: ['core'],
    ownerLedgerSnapshotFresh: ['billing'],
    beforePersonMemoriesErased: ['core'],
    erasePersonOwnedData: ['platform'],
    releasePersonHoldsAndSessions: ['platform'],
    erasePersonConnections: ['platform'],
    erasePersonMemberships: ['platform'],
    deleteOwnerSecrets: ['platform'],
    detachOwnerFromLedger: ['billing'],
    endPersonGrants: ['platform'],
    removeOrganizationChatTools: ['platform'],
    endDepartedMemberGrants: ['platform'],
    personAccessReduced: ['platform'],
  },
  'core': {
    beforeMemoryRemoved: ['platform'],
    beforeMemoryReconfigured: ['platform'],
    ownedNodeFamilies: ['platform'],
    nodesUsed: ['analytics'],
    nodesMoved: ['tools/gh'],
    embeddingSpent: ['billing'],
    recordedCall: ['team'],
    urnKinds: ['platform', 'proj'],
    ownerKinds: ['platform'],
    sharedDataFields: ['platform'],
    memoryAccessRules: ['platform'],
    memoryEncryptedOnPromotion: ['platform'],
    memoryNodeEncrypted: ['platform'],
    memoryEncryptionHeldBack: ['platform'],
    beforeMemoryVisibilityChange: ['platform'],
    memoryVisibilityChanged: ['platform'],
    appRowActs: ['platform+proj'],
    memoryGitFields: ['tools/gh'],
    clientErrorMappings: ['composition'],
    toolRefusal: ['composition'],
    memoryInheritance: ['platform'],
    mergedPropertyKeys: ['platform'],
    taskCreateExtras: ['platform'],
    containerParents: ['chatbot'],
    agentListsTask: ['platform'],
    installTarget: ['platform'],
  },
  'platform': {
    runTools: ['composition'],
    usageActivity: ['analytics'],
    stopSignals: ['team'],
    workerResets: ['team'],
    launchGrants: ['team'],
    generatedTickers: ['team'],
    roleRepoAffinity: ['team'],
    workerTerminal: ['team'],
    teamHosts: ['team'],
    hostKeyUseReads: ['team'],
    postStamps: ['team'],
    actionAnswers: ['team'],
    pendingChecks: ['team'],
    hostKeys: ['team'],
  },
  'analytics': {
    requestCountsAsActivity: ['platform'],
  },
  'proj': {
    matcherTickSteps: ['team'],
    stallTickSteps: ['team'],
    stoppedAndHeld: ['team'],
  },
  'shared/db': {
    authoredNodeFields: ['core'],
    refusalOfDatabaseError: ['platform'],
  },
};

let restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores) restore();
  restores = [];
});
const emptied = (...registers: typeof REGISTERS) => { restores = registers.map((r) => r.clearForTests()); };

describe('#6896 moduleFills and the manifests', () => {
  it('lists exactly the manifests that fill, each with its own fill', () => {
    const filling = Object.entries(moduleManifests).filter(([, m]) => 'fill' in m && typeof m.fill === 'function');
    expect(Object.keys(moduleFills).sort()).toEqual(filling.map(([name]) => name).sort());
    for (const [name, m] of filling) expect(moduleFills[name]).toBe((m as { fill: () => void }).fill);
  });
});

describe('#6896 the fill keeps every register\'s providers and their order', () => {
  it('fills every register from empty exactly as main did', () => {
    emptied(...REGISTERS);
    fillRegisters();
    expect(Object.fromEntries(REGISTERS.map((r) => [r.module, r.providers()]))).toEqual(MAIN_PROVIDERS);
  });

  it('provideAuthNeeds() alone fills the whole auth register, core\'s slots included', () => {
    emptied(authNeeds);
    provideAuthNeeds();
    expect(authNeeds.providers()).toEqual(MAIN_PROVIDERS.auth);
    expect(authNeeds.unfilled()).toEqual([]);
  });

  it('provideDbClientNeeds() alone fills the whole database client register, core\'s slot included', () => {
    emptied(dbClientNeeds);
    provideDbClientNeeds();
    expect(dbClientNeeds.providers()).toEqual(MAIN_PROVIDERS['shared/db']);
    expect(dbClientNeeds.unfilled()).toEqual([]);
  });
});
