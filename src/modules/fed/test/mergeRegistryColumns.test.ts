/**
 * amalit-server#8923 (S2b): what a merge does to the registry columns and rows, and the guard that keeps a connected
 * account from being merged away (QAMJ "unlinked", QAMK "refuse"). Here, not beside `mergeUsers`, because it needs
 * `fed`'s fillers.
 */
import { createHash } from 'node:crypto';
import { buildSchema } from 'graphql';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitForRowLockWaiter } from '../../../shared/test/rowLockWaiter.js';
import { orgMutations } from '../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { orgQueries } from '../../auth/api/graphql/schema/resolvers.query.org.js';
import { mergeUsers } from '../../auth/controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import { transportRateIdentity } from '../../auth/lib/rateLimit/identity.js';
import { beginUserMergeConsent } from '../../auth/lib/userMergeConsent.js';
import { authNeeds } from '../../auth/needs.js';
import { fillFedSlots } from '../fill.js';
import { erasePersonRegistryRows } from '../lib/erasePersonRegistryRows.js';
import { joinRegistry } from './joinRegistry.js';
import {
  account, CLEARED, HERE, linkTarget, openClaim, pendingLink, refusedLink, registryStateOf, type AccountState,
} from './registryAccountFixture.js';

const REFUSED = { extensions: { code: 'MERGE_SOURCE_LINKED' } };

// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });
beforeEach(async () => {
  await cleanDb(db);
  await joinRegistry();
  // The fixture gives every account with an id a registry suspension flag, to show the merge clears it. A server that blocks (the default,
  // amalit-server#8929) refuses to merge a suspended account, which mergeUsers.registrySuspended.test.ts pins; these cases are about the
  // columns, so the policy is `ignore` here.
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
});
afterEach(() => { vi.unstubAllEnvs(); fillFedSlots(); });

async function pair(sourceState: AccountState, targetState: AccountState = {}) {
  const admin = await db.user.create({ data: { handle: 'm8923-admin', roles: ['ADMIN'] } });
  const s = await account('m8923-src', sourceState);
  const t = await account('m8923-tgt', targetState);
  const { proof } = await beginUserMergeConsent(db, s.id, t.id, admin.id, transportRateIdentity({ workerCredential: null, userId: admin.id }));
  const where = { proofHash: createHash('sha256').update(proof).digest('hex') };
  const row = await db.userMergeConsent.findUniqueOrThrow({ where });
  for (const id of [s.id, t.id]) {
    await orgMutations.approveMergeUsersConsent({}, { proof, source: s.id, target: t.id },
      { workerCredential: null, db, userId: id, roles: ['READER'], login: { at: row.createdAt.getTime() + 1, method: 'email' } } as AuthRequest);
  }
  const execute = () => mergeUsers(db, { sourceUserId: s.id, targetUserId: t.id, actorUserId: admin.id, consentProof: proof });
  const blockers = async (): Promise<string[]> => {
    const preview = await (orgQueries as any).mergeUsersPreview({}, { input: { source: s.id, target: t.id, consentProof: proof } },
      { workerCredential: null, db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest);
    return preview.blockers.map((b: { code: string }) => b.code);
  };
  const nothingChanged = async (before: unknown) => {
    expect((await db.userMergeConsent.findUniqueOrThrow({ where })).consumedAt).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: s.id } })).deletedAt).toBeNull();
    expect(await registryStateOf(s)).toEqual(before);
  };
  const merged = async () => expect(await db.userMerge.count({ where: { sourceUserId: s.id, targetUserId: t.id } })).toBe(1);
  return { s, t, execute, blockers, nothingChanged, merged };
}

