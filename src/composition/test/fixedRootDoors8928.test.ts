/**
 * amalit-server#8928 (S12 pin, no behaviour change): `ama` is refused at the doors, by `@amalit/urn-lib-js` and behind it the
 * pool, in both modes, and in registry mode before any registry call. Lives in `composition`: it runs the GraphQL resolvers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  globalThis.fetch = fake.fetch;
  for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
  setRegistryClientForTests(null);
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const MODES = [
  { mode: 'island', enter: async () => {} },
  {
    mode: 'registry',
    enter: async () => {
      const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
      vi.stubEnv('REGISTRY_URL', fake.url);
      vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
      vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
      setRegistryClientForTests(null);
      fillFedSlots();
    },
  },
] as const;

// `@amalit/urn-lib-js` refuses the word as reserved, before any write or registry call.
const EXPECTED_REFUSAL = { name: 'UrnParseError', code: null, reservedWord: true };
const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const failureOf = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return e as Error & { extensions?: Record<string, unknown> }; } return null; };
/** What a refusal is, so that only the validation refusal passes, not some other error on the way. */
const kindOf = (err: (Error & { extensions?: Record<string, unknown> }) | null) =>
  err && { name: err.constructor.name, code: err.extensions?.code ?? null, reservedWord: /reserved/i.test(err.message) };

describe.each(MODES)('#8928 `ama` at the doors: $mode', ({ mode, enter }) => {
  beforeEach(async () => {
    await enter();
    expect(authNeeds.use('registryMode')()).toBe(mode);
  });

  it('createOrganization with the slug `ama` is refused, creates nothing, and calls no registry', async () => {
    const owner = await db.user.create({ data: { id: generateId(), handle: 'owner8928', roles: ['READER'] } });
    // The control: the same caller and context create an ordinary org.
    await resolvers.Mutation.createOrganization({}, { name: 'Fine', urn: 'fine8928.test' }, ctxFor(owner.id));
    expect(await db.organization.count({ where: { urn: 'fine8928.test' } })).toBe(1);
    expect(kindOf(await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'Ama', urn: 'ama' }, ctxFor(owner.id)))))
      .toEqual(EXPECTED_REFUSAL);
    expect(await db.organization.count({ where: { urn: 'ama' } })).toBe(0);
    expect(await db.principal.count({ where: { name: 'ama' } })).toBe(0);
    expect(fake.calls()).toEqual([]);
  });

  it('a handle change to `ama` is refused, keeps the handle, and calls no registry', async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: 'holder8928', roles: ['READER'] } });
    expect(kindOf(await failureOf(() => resolvers.Mutation.updateMyProfile({}, { handle: 'ama' }, ctxFor(user.id))))).toEqual(EXPECTED_REFUSAL);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('holder8928');
    // The control: the same caller and context change the handle to an ordinary one.
    await resolvers.Mutation.updateMyProfile({}, { handle: 'fine8928' }, ctxFor(user.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('fine8928');
    expect(await db.principal.count({ where: { name: 'ama' } })).toBe(0);
    expect(fake.calls()).toEqual([]);
  });
});
