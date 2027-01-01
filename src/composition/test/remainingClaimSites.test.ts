/**
 * amalit-server#8925 (S3c) — the six remaining user mint sites claim their name at the registry: `ensureUserHandle` (common and rare
 * path), `createAppUser`, `mintServiceUser`, `startAgentSession` (an implicit end user) and `linkMemoryToUser`. In composition because
 * the sites sit in four modules; the registry is the shared fake. Written first, seen red, then the sites moved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import { ensureUserHandle } from '../../modules/auth/lib/userHandle.js';
import { BootstrapTokenError, mintServiceUser } from '../../modules/auth/admin/mint-bootstrap-token.js';
import { RegistryUnavailable } from '../../modules/auth/lib/registry/registryUnavailable.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';

const M = resolvers.Mutation as any;
const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let key: Context;
let appId: string;
let agentId: string;

const settings = (f: FakeRegistry, join: boolean, keyring: string) => {
  vi.stubEnv('REGISTRY_URL', join ? f.url : '');
  vi.stubEnv('REGISTRY_SERVER_ID', join ? 'eu' : '');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', join ? keyring : '');
};

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  settings(fake, true, JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  const org = await db.organization.create({ data: { id: generateId(), name: 'rcs8925', urn: `rcs8925-${generateId().slice(-6)}` } });
  const { app, appKey } = await createDbAppWithKey(db, 'rcs-app', org.id);
  appId = app.id;
  const agent = await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${org.urn}:a`, organizationId: org.id, visibility: 'PUBLIC' } });
  agentId = agent.id;
  await createDbAppAgent(db, app.id, agent.id);
  await db.app.update({ where: { id: appId }, data: { createUserPermission: 'IMPLICIT' } });
  key = { workerCredential: null, db, appId, appKeyId: appKey.id, roles: [] } as Context;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const nameCalls = () => fake.calls().filter((c) => c.path.startsWith('/v1/names/')).map((c) => c.path.replace('/v1/names/', ''));
const registryCalls = () => fake.calls().length;
const down = () => fake.setDown(true);

/** The new user's claim as the registry and the database show it. */
async function expectClaimed(userId: string) {
  const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
  expect(fake.nameState(row.handle!)).toBe('active');
  expect(row.identityId).toBeTruthy();
  expect(row.principalId).toBeTruthy();
  expect(await db.registryReceipt.count({ where: { principalId: row.principalId! } })).toBe(1);
  expect(await db.registryClaim.count()).toBe(0);
  return row;
}
const noRows = async (before: { users: number; principals: number }) => {
  expect(await db.user.count()).toBe(before.users);
  expect(await db.principal.count()).toBe(before.principals);
};
const counts = async () => ({ users: await db.user.count(), principals: await db.principal.count() });

describe('ensureUserHandle', () => {
  it('claims the handle of a user without a principal row; a user with one makes no call', async () => {
    const u = await db.user.create({ data: { handle: 'Noprin8925', email: 'np8925@example.test', identityProvider: 'EMAIL' } });
    expect(await ensureUserHandle(db, u.id)).toBe('noprin8925');
    expect(nameCalls()).toEqual(['reserve', 'confirm', 'commit']);
    expect(fake.nameState('noprin8925')).toBe('active');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.principalId).toBeTruthy();
    expect(row.identityId).toBeTruthy();
    const before = registryCalls();
    await ensureUserHandle(db, u.id);
    expect(registryCalls()).toBe(before);
  });

  it('gives a user with an illegal stored handle a claimed generated one, changed in the same transaction as the principal', async () => {
    const u = await db.user.create({ data: { handle: 'Not Legal!', name: 'Ilse Illegal', identityProvider: 'EMAIL' } });
    const handle = await ensureUserHandle(db, u.id);
    expect(handle).not.toBe('Not Legal!');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.handle).toBe(handle);
    expect(fake.nameState(handle)).toBe('active');
    const principal = await db.principal.findUniqueOrThrow({ where: { id: row.principalId! } });
    expect(principal.name).toBe(handle);
    expect(row.identityId).toBeTruthy();
  });

  it('with the registry down it fails REGISTRY_UNAVAILABLE and creates no principal row', async () => {
    const u = await db.user.create({ data: { handle: 'down8925', identityProvider: 'EMAIL' } });
    const before = await counts();
    down();
    await expect(ensureUserHandle(db, u.id)).rejects.toBeInstanceOf(RegistryUnavailable);
    await noRows(before);
  });

  it('refuses a transaction client in registry mode', async () => {
    const u = await db.user.create({ data: { handle: 'intx8925', identityProvider: 'EMAIL' } });
    await expect(db.$transaction((tx) => ensureUserHandle(tx as never, u.id))).rejects.toThrow('needs a client that can open a transaction');
  });
});

