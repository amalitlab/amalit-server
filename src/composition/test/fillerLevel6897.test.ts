/**
 * hadron-server#6897 (slice 33 of #6153): a test at the `core` level has no slot filled by a module above `core`.
 *
 * The test setup gives every test every module's fillers (the `all` level, the default). The auth+core CI lane sets
 * `AMALIT_TEST_FILLERS` and gets only what `auth` and `core` provide, plus the memory-only answers; a slot nothing
 * answers there stays empty and fails when read. This pins the level's choice and what each level registers, by calling
 * the registration functions themselves on emptied registers, so it holds whatever level the run was started at.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ownerRootHandlerNames } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { fillCoreForTests } from '../../modules/core/test/fill.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { fillMemoryOnlyForTests } from './fillMemoryOnly.js';
import { fillerLevelOf } from './fillerLevel.js';

const registers = [authNeeds, coreNeeds, dbClientNeeds];

/** The required slots of `auth`, `core` and the database client that no `core`-level filler answers yet (slice 35, #6899). */
const GAPS = [
  'auth.checkWorkerSessionCredential',
  'auth.deleteOwnerSecrets',
  'auth.detachOwnerFromLedger',
  'auth.endDepartedMemberGrants',
  'auth.endPersonGrants',
  'auth.erasePersonConnections',
  'auth.erasePersonMemberships',
  'auth.erasePersonOwnedData',
  'auth.ownerLedgerSnapshotFresh',
  'auth.personAccessReduced',
  'auth.releasePersonHoldsAndSessions',
  'auth.removeOrganizationChatTools',
  'auth.workerSessionCredentialLiveInTx',
  'core.agentListsTask',
  'core.beforeMemoryReconfigured',
  'core.beforeMemoryRemoved',
  'core.clientErrorMappings',
  'core.ownedNodeFamilies',
  'core.toolRefusal',
  'shared/db.refusalOfDatabaseError',
];

describe('#6897 the filler level of a test', () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    while (restores.length > 0) restores.pop()!();
  });
  const emptied = () => {
    for (const register of registers) restores.push(register.clearForTests());
  };
  const providersOf = () => new Set(registers.flatMap((register) => Object.values(register.providers()).flat()));

  it('keeps every module registered by default, and picks the core level by variable or by folder', () => {
    expect(fillerLevelOf(undefined, 'src/modules/core/lib/x.test.ts')).toBe('all');
    expect(fillerLevelOf('', 'src/modules/core/lib/x.test.ts')).toBe('all');
    expect(fillerLevelOf('all', 'src/modules/core/lib/x.test.ts')).toBe('all');
    expect(fillerLevelOf('core', 'src/modules/platform/lib/x.test.ts')).toBe('core');
    expect(fillerLevelOf('folder', '/work/hadron/src/modules/core/lib/x.test.ts')).toBe('core');
    expect(fillerLevelOf('folder', 'src/modules/auth/lib/x.test.ts')).toBe('core');
    expect(fillerLevelOf('folder', 'C:\\work\\src\\modules\\auth\\x.test.ts')).toBe('core');
    expect(fillerLevelOf('folder', 'src/modules/platform/lib/x.test.ts')).toBe('all');
    expect(fillerLevelOf('folder', 'src/composition/test/x.test.ts')).toBe('all');
    expect(fillerLevelOf('folder', 'src/modules/corex/lib/x.test.ts')).toBe('all');
    // The setup reads the path from `expect.getState().testPath` while the setup file runs. A `folder` run that finds none
    // there would give every test the `all` level and pass the lane without running it at the `core` level (#7661).
    expect(() => fillerLevelOf('folder', undefined)).toThrow(/testPath/);
    expect(() => fillerLevelOf('folder', '')).toThrow(/testPath/);
    expect(fillerLevelOf('all', undefined)).toBe('all');
    expect(fillerLevelOf('core', undefined)).toBe('core');
    expect(() => fillerLevelOf('cores', 'src/modules/core/x.test.ts')).toThrow(/AMALIT_TEST_FILLERS=cores/);
  });

  it('fills, at the core level, only what core provides and the memory-only answers', () => {
    emptied();
    fillCoreForTests();
    fillMemoryOnlyForTests();
    expect([...providersOf()].sort()).toEqual(['core', 'memory-only']);
    expect(authNeeds.providers().organizationsOnceNamed).toEqual(['core']);
    expect(authNeeds.providers().beforePersonMemoriesErased).toEqual(['core']);
    expect(dbClientNeeds.providers().authoredNodeFields).toEqual(['core']);
    expect(coreNeeds.providers().memoryAccessRules).toEqual(['memory-only']);
    expect(coreNeeds.providers().appRowActs).toEqual(['memory-only']);
  });

  it('leaves the required slots with no memory-only answer empty, and says which', () => {
    emptied();
    fillCoreForTests();
    fillMemoryOnlyForTests();
    expect(registers.flatMap((register) => register.unfilled()).sort()).toEqual(GAPS);
  });

  it('fills, from core\'s filler alone, none of the slots a module above core provides', () => {
    emptied();
    fillCoreForTests();
    expect(authNeeds.providers().refuseReservedHandle).toEqual([]);
    expect(coreNeeds.providers().beforeMemoryRemoved).toEqual([]);
    expect(dbClientNeeds.providers().refusalOfDatabaseError).toEqual([]);
  });

  it('core\'s filler is safe to call again: a provider and an owner-root handler replace their own earlier one', () => {
    emptied();
    fillCoreForTests();
    const providers = registers.map((register) => register.providers());
    const handlers = ownerRootHandlerNames();
    fillCoreForTests();
    expect(registers.map((register) => register.providers())).toEqual(providers);
    expect(ownerRootHandlerNames()).toEqual(handlers);
    expect(handlers.ownerRootRenamed).toContain('core');
    expect(handlers.usersMerged).toContain('core');
  });
});
