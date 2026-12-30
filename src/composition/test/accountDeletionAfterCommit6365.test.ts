/**
 * #6365 (hrn:node:hadronmemory.com:specs:cor:aut:020:03, cor:int:030:03): what an erasure or an organization deletion
 * leaves for after its commit never fails it. A callback that throws, or whose promise rejects, leaves the deletion
 * committed, the call answering success, and every later callback run, in the order `auth` states.
 *
 * Also the exact set of slots of `auth` and the module that fills each (the earlier assertion matched a subset), and the
 * refusal to re-record the deletion's statement order on a CI machine.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { deleteUserAccount } from '../../modules/auth/controller/operations/deleteUser.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { recordingRequested } from '../../modules/auth/test/deletionRecording.js';
import { provideAuthNeeds } from '../hooks.js';

let ana: string;
let org: string;
let restoreFillers: Array<() => void> = [];

/** Put `wrap(real)` in the place of a slot's filler, under the module the composition names for it. */
function replace(slot: 'erasePersonConnections' | 'removeOrganizationChatTools' | 'erasePersonOwnedData', provider: string, wrap: (real: (...a: unknown[]) => Promise<unknown>) => (...a: unknown[]) => Promise<unknown>) {
  const real = authNeeds.use(slot) as unknown as (...a: unknown[]) => Promise<unknown>;
  authNeeds.provide(slot, provider, wrap(real) as never);
}

beforeEach(async () => {
  await cleanDb(db);
  ana = (await db.user.create({ data: { handle: 'ana-ac6365', email: 'ana-ac6365@example.test', roles: [] } })).id;
  org = (await db.organization.create({ data: { id: generateId(), name: 'solo-ac6365', urn: 'solo-ac6365.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org, userId: ana, role: 'OWNER' } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); for (const r of restoreFillers) r(); restoreFillers = []; provideAuthNeeds(); });

describe('a callback left for after the commit never fails the deletion', () => {
  const failures: Array<[string, () => unknown]> = [
    ['throws', () => { throw new Error('boom'); }],
    ['rejects', (() => Promise.reject(new Error('boom'))) as never],
  ];

  it.each(failures)('account deletion: the first callback %s; the deletion stays committed, the call answers, the later ones run', async (_, fail) => {
    const started: string[] = [];
    replace('erasePersonConnections', 'platform', (real) => async (...args) => { const after = await real(...args) as () => void; return () => { started.push('connections'); after(); return fail() as void; }; });
    replace('removeOrganizationChatTools', 'platform', (real) => async (...args) => { const after = await real(...args) as () => void; return () => { started.push('organization'); after(); }; });
    replace('erasePersonOwnedData', 'platform', (real) => async (...args) => { const after = await real(...args) as () => void; return () => { started.push('ownedData'); after(); }; });
    await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).resolves.not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(['connections', 'organization', 'ownedData']);
    expect((await db.user.findUniqueOrThrow({ where: { id: ana } })).deletedAt).not.toBeNull();
    expect((await db.organization.findUniqueOrThrow({ where: { id: org } })).deletedAt).not.toBeNull();
  });

  it('a failing organization step is logged under that organization\'s id, and the error text stays out of the log', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    replace('removeOrganizationChatTools', 'platform', () => async () => () => { throw new Error('token=SECRET'); });
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    const mine = logged.filter((line) => line.includes('[after-commit]'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain(`deleteUser user=${ana}: organization ${org} failed`);
    expect(logged.join('\n')).not.toContain('SECRET');
  });

  it.each(failures)('deleteOrganization: its callback %s; the organization stays deleted and the mutation answers true', async (_, fail) => {
    replace('removeOrganizationChatTools', 'platform', (real) => async (...args) => { const after = await real(...args) as () => void; return () => { after(); return fail() as void; }; });
    const admin = await db.user.create({ data: { handle: 'admin-ac6365', email: 'admin-ac6365@example.test', roles: ['ADMIN'] } });
    const ctx: Context = { workerCredential: null, db, userId: admin.id, roles: ['ADMIN'] };
    await expect(resolvers.Mutation.deleteOrganization({}, { ref: org }, ctx)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org } })).deletedAt).not.toBeNull();
  });
});

describe('the full server\'s purge of the erased person\'s file objects (#8311)', () => {
  it('runs after the commit, and a purge that rejects is logged, never unhandled, and leaves the erasure committed', async () => {
    const own = await db.memory.create({ data: { class: 'private', userId: ana, ownerUserId: ana, name: 'Files', urn: 'ana-ac6365:files' } });
    const storageKey = `erase8311/${own.id}/file.txt`;
    await db.asset.create({ data: { memoryId: own.id, filename: 'file.txt', mimeType: 'text/plain', sizeBytes: 1, storageKey } });
    // The purge catches every object delete; its own audit line is what can reject it. Make that throw.
    const audited: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.includes('"eventType":"asset"')) { audited.push(line); throw new Error('audit sink down'); }
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });

    await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).resolves.not.toThrow();
    await vi.waitFor(() => expect(errors.filter((line) => line.includes('purge of the erased person'))).toHaveLength(1));

    expect(audited.some((line) => line.includes(storageKey) || line.includes(`deleteUserAccount(${ana})`))).toBe(true);
    expect(await db.memory.count({ where: { id: own.id } })).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: ana } })).deletedAt).not.toBeNull();
    expect(errors.join('\n')).not.toContain('audit sink down');
  });
});

