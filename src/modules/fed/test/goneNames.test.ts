/**
 * amalit-server#8938 (S14, item 1): the name of a deleted or merged-away account this server held is kept, and nothing
 * else about it. A reissue will present these names as `gone`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { deleteUserAccount } from '../../auth/controller/operations/deleteUser.js';
import { authNeeds } from '../../auth/needs.js';
import { orgMutations } from '../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { mergeUsers } from '../../auth/controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import { transportRateIdentity } from '../../auth/lib/rateLimit/identity.js';
import { beginUserMergeConsent } from '../../auth/lib/userMergeConsent.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';
import { joinRegistry } from './joinRegistry.js';
import { account, HERE } from './registryAccountFixture.js';

const realFetch = globalThis.fetch;
beforeEach(async () => { await cleanDb(db); fillFedSlots(); });
afterEach(() => { globalThis.fetch = realFetch; setRegistryClientForTests(null); vi.unstubAllEnvs(); fillFedSlots(); });

const join = async () => { globalThis.fetch = (await joinRegistry()).fetch; setRegistryClientForTests(null); };
const remove = (id: string) => deleteUserAccount(db, { targetUserId: id, actorUserId: id });
const goneNames = () => db.registryGoneName.findMany({ orderBy: { name: 'asc' } });
const names = async () => (await goneNames()).map((r) => r.name);
/** A receipt that names `name`, as far as this item reads one. */
const receiptNaming = (name: string) => `e30.${Buffer.from(JSON.stringify({ name })).toString('base64url')}.sig`;

async function withReceipt(handle: string, { holder = HERE, hops = [] as string[], receipt = receiptNaming(handle) } = {}) {
  const a = await account(handle, { identity: handle.length });
  // The fixture marks an account with an identity id suspended; these cases are not about suspension (#8929).
  await db.user.update({ where: { id: a.id }, data: { registrySuspendedAt: null } });
  await db.registryReceipt.create({ data: { principalId: a.principalId, receipt, hops, holderServer: holder } });
  return a;
}