describe('#8923 a merge and the registry columns', () => {
  it("a merge that gives the target the source's address empties the target's stamp", async () => {
    const p = await pair({});
    await db.user.update({ where: { id: p.s.id }, data: { email: 'src8923@example.test' } });
    await db.user.update({ where: { id: p.t.id }, data: { emailCodeVerifiedAt: new Date() } });
    await p.execute();
    expect(await db.user.findUniqueOrThrow({ where: { id: p.t.id } }))
      .toMatchObject({ email: 'src8923@example.test', emailCodeVerifiedAt: null });
  });

  it("a merge whose target keeps its own address keeps the target's stamp", async () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    const p = await pair({});
    await db.user.update({ where: { id: p.t.id }, data: { email: 'tgt8923@example.test' } });
    await db.user.update({ where: { id: p.t.id }, data: { emailCodeVerifiedAt: at } });
    await p.execute();
    expect((await db.user.findUniqueOrThrow({ where: { id: p.t.id } })).emailCodeVerifiedAt).toEqual(at);
  });

  it('an unlinked source merges and loses its id, flag, stamp and rows; the target keeps its own', async () => {
    const p = await pair({ identity: 1, holder: HERE }, { identity: 2, holder: HERE });
    await db.user.update({ where: { id: p.s.id }, data: { emailCodeVerifiedAt: new Date() } });
    await refusedLink(p.s.id);
    await openClaim('claim-by-id', { identityId: p.s.identityId });
    await openClaim('claim-by-principal', { principalId: p.s.principalId });
    await openClaim('claim-by-previous', { previousPrincipalId: p.s.principalId });
    const targetBefore = await registryStateOf(p.t);
    expect(await p.blockers()).toEqual([]);
    await p.execute();
    await p.merged();
    expect(await registryStateOf(p.s)).toEqual(CLEARED);
    expect(await registryStateOf(p.t)).toEqual(targetBefore);
    expect(targetBefore).toMatchObject({ identityId: p.t.identityId, receipts: 1 });
  });

  it('an unlinked source merges into a target without an id, which gains none', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    await p.execute();
    expect(await registryStateOf(p.s)).toEqual(CLEARED);
    expect((await db.user.findUniqueOrThrow({ where: { id: p.t.id } })).identityId).toBeNull();
  });

  // The guard never lets a source with a pending link through, so the slot's own removal of one is pinned by the deletion.
  const LINKED: Array<[string, AccountState, (s: { id: string; identityId: string | null }) => Promise<unknown>]> = [
    ['has a link target', { identity: 1, holder: HERE }, (s) => linkTarget(s.id, 'us')],
    ['has a pending link', { identity: 1, holder: HERE }, (s) => pendingLink(s.identityId!)],
    ['holds a receipt from another server', { identity: 1, holder: 'us' }, async () => {}],
    ['has an id and no receipt', { identity: 1 }, async () => {}],
  ];
  for (const [what, state, connect] of LINKED) {
    for (const [targetKind, targetState] of [['with', { identity: 2, holder: HERE }], ['without', {}]] as const) {
      it(`the merge is refused when the source ${what} (target ${targetKind} an id): the preview shows it, nothing changes`, async () => {
        const p = await pair(state, targetState);
        await connect(p.s);
        const before = await registryStateOf(p.s);
        expect(await p.blockers()).toEqual(['MERGE_SOURCE_LINKED']);
        await expect(p.execute()).rejects.toMatchObject(REFUSED);
        await p.nothingChanged(before);
      });
    }
  }

  // #9595 (6): the code is returned for more than a link, and the message says so.
  it.each([
    ['holds a receipt from another server', { identity: 1, holder: 'us' }],
    ['has an id and no receipt', { identity: 1 }],
  ] as const)('MERGE_SOURCE_LINKED says what else it means when the source %s', async (_what, state) => {
    const p = await pair(state);
    const error = await p.execute().then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/connected to another server/);
    expect(error?.message).toMatch(/was asked to connect/);
    expect(error?.message).toMatch(/receipt/);
    expect(error?.message).toMatch(/settings/);
    expect((error as { extensions?: { code?: string } }).extensions?.code).toBe('MERGE_SOURCE_LINKED');
  });

  it('the SDL describes every case in which MERGE_SOURCE_LINKED is returned', () => {
    // #9666: the built schema's description of the field, not a slice of the source text; the sentence that names the code is read whole.
    const description = buildSchema(typeDefs).getMutationType()!.getFields().mergeUsers!.description!.replace(/\s+/g, ' ');
    const sentence = description.split(/(?<=\.) /).find((s) => s.includes('MERGE_SOURCE_LINKED'));
    expect(sentence).toBeDefined();
    expect(sentence).toMatch(/connected to another server/);
    expect(sentence).toMatch(/ever asked to connect/);
    expect(sentence).toMatch(/holds no receipt for the account/);
    expect(sentence).toMatch(/one from another server/);
    expect(sentence).toMatch(/registry settings are gone/);
  });

  it('a `registry_refused_links` row alone does not refuse the merge', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    await refusedLink(p.s.id);
    expect(await p.blockers()).toEqual([]);
    await p.execute();
    await p.merged();
  });

  it('a source without an id merges whatever its rows say', async () => {
    const p = await pair({}, { identity: 2, holder: HERE });
    await linkTarget(p.s.id, 'us');
    expect(await p.blockers()).toEqual([]);
    await p.execute();
    await p.merged();
  });

  it('a link target added after the preview refuses the merge at execution', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    expect(await p.blockers()).toEqual([]);
    await linkTarget(p.s.id, 'us');
    await expect(p.execute()).rejects.toMatchObject(REFUSED);
  });

  it('a link target committed while the merge waits for the account row still refuses it', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => { held = resolve; });
    // Holds the source's row as an insert of a link target does (its foreign key), then commits the row.
    const writer = db.$transaction(async (tx) => {
      await tx.registryLinkTarget.create({ data: { userId: p.s.id, serverId: 'us' } });
      held();
      await hold;
    }, { timeout: 20_000 });
    await isHeld;
    const merge = p.execute();
    const outcome = expect(merge).rejects.toMatchObject(REFUSED);
    await waitForRowLockWaiter(db);
    release();
    await writer;
    await outcome;
  });

  it("without `fed`'s answer, a merge of a source with an identity id is refused and nothing changes (the slot's default)", async () => {
    const p = await pair({ identity: 1, holder: HERE });
    const before = await registryStateOf(p.s);
    const restore = authNeeds.clearForTests();
    try {
      // Only `registrySourceUnlinked` is left empty: the erasure slot the merge also uses is filled again.
      authNeeds.provide('erasePersonRegistryRows', 'fed', erasePersonRegistryRows);
      await expect(p.execute()).rejects.toMatchObject(REFUSED);
    } finally {
      restore();
    }
    await p.nothingChanged(before);
  });

  // #9595 (7): a server that has not joined a registry has no receipt held here, so a source with an identity id (a leftover)
  // is shown as linked in the preview, as the merge refuses it.
  it('the preview of a server that has not joined shows a source with an identity id as linked', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    vi.unstubAllEnvs();
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    expect(await p.blockers()).toEqual(['MERGE_SOURCE_LINKED']);
  });

  // #9595 (7): the address is kept by the target as written; an address that differs only in case is another address.
  it("a target whose address differs from the source's only in case keeps its own address and its stamp", async () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    const p = await pair({});
    await db.user.update({ where: { id: p.s.id }, data: { email: 'case9595@example.test' } });
    await db.user.update({ where: { id: p.t.id }, data: { email: 'Case9595@example.test', emailCodeVerifiedAt: at } });
    await p.execute();
    expect(await db.user.findUniqueOrThrow({ where: { id: p.t.id } })).toMatchObject({ email: 'Case9595@example.test', emailCodeVerifiedAt: at });
    expect((await db.user.findUniqueOrThrow({ where: { id: p.s.id } })).email).toBeNull();
  });

  it('a server that lost its settings treats every receipt as held elsewhere', async () => {
    const p = await pair({ identity: 1, holder: HERE });
    vi.unstubAllEnvs();
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    await expect(p.execute()).rejects.toMatchObject(REFUSED);
  });

  // amalit-server#8929 with S2b's fixture shape (an account with an id, a receipt held here and the suspension flag): on the default policy the
  // server blocks, so the merge that the `ignore` cases above run is refused, the preview says so, and nothing moves.
  it('on the default policy the same unlinked, suspended source is refused: MERGE_ACCOUNT_SUSPENDED in the preview and at execution, nothing changed', async () => {
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block'); // the default, said out loud (not unstubbed: that would drop the registry settings joinRegistry stubbed)
    const p = await pair({ identity: 1, holder: HERE }, { identity: 2, holder: HERE });
    const before = await registryStateOf(p.s);
    expect(await p.blockers()).toEqual(['MERGE_ACCOUNT_SUSPENDED']);
    await expect(p.execute()).rejects.toMatchObject({ extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
    await p.nothingChanged(before);
  });
});
