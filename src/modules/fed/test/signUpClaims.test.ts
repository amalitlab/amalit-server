/**
 * amalit-server#8924 (S3a) — each of the four sign-up paths claims a name for a NEW user and makes no registry call for a
 * returning one. Lives in `fed` (the highest module the tests need): they run `auth`'s paths with the registry's fake.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolveGoogleUser } from '../../auth/auth/google.js';
import { resolveAppleUser } from '../../auth/auth/apple.js';
import { provisionEmailUser, resolveGithubUser } from '../../auth/auth/userProvision.js';
import { readMagicLink, useMagicLink } from '../../auth/auth/email.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

// No sign-up path may lean on the database's own default handle: with it dropped, a path that does not write its handle cannot create a row.
let handleDefault: string | null = null;
beforeAll(async () => {
  const [row] = await db.$queryRawUnsafe<{ column_default: string | null }[]>(
    "SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'handle'",
  );
  handleDefault = row?.column_default ?? null;
  await db.$executeRawUnsafe('ALTER TABLE users ALTER COLUMN handle DROP DEFAULT');
});
afterAll(async () => {
  // #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
  await cleanDb(db);
  if (handleDefault) await db.$executeRawUnsafe(`ALTER TABLE users ALTER COLUMN handle SET DEFAULT ${handleDefault}`);
});

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const nameCalls = () => fake.calls().filter((c) => c.path.startsWith('/v1/names/')).map((c) => c.path.replace('/v1/names/', ''));
const google = (sub: string) => ({ sub, email: `${sub}@example.test`, emailVerified: true, name: 'Gina Google', picture: null, authTime: null });
const apple = (sub: string) => ({ sub, email: `${sub}@example.test`, emailVerified: true, isPrivateEmail: false, authTime: null }) as never;
const gh = (id: number, login: string) => ({ id, login, name: 'Gus', avatar_url: 'https://example.test/a.png' });

type Path = { label: string; signUp: () => Promise<{ id: string; handle: string | null }>; again: () => Promise<{ id: string }> };
const paths: Path[] = [
  { label: 'google', signUp: () => resolveGoogleUser(google('g8924')), again: () => resolveGoogleUser(google('g8924')) },
  { label: 'apple', signUp: () => resolveAppleUser(apple('a8924'), 'Ann Apple'), again: () => resolveAppleUser(apple('a8924'), 'Ann Apple') },
  { label: 'github', signUp: () => resolveGithubUser(db, gh(892401, 'gus8924')), again: () => resolveGithubUser(db, gh(892401, 'gus8924')) },
  { label: 'email', signUp: () => provisionEmailUser(db, 'e8924@example.test') as never, again: () => provisionEmailUser(db, 'e8924@example.test') },
];

describe.each(paths)('$label', ({ signUp, again }) => {
  it('a new user is claimed: reserve, confirm, commit; identity_id and a receipt are stored; the handle is the reserved name', async () => {
    const user = await signUp();
    expect(nameCalls()).toEqual(['reserve', 'confirm', 'commit']);
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.handle).toBeTruthy();
    expect(fake.nameState(row.handle!)).toBe('active'); // the handle is the name the registry holds
    expect(row.identityId).toBeTruthy();
    expect(await db.registryReceipt.count({ where: { principalId: row.principalId! } })).toBe(1);
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('a returning user makes no registry call and mints nothing', async () => {
    await signUp();
    const before = fake.calls().length;
    const principals = await db.principal.count();
    await again();
    expect(fake.calls().length).toBe(before);
    expect(await db.principal.count()).toBe(principals);
  });

  it('with the registry down the sign-up fails REGISTRY_UNAVAILABLE and creates no user or principal', async () => {
    fake.setDown(true);
    await expect(signUp()).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(await db.user.count()).toBe(0);
    expect(await db.principal.count()).toBe(0);
  });
});

describe('returning users and a taken seed', () => {
  it('google and apple users sign in again with the registry down, calling nobody', async () => {
    await resolveGoogleUser(google('gd8924'));
    await resolveAppleUser(apple('ad8924'), 'Ann Apple');
    fake.setDown(true);
    const before = fake.calls().length;
    await resolveGoogleUser(google('gd8924'));
    await resolveAppleUser(apple('ad8924'), 'Ann Apple');
    expect(fake.calls().length).toBe(before);
  });

  it('a Google name the registry has reserved gets holger-<8 hex> through the site, with no error and the site keeps its retries', async () => {
    fake.reserveWord('holger');
    const user = await resolveGoogleUser({ ...google('gh8924'), name: 'Holger', email: null, emailVerified: false });
    expect(user.handle).toMatch(/^holger-[0-9a-f]{8}$/);
    expect(fake.nameState(user.handle!)).toBe('active');
  });
});

describe('an existing user without a principal row, with the registry down', () => {
  beforeEach(() => fake.setDown(true));

  it('signs in by email, mints nothing and calls nobody', async () => {
    const u = await db.user.create({ data: { email: 'old8924@example.test', handle: 'old8924', identityProvider: 'EMAIL', roles: ['READER'] } });
    const got = await provisionEmailUser(db, 'old8924@example.test');
    expect(got.id).toBe(u.id);
    expect(await db.principal.count()).toBe(0);
    expect(fake.calls().filter((c) => c.path.startsWith('/v1/names/'))).toEqual([]);
  });

  it('signs in by GitHub id (case 1) and by login with no id (case 2)', async () => {
    const byId = await db.user.create({ data: { handle: 'ghid8924', githubId: 892410, githubUsername: 'ghid8924', roles: ['READER'] } });
    const byLogin = await db.user.create({ data: { handle: 'ghlogin8924', githubUsername: 'ghlogin8924', roles: ['READER'] } });
    expect((await resolveGithubUser(db, gh(892410, 'ghid8924'))).id).toBe(byId.id);
    expect((await resolveGithubUser(db, gh(892411, 'ghlogin8924'))).id).toBe(byLogin.id);
    expect(await db.principal.count()).toBe(0);
    expect(fake.calls().filter((c) => c.path.startsWith('/v1/names/'))).toEqual([]);
  });
});

describe('a provider-id race', () => {
  it('releases the loser reservation (github): two sign-ups of one id make one user, one claim, one release', async () => {
    const results = await Promise.allSettled([resolveGithubUser(db, gh(892420, 'race8924')), resolveGithubUser(db, gh(892420, 'race8924'))]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
    expect(ids[0]).toBe(ids[1]);
    expect(await db.user.count({ where: { githubId: 892420 } })).toBe(1);
    const names = nameCalls();
    expect(names.filter((n) => n === 'confirm')).toHaveLength(1);
    // The winner commits; the loser's reservation is released. (A reserve the registry refused as taken is a call too.)
    expect(names.filter((n) => n === 'commit')).toHaveLength(1);
    expect(names.filter((n) => n === 'release')).toHaveLength(1);
  });

  it('releases the loser reservation (google)', async () => {
    const results = await Promise.allSettled([resolveGoogleUser(google('gr8924')), resolveGoogleUser(google('gr8924'))]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
    expect(ids[0]).toBe(ids[1]);
    expect(await db.user.count({ where: { googleId: 'gr8924' } })).toBe(1);
    const names = nameCalls();
    expect(names.filter((n) => n === 'confirm')).toHaveLength(1);
    // The winner commits; the loser's reservation is released. (A reserve the registry refused as taken is a call too.)
    expect(names.filter((n) => n === 'commit')).toHaveLength(1);
    expect(names.filter((n) => n === 'release')).toHaveLength(1);
  });
});

describe('the email link', () => {
  const mint = async (token: string) => {
    await db.emailVerificationToken.create({ data: { token, email: 'link8924@example.test', expiresAt: new Date(Date.now() + 600_000), clientStateHash: 'h' } });
  };

  it('is not spent by a failed claim: the registry comes back and the same link signs up', async () => {
    await mint('tok8924a');
    fake.setDown(true);
    await expect(provisionEmailUser(db, 'link8924@example.test', { spend: (d) => useMagicLink('tok8924a', d) })).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(await readMagicLink('tok8924a', db)).not.toBeNull();
    fake.setDown(false);
    const u = await provisionEmailUser(db, 'link8924@example.test', { spend: (d) => useMagicLink('tok8924a', d) });
    expect(u.email).toBe('link8924@example.test');
    expect(await readMagicLink('tok8924a', db)).toBeNull();
  });

  it('a confirm that fails after the reserve does not spend the link (the use is inside the creating transaction)', async () => {
    await mint('tok8924c');
    const inner = fake.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/confirm')) throw new Error('network');
      return inner(input, init);
    }) as typeof fetch;
    setRegistryClientForTests(null);
    await expect(provisionEmailUser(db, 'link8924@example.test', { spend: (d) => useMagicLink('tok8924c', d) })).rejects.toBeDefined();
    expect(await readMagicLink('tok8924c', db)).not.toBeNull();
    expect(await db.user.count({ where: { email: 'link8924@example.test' } })).toBe(0);
  });

  it('two concurrent uses of one link create one user', async () => {
    await mint('tok8924b');
    const spend = (d: Parameters<typeof useMagicLink>[1]) => useMagicLink('tok8924b', d);
    const settled = await Promise.allSettled([
      provisionEmailUser(db, 'link8924@example.test', { spend }),
      provisionEmailUser(db, 'link8924@example.test', { spend }),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.user.count({ where: { email: 'link8924@example.test' } })).toBe(1);
  });
});