describe('createAppUser', () => {
  it('claims the App-supplied handle', async () => {
    const user = await M.createAppUser({}, { externalId: 'ext-1', handle: 'appuser8925' }, key);
    expect(user.handle).toBe('appuser8925');
    await expectClaimed(user.id);
  });

  it('falls back to a random handle, with no error, when the registry holds the supplied one', async () => {
    fake.reserveWord('heldname8925');
    const user = await M.createAppUser({}, { externalId: 'ext-2', handle: 'heldname8925' }, key);
    expect(user.handle).toMatch(/^heldname8925-[0-9a-f]{8}$|^[0-9a-f]{12}$/);
    await expectClaimed(user.id);
  });

  it('an existing end user makes no registry call, also with the registry down', async () => {
    const user = await M.createAppUser({}, { externalId: 'ext-3' }, key);
    const before = registryCalls();
    down();
    expect((await M.createAppUser({}, { externalId: 'ext-3' }, key)).id).toBe(user.id);
    expect(registryCalls()).toBe(before);
  });

  it('with the registry down it fails REGISTRY_UNAVAILABLE and creates no user or principal row', async () => {
    const before = await counts();
    down();
    await expect(M.createAppUser({}, { externalId: 'ext-4' }, key)).rejects.toBeInstanceOf(RegistryUnavailable);
    await noRows(before);
  });
});

describe('mintServiceUser', () => {
  it('claims the handle', async () => {
    const { user } = await mintServiceUser(db, { handle: 'svc8925' });
    expect(user.handle).toBe('svc8925');
    await expectClaimed(user.id);
  });

  it('a handle taken at the registry refuses with the existing "already taken" error', async () => {
    fake.reserveWord('svctaken8925');
    await expect(mintServiceUser(db, { handle: 'svctaken8925' })).rejects.toThrow('already taken');
    expect(await db.user.count()).toBe(0);
  });

  it('with the registry down it fails REGISTRY_UNAVAILABLE as a BootstrapTokenError and creates no row', async () => {
    down();
    const error = await mintServiceUser(db, { handle: 'svcdown8925' }).catch((e) => e);
    expect(error).toBeInstanceOf(BootstrapTokenError);
    expect(error.message).toContain('REGISTRY_UNAVAILABLE');
    expect(await db.user.count()).toBe(0);
    expect(await db.principal.count()).toBe(0);
  });

  describe.each([
    ['a registry receipt', async () => {
      const p = await db.principal.create({ data: { kind: 'user', name: 'joined8925', status: 'active' } as never });
      await db.registryReceipt.create({ data: { principalId: p.id, receipt: 'x.y.z', hops: [], holderServer: 'eu' } });
    }],
    ['an open claim', async () => { await db.registryClaim.create({ data: { reservation: 'tok-8925', name: 'claim8925', kind: 'user' } }); }],
  ])('the database holds %s and the registry settings are not set', (_label, seed) => {
    it('refuses, naming the three settings, and creates no user or principal row', async () => {
      await seed();
      settings(fake, false, '');
      setRegistryClientForTests(null);
      fillFedSlots();
      const before = await counts();
      const error = await mintServiceUser(db, { handle: 'svcleft8925' }).catch((e) => e);
      expect(error).toBeInstanceOf(BootstrapTokenError);
      for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) expect(error.message).toContain(name);
      await noRows(before);
    });
  });
});