describe('#8938 the names of deleted accounts', () => {
  it('deleting an account this server holds records its name, and nothing else', async () => {
    await join();
    const ana = await withReceipt('g8938-ana', { receipt: receiptNaming('g8938-ana-on-receipt') });
    await remove(ana.id);
    const rows = await goneNames();
    expect(rows).toEqual([{ name: 'g8938-ana-on-receipt', seeded: false, createdAt: expect.any(Date) }]);
  });

  it('deleting an account linked in from another holder records nothing', async () => {
    await join();
    const bo = await withReceipt('g8938-bo', { holder: 'us', hops: ['hop'] });
    await remove(bo.id);
    expect(await goneNames()).toEqual([]);
  });

  it('the name is recorded in the deletion transaction: a later failure leaves neither', async () => {
    await join();
    const fa = await withReceipt('g8938-fa');
    const real = authNeeds.use('erasePersonRegistryRows');
    authNeeds.provide('erasePersonRegistryRows', 'fed', async (...args) => {
      await real(...args);
      throw new Error('after the erase');
    });
    await expect(remove(fa.id)).rejects.toThrow('after the erase');
    expect(await db.registryReceipt.count({ where: { principalId: fa.principalId } })).toBe(1);
    expect(await goneNames()).toEqual([]);
  });

  it('with settings set, the holder id decides, whatever the hops say', async () => {
    await join();
    const foreign = await withReceipt('g8938-foreign-no-hops', { holder: 'us' });
    const own = await withReceipt('g8938-own-with-hops', { hops: ['hop'] });
    await remove(foreign.id);
    await remove(own.id);
    expect(await names()).toEqual(['g8938-own-with-hops']);
  });

  it('an account with no receipt records nothing', async () => {
    await join();
    const cy = await account('g8938-cy');
    await remove(cy.id);
    expect(await goneNames()).toEqual([]);
  });

  it('a receipt that cannot be read does not stop the deletion; the principal name is kept', async () => {
    await join();
    const di = await withReceipt('g8938-di', { receipt: 'not-a-token' });
    await remove(di.id);
    expect(await names()).toEqual(['g8938-di']);
  });

  it('#9757 (3) the name is kept in lower case, as `principals.name` stores it, whatever case the receipt gives', async () => {
    await join();
    const mo = await withReceipt('g9757-mo', { receipt: receiptNaming('G9757-Mo-On-Receipt') });
    await remove(mo.id);
    expect(await names()).toEqual(['g9757-mo-on-receipt']);
  });

  it('a name recorded before is left alone', async () => {
    await join();
    await db.registryGoneName.create({ data: { name: 'g8938-ed', seeded: true } });
    const ed = await withReceipt('g8938-ed');
    await remove(ed.id);
    expect(await goneNames()).toEqual([expect.objectContaining({ name: 'g8938-ed', seeded: true })]);
  });

  it('a server that lost its settings records a receipt with no hops and not one with hops', async () => {
    const held = await withReceipt('g8938-held');
    const linked = await withReceipt('g8938-linked-in', { holder: 'us', hops: ['hop'] });
    await remove(held.id);
    await remove(linked.id);
    expect(await names()).toEqual(['g8938-held']);
  });

  it("a merge records the source's name when this server held it, and not the target's", async () => {
    await join();
    const source = await withReceipt('g8938-source');
    const target = await withReceipt('g8938-target-kept');
    const admin = await db.user.create({ data: { id: generateId(), email: 'g8938-admin@x.test', roles: ['ADMIN'] } });
    const { proof } = await beginUserMergeConsent(db, source.id, target.id, admin.id,
      transportRateIdentity({ workerCredential: null, userId: admin.id }));
    const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: createHash('sha256').update(proof).digest('hex') } });
    for (const id of [source.id, target.id]) {
      await orgMutations.approveMergeUsersConsent({}, { proof, source: source.id, target: target.id },
        { workerCredential: null, db, userId: id, roles: ['READER'], login: { at: row.createdAt.getTime() + 1, method: 'email' } } as AuthRequest);
    }
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: admin.id, consentProof: proof });
    expect(await names()).toEqual(['g8938-source']);
  });

  it('a handle rename records nothing', async () => {
    await join();
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const user = await provisionEmailUser(db, 'g8938-rename@example.test');
    expect(await db.registryReceipt.count()).toBe(1);
    const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const ctx = { workerCredential: null, db, userId: user.id, roles: ['READER'] } as Context;
    await M.updateMyProfile({}, { handle: 'g8938-renamed' }, ctx);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('g8938-renamed');
    expect(await goneNames()).toEqual([]);
  });

  it('the migration seeds released user names since the first stored receipt, marked `seeded`', async () => {
    const sql = readFileSync(new URL('../../../../prisma/migrations/20261230010000_registry_gone_names/migration.sql', import.meta.url), 'utf8');
    // #9757 (5): the whole statement, so an edit to any clause of it (or a statement after it) fails here rather than running a cut.
    const seed = [
      'INSERT INTO "registry_gone_names" ("name", "seeded")',
      'SELECT p."name", true FROM "principals" p',
      'WHERE p."kind" = \'user\' AND p."status" = \'released\'',
      '  AND p."released_at" > (SELECT min(r."stored_at") FROM "registry_receipts" r)',
      'ON CONFLICT ("name") DO NOTHING;',
    ].join('\n');
    expect(sql.split(seed)).toHaveLength(2);
    expect(sql.slice(sql.indexOf(seed) + seed.length).trim()).toBe('');
    const released = (name: string, at: Date, kind = 'user') =>
      db.principal.create({ data: { name, kind, status: 'released', releasedAt: at } });
    await released('g8938-before', new Date('2020-01-01'));

    await db.$executeRawUnsafe(seed);
    expect(await goneNames()).toEqual([]); // no receipt stored yet: nothing to date from

    await withReceipt('g8938-first');
    await released('g8938-after', new Date(Date.now() + 60_000));
    await released('g8938-org', new Date(Date.now() + 60_000), 'org');
    await db.principal.create({ data: { name: 'g8938-active', kind: 'user', status: 'active', releasedAt: new Date(Date.now() + 60_000) } });
    await db.$executeRawUnsafe(seed);
    await db.$executeRawUnsafe(seed);
    expect(await goneNames()).toEqual([expect.objectContaining({ name: 'g8938-after', seeded: true })]);
  });
});