/** Every non-test source file under `dir` that contains `needle`. */
function sourcesWith(dir: string, needle: RegExp): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'generated') found.push(...sourcesWith(path, needle)); continue; }
    if (!entry.name.endsWith('.ts') || /\.test\.ts$/.test(entry.name)) continue;
    if (needle.test(readFileSync(path, 'utf8'))) found.push(path);
  }
  return found.sort();
}

describe('who may start an `AfterCommit`', () => {
  it('only deleteUser and deleteOrganization hold one, and both start it through runAfterCommit', () => {
    const src = join(process.cwd(), 'src');
    // Whoever asks for one: the three slots that return it, and the organization cascade that passes one on.
    const askers = sourcesWith(src, /use\('(erasePersonOwnedData|erasePersonConnections|removeOrganizationChatTools)'\)|softDeleteOrganizationCore\(/);
    const rel = (paths: string[]) => paths.map((p) => p.slice(src.length + 1));
    expect(rel(askers)).toEqual([
      'modules/auth/api/graphql/schema/resolvers.mutation.org.ts',
      'modules/auth/controller/operations/deleteUser.ts',
      'modules/auth/controller/operations/softDeleteOrganization.ts',
    ]);
    // softDeleteOrganizationCore only returns it; the two callers start it.
    for (const file of ['modules/auth/api/graphql/schema/resolvers.mutation.org.ts', 'modules/auth/controller/operations/deleteUser.ts']) {
      expect(readFileSync(join(src, file), 'utf8'), file).toMatch(/runAfterCommit\(/);
    }
  });
});

describe('the slots of `auth`', () => {
  it('are exactly these, each filled by one named module', () => {
    expect(authNeeds.providers()).toEqual({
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
      erasePersonChatbotValues: ['platform'],
      deleteOwnerSecrets: ['platform'],
      detachOwnerFromLedger: ['billing'],
      endPersonGrants: ['platform'],
      removeOrganizationChatTools: ['platform'],
      removeOrganizationAgentMemoryLinks: ['platform'],
      endDepartedMemberGrants: ['platform'],
      personAccessReduced: ['platform'],
      checkWorkerSessionCredential: ['platform'],
      workerSessionCredentialLiveInTx: ['platform'],
      registryMode: ['fed'],
      erasePersonRegistryRows: ['fed'],
      registrySourceUnlinked: ['fed'],
      reserveRoot: ['fed'],
      confirmRootInTx: ['fed'],
      reportRoot: ['fed'],
      releaseRoot: ['fed'],
      rootHolderServer: ['fed'],
      registryFeedSilent: ['fed'],
      registryRowsWithoutSettings: ['fed'],
      accountLinkedServers: ['fed'],
    });
  });
});

describe('re-recording the deletion\'s statement order', () => {
  it('is refused on a CI machine, and allowed elsewhere', () => {
    expect(recordingRequested({ AMALIT_RECORD_DELETION_ORDER: '1' })).toBe(true);
    expect(recordingRequested({})).toBe(false);
    expect(recordingRequested({ CI: 'true' })).toBe(false);
    expect(() => recordingRequested({ AMALIT_RECORD_DELETION_ORDER: '1', CI: 'true' })).toThrow(/CI/);
    expect(() => recordingRequested({ AMALIT_RECORD_DELETION_ORDER: '1', CI: '1' })).toThrow(/CI/);
  });
});
