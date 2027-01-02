/**
 * amalit-server#8921 — a server with no registry settings is an island: no outbound call. Later slices of the
 * registry epic add their paths to the first test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateServerKeyPair } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { provisionEmailUser, resolveGithubUser } from '../../modules/auth/auth/userProvision.js';
import { resolveGoogleUser } from '../../modules/auth/auth/google.js';
import { ensureUserHandle } from '../../modules/auth/lib/userHandle.js';
import { mintServiceUser } from '../../modules/auth/admin/mint-bootstrap-token.js';
import { resolveAppleUser } from '../../modules/auth/auth/apple.js';
import { getRegistryClient, setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';
import { assertMayStartSignIn } from '../../modules/auth/lib/registry/signInGate.js';
import { fedJobs } from '../../modules/fed/jobs/fedJobs.js';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from '../server.js';
import { createMemoryOnlyServer } from '../memoryOnly/server.js';

const realFetch = globalThis.fetch;
let outbound: string[];

beforeEach(async () => {
  await cleanDb(db);
  for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
  setRegistryClientForTests(null);
  outbound = [];
  globalThis.fetch = async (input) => {
    outbound.push(String(input instanceof Request ? input.url : input));
    throw new Error('no outbound call in this test');
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** Sets the three settings for a server the fake has joined, and answers its kid. */
async function join(fake: FakeRegistry): Promise<string> {
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  return kid;
}