describe('startAgentSession (an implicit end user)', () => {
  const start = (externalUserId: string, ctx: Context = key) => M.startAgentSession(null, { agentRef: agentId, externalUserId }, ctx);

  it('claims the new end user: active at the registry, an identity_id, a receipt', async () => {
    const session = await start('ext-s1');
    await expectClaimed(session.userId);
  });

  it('the confirm is the last statement of the session\'s transaction', async () => {
    const statements: string[] = [];
    let first = true;
    const recording = new Proxy(db, {
      get(t, p) {
        if (p !== '$transaction') {
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        }
        return (cb: (tx: never) => Promise<unknown>, ...rest: unknown[]) =>
          (t.$transaction as any)((tx: any) => {
            if (!first) return cb(tx as never);
            first = false;
            const wrap = (target: any, path: string): any =>
              new Proxy(target, {
                get(o, k) {
                  const v = Reflect.get(o, k, o);
                  const name = `${path}${String(k)}`;
                  if (typeof v === 'function') return (...a: unknown[]) => { statements.push(name); return v.apply(o, a); };
                  return v && typeof v === 'object' ? wrap(v, `${name}.`) : v;
                },
              });
            return cb(wrap(tx, '') as never);
          }, ...rest);
      },
    }) as typeof db;
    const inner = fake.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/confirm')) statements.push('CONFIRM');
      return inner(input, init);
    }) as typeof fetch;
    setRegistryClientForTests(null);
    await start('ext-s2', { ...key, db: recording } as Context);
    const at = statements.indexOf('CONFIRM');
    expect(at).toBeGreaterThan(0);
    expect(statements.slice(at + 1)).toEqual(['registryClaim.create', expect.stringMatching(/^user\.update|^\$executeRaw|^\$queryRaw/)]);
    expect(statements.slice(0, at).some((s) => s === 'session.create')).toBe(true);
  });

  it('a failure later in the session\'s work leaves no user and releases the reservation', async () => {
    const before = await counts();
    const failing = new Proxy(db, {
      get(t, p) {
        if (p !== '$transaction') {
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        }
        return (cb: (tx: any) => Promise<unknown>, ...rest: unknown[]) =>
          (t.$transaction as any)((tx: any) => cb(new Proxy(tx, {
            get(o, k) {
              if (k === 'session') return new Proxy(o.session, { get: (s, m) => (m === 'create' ? async () => { throw new Error('session write failed'); } : Reflect.get(s, m, s)) });
              const v = Reflect.get(o, k, o);
              return typeof v === 'function' ? v.bind(o) : v;
            },
          })), ...rest);
      },
    }) as typeof db;
    await expect(start('ext-s3', { ...key, db: failing } as Context)).rejects.toThrow('session write failed');
    await noRows(before);
    expect(nameCalls()).toEqual(['reserve', 'release']);
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('a user that was there at the read but is gone in the transaction is a CONFLICT in registry mode: no unclaimed create', async () => {
    const before = await counts();
    let first = true;
    const racing = new Proxy(db, {
      get(t, p) {
        if (p === 'user') {
          return new Proxy(t.user, {
            get(u, m) {
              if (m === 'findFirst') return (...a: unknown[]) => { if (first) { first = false; return Promise.resolve({ id: 'was-there' }); } return (u.findFirst as any)(...a); };
              const v = Reflect.get(u, m, u);
              return typeof v === 'function' ? v.bind(u) : v;
            },
          });
        }
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as typeof db;
    const error = await start('ext-s6', { ...key, db: racing } as Context).catch((e: any) => e);
    expect(error.extensions?.code).toBe('CONFLICT');
    await noRows(before);
    expect(nameCalls()).toEqual([]);
  });

  it('an existing implicit user starts a session with no registry call, also while the registry is down', async () => {
    await start('ext-s4');
    const before = registryCalls();
    down();
    await start('ext-s4');
    expect(registryCalls()).toBe(before);
  });

  it('with the registry down a NEW implicit user fails REGISTRY_UNAVAILABLE and creates no user or principal row', async () => {
    const before = await counts();
    down();
    await expect(start('ext-s5')).rejects.toBeInstanceOf(RegistryUnavailable);
    await noRows(before);
  });
});

describe('linkMemoryToUser', () => {
  const anonymousMemory = async () => (await M.startAgentSession(null, { agentRef: agentId }, key)).memoryId as string;
  const link = (memoryRef: string, externalUserId: string) => M.linkMemoryToUser(null, { memoryRef, externalUserId }, key);

  it('claims the new end user', async () => {
    const memoryRef = await anonymousMemory();
    await link(memoryRef, 'ext-l1');
    const user = await db.user.findFirstOrThrow({ where: { externalAppId: appId, externalId: 'ext-l1' } });
    await expectClaimed(user.id);
  });

  it('with the registry down it fails REGISTRY_UNAVAILABLE and creates no user or principal row', async () => {
    const memoryRef = await anonymousMemory();
    const before = await counts();
    down();
    await expect(link(memoryRef, 'ext-l2')).rejects.toBeInstanceOf(RegistryUnavailable);
    await noRows(before);
  });
});

describe('an island (no registry settings): no outbound call, the three sites behave as before', () => {
  beforeEach(() => {
    settings(fake, false, '');
    setRegistryClientForTests(null);
    fillFedSlots();
  });
  const outbound = () => registryCalls();

  it('createAppUser, startAgentSession and linkMemoryToUser create their end users with a principal and call nobody', async () => {
    const created = await M.createAppUser({}, { externalId: 'isl-1', handle: 'islapp8925' }, key);
    expect(created.handle).toBe('islapp8925');
    const session = await M.startAgentSession(null, { agentRef: agentId, externalUserId: 'isl-2' }, key);
    const started = await db.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(started.principalId).toBeTruthy();
    const anonymous = await M.startAgentSession(null, { agentRef: agentId }, key);
    await M.linkMemoryToUser(null, { memoryRef: anonymous.memoryId, externalUserId: 'isl-3' }, key);
    const linked = await db.user.findFirstOrThrow({ where: { externalAppId: appId, externalId: 'isl-3' } });
    expect(linked.principalId).toBeTruthy();
    expect((await db.user.findUniqueOrThrow({ where: { id: created.id } })).principalId).toBeTruthy();
    expect(outbound()).toBe(0);
  });
});

describe('an anonymous session in registry mode makes no registry call', () => {
  it('startAgentSession without an external user id', async () => {
    await M.startAgentSession(null, { agentRef: agentId }, key);
    expect(registryCalls()).toBe(0);
  });
});
