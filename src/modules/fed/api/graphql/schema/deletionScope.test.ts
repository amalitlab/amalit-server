/**
 * amalit-server#8936 (S11): `accountDeletionScope` answers the signed-in person about their own account, with the servers it asked links to
 * as a page; on an island `thisServerOnly` is false and the list is empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { provisionEmailUser } from '../../../../auth/auth/userProvision.js';
import { setRegistryClientForTests } from '../../../lib/registryClient.js';
import { refreshDirectory } from '../../../lib/directoryCopy.js';
import { fillFedSlots } from '../../../fill.js';

const realFetch = globalThis.fetch;
type Fn = (...a: unknown[]) => Promise<any>;
const Q = resolvers.Query as unknown as Record<string, Fn>;
const T = resolvers as unknown as Record<string, Record<string, Fn>>;
let userId: string, otherId: string;
const ctx = (id: string | null): Context => ({ workerCredential: null, db, userId: id, roles: ['READER'] }) as unknown as Context;

beforeEach(async () => {
  await cleanDb(db);
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'a', url: 'https://a.example.test' });
  for (let i = 0; i < 25; i++) await fake.addServer({ id: `s${String(i).padStart(2, '0')}`, url: `https://s${i}.example.test` });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'a');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  userId = (await provisionEmailUser(db, 'pat@example.test')).id;
  otherId = (await provisionEmailUser(db, 'quinn@example.test')).id;
  await refreshDirectory(db);
  for (let i = 0; i < 25; i++) await db.registryLinkTarget.create({ data: { userId, serverId: `s${String(i).padStart(2, '0')}` } });
  await db.registryLinkTarget.create({ data: { userId: otherId, serverId: 'theirs' } });
});
afterEach(() => { globalThis.fetch = realFetch; vi.unstubAllEnvs(); setRegistryClientForTests(null); fillFedSlots(); });

describe('#8936 accountDeletionScope', () => {
  it('answers for the signed-in person only, as a page', async () => {
    const scope = await Q.accountDeletionScope!(null, {}, ctx(userId));
    expect(scope.thisServerOnly).toBe(true);
    const page = await T.AccountDeletionScope!.linkedServers!(scope, {});
    expect(page.total).toBe(25);
    expect(page.items).toHaveLength(20);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]).toEqual({ id: 's00', url: 'https://s0.example.test' });
    const rest = await T.AccountDeletionScope!.linkedServers!(scope, { offset: 20 });
    expect(rest.items.map((s: { id: string }) => s.id)).toEqual(['s20', 's21', 's22', 's23', 's24']);
    expect(rest.hasMore).toBe(false);
    const all = [...page.items, ...rest.items].map((s: { id: string }) => s.id);
    expect(all).not.toContain('theirs');
  });

  it('a server no longer in the directory has a null address', async () => {
    await db.registryLinkTarget.create({ data: { userId: otherId, serverId: 'zz' } });
    const scope = await Q.accountDeletionScope!(null, {}, ctx(otherId));
    const page = await T.AccountDeletionScope!.linkedServers!(scope, {});
    expect(page.items).toEqual([{ id: 'theirs', url: null }, { id: 'zz', url: null }]);
  });

  it('refuses a caller who is not signed in', async () => {
    await expect(Q.accountDeletionScope!(null, {}, ctx(null))).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
  });

  it('one definition of registry mode: the resolver follows the registryMode slot, as the deletion, the page and the job do (#10119)', async () => {
    const { authNeeds } = await import('../../../../auth/needs.js');
    authNeeds.provide('registryMode', 'fed', () => 'island');
    const scope = await Q.accountDeletionScope!(null, {}, ctx(userId));
    expect(scope).toEqual({ thisServerOnly: false, servers: [] });
  });

  it('on an island it is thisServerOnly false with an empty list', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    const scope = await Q.accountDeletionScope!(null, {}, ctx(userId));
    expect(scope.thisServerOnly).toBe(false);
    expect(await T.AccountDeletionScope!.linkedServers!(scope, {})).toEqual({ items: [], total: 0, hasMore: false });
  });
});