describe('#8921 the registry settings and a server', () => {
  it('with the three unset, no outbound call is made', async () => {
    await createServer();
    expect(authNeeds.use('registryMode')()).toBe('island');
    expect(getRegistryClient()).toBeNull();
    // amalit-server#8924: with the database's default handle dropped, a path that does not write its own handle cannot create a row.
    const [def] = await db.$queryRawUnsafe<{ column_default: string }[]>(
      "SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'handle'",
    );
    await db.$executeRawUnsafe('ALTER TABLE users ALTER COLUMN handle DROP DEFAULT');
    try {
      await provisionEmailUser(db, 'island8921@example.test');
      // amalit-server#8924: the four sign-up paths create their users, with a name and a principal, and call nobody.
      await resolveGoogleUser({ sub: 'g8924i', email: 'g8924i@example.test', emailVerified: true, name: 'Ivy Island', picture: null });
      await resolveAppleUser({ sub: 'a8924i', email: 'a8924i@example.test', emailVerified: true, isPrivateEmail: false } as never, 'Ian Island');
      await resolveGithubUser(db, { id: 892499, login: 'island8924', name: 'Isla', avatar_url: 'https://example.test/a.png' });
      const made = await db.user.findMany({ where: { OR: [{ googleId: 'g8924i' }, { appleId: 'a8924i' }, { githubId: 892499 }, { email: 'island8921@example.test' }] } });
      expect(made).toHaveLength(4);
      for (const u of made) {
        expect(u.handle).toBeTruthy();
        expect(u.principalId).toBeTruthy();
        expect(u.identityId).toBeNull();
      }
      expect(await db.registryClaim.count()).toBe(0);
      // amalit-server#8926: an organization is created and renamed, and a handle renamed, with no claim and no call; the renames
      // release the old principal as a rename and `renameServer` is null.
      const me = made[0]!;
      const ctx = { workerCredential: null, db, userId: me.id, roles: ['READER'] } as never;
      const M = (await import('./../api/graphql/schema/resolvers.js')).resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
      const org = await M.createOrganization({}, { name: 'Island Org', urn: 'island8926' }, ctx);
      await M.updateOrganization({}, { ref: org.id, urn: 'island8926b' }, ctx);
      const oldHandle = me.handle;
      await M.updateMyProfile({}, { handle: 'island8926h' }, ctx);
      expect((await db.user.findUniqueOrThrow({ where: { id: me.id } })).handle).toBe('island8926h');
      expect((await db.principal.findUniqueOrThrow({ where: { name: 'island8926' } })).releaseReason).toBe('rename');
      expect((await db.principal.findUniqueOrThrow({ where: { name: oldHandle! } })).releaseReason).toBe('rename');
      expect(await db.registryClaim.count()).toBe(0);
      expect(await authNeeds.use('rootHolderServer')(db, me.principalId!)).toBeNull();
      expect(outbound).toEqual([]);
      // amalit-server#8925: the six remaining user mint sites, on an island (the existing tests of each stay green):
      const noPrincipal = await db.user.create({ data: { handle: 'np8925i', identityProvider: 'EMAIL' } });
      expect(await ensureUserHandle(db, noPrincipal.id)).toBe('np8925i');
      const illegal = await db.user.create({ data: { handle: 'Not Legal!', name: 'Ilse', identityProvider: 'EMAIL' } });
      expect(await ensureUserHandle(db, illegal.id)).not.toBe('Not Legal!');
      expect((await mintServiceUser(db, { handle: 'svc8925i' })).user.handle).toBe('svc8925i');
      expect(outbound).toEqual([]);
    } finally {
      if (def?.column_default) await db.$executeRawUnsafe(`ALTER TABLE users ALTER COLUMN handle SET DEFAULT ${def.column_default}`);
    }
  });

  it('amalit-server#8929: the sign-in gate, the push route and the feed jobs make no outbound call on an island', async () => {
    const app = await createServer();
    const user = await db.user.create({ data: { email: 'island8929@example.test', handle: 'island8929', registrySuspendedAt: new Date() } });
    // An island sets no flag; even a stray one blocks nobody and asks nobody.
    await expect(assertMayStartSignIn(db, user.id)).resolves.toBeUndefined();
    const http = createHttpServer(app);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = http.address() as { port: number };
      const res = await realFetch(`http://127.0.0.1:${port}/fed/push`, { // the test's own call to its own listener, not an outbound one
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: ['x'] }),
      });
      expect(res.status).toBe(404);
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
    // The jobs the server would start outside a test: the feed jobs and the reissue watch are off for want of a registry.
    vi.stubEnv('NODE_ENV', 'development');
    for (const name of ['refreshDirectory', 'refreshPrefixLength', 'pullFeed', 'reissueWatch', 'rehomePoll']) {
      expect(fedJobs.find((j) => j.name === name)?.disabledReason(), name).toBe('no registry is configured');
    }
    expect(outbound).toEqual([]);
  });

  it('with the three set, registryMode answers registry and the client signs with the first key', async () => {
    const fake = new FakeRegistry();
    const kid = await join(fake);
    const other = await generateServerKeyPair();
    const [mine] = JSON.parse(process.env.REGISTRY_SERVER_KEYRING!);
    vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([mine, { ...other.privateJwk, kid: other.kid }]));
    globalThis.fetch = fake.fetch;
    await createServer();
    expect(authNeeds.use('registryMode')()).toBe('registry');
    const client = getRegistryClient()!;
    await expect(client.info()).resolves.toHaveProperty('name');
    await expect(client.directory()).resolves.toMatchObject({ notModified: false });
    // A signed call the fake accepts: the second key is unknown to it, so this was the first.
    expect(mine.kid).toBe(kid);
    await expect(client.reserve('alice')).resolves.toHaveProperty('reservation');
    expect(fake.calls().at(-1)).toMatchObject({ serverId: 'eu' });
  });

  it('settings set and registryMode answering island refuses to boot, naming the slot and no value', async () => {
    await join(new FakeRegistry());
    authNeeds.provide('registryMode', 'fed', () => 'island');
    const error = await createServer().then(() => null, (e: Error) => e);
    expect(error?.message).toContain('auth.registryMode');
    expect(error?.message).not.toContain(process.env.REGISTRY_URL!);
  });

  it('outside production a half-set configuration warns once and the server is an island', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('REGISTRY_URL', 'https://registry.example');
    await createServer();
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('registry.config_ignored'))).toHaveLength(1);
    expect(authNeeds.use('registryMode')()).toBe('island');
    warn.mockRestore();
  });

  it('the memory-only server boots with the three set, stays off the registry and says so, with no value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await join(new FakeRegistry());
    await createMemoryOnlyServer();
    const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('registry.config_ignored'));
    expect(lines).toHaveLength(1);
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_KEYRING']) expect(lines[0]).not.toContain(process.env[name]!);
    expect(outbound).toEqual([]);
    warn.mockRestore();
  });

  it.each([['the full server', createServer], ['the memory-only server', createMemoryOnlyServer]])(
    '%s refuses a half-set configuration in production', async (_name, boot) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('JWT_SECRET', 'x'.repeat(16) + 'Qz7#kLm2!pRs9vWy4bNc6dFg8hJt');
      vi.stubEnv('BASE_URL', 'https://api.example.test');
      vi.stubEnv('FRONTEND_URL', 'https://portal.example.test');
      vi.stubEnv('RESEND_API_KEY', '');
      vi.stubEnv('REGISTRY_URL', 'https://registry.example');
      await expect(boot()).rejects.toThrow(/REGISTRY_SERVER_ID, REGISTRY_SERVER_KEYRING/);
      expect(outbound).toEqual([]);
    });
});
