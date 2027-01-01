/**
 * amalit-server#9393 — two pins of the S3a sign-up paths: the GitHub sign-in's claim-race retry is bounded to one, and the use of
 * an email link is inside the transaction that mints the principal of an existing user on an island.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { provisionEmailUser, resolveGithubUser } from '../../auth/auth/userProvision.js';
import { readMagicLink, useMagicLink } from '../../auth/auth/email.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  setRegistryClientForTests(null);
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

async function join() {
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  globalThis.fetch = fake.fetch;
  setRegistryClientForTests(null);
}

describe('the GitHub claim-race retry is bounded to one', () => {
  it('an account that is read before the transaction and gone inside it starts the sign-in over once, then fails: no loop, no name claimed', async () => {
    await join();
    let reads = 0;
    // The pre-read keeps answering "an account exists" while the transaction finds none: the race, every time.
    const racing = new Proxy(db, {
      get(t, p) {
        if (p === 'user') {
          return new Proxy(t.user, {
            get(u, m) {
              if (m === 'findUnique') {
                return (args: { select?: unknown }) => (args.select ? (reads++, Promise.resolve({ id: 'ghost', deletedAt: null })) : u.findUnique(args as never));
              }
              const v = Reflect.get(u, m, u);
              return typeof v === 'function' ? v.bind(u) : v;
            },
          });
        }
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as typeof db;
    const error = await resolveGithubUser(racing, { id: 939301, login: 'race9393', name: null, avatar_url: 'https://example.test/a.png' }).then(() => null, (e: unknown) => e);
    // The class is not exported and carries no message: name the one error that ends the retry, so another failure cannot pass for it.
    expect((error as Error | null)?.constructor.name).toBe('ClaimRaceError');
    expect(reads).toBe(2); // the first try and its one retry
    expect(await db.user.count({ where: { githubId: 939301 } })).toBe(0);
    expect(fake.calls().filter((c) => c.path.includes('/v1/names/'))).toEqual([]);
  });
});

describe('an existing user on an island: the use of the link is inside the mint transaction', () => {
  it('a mint that fails after the use rolls the use back: the link is not spent', async () => {
    await db.user.create({ data: { email: 'old9393@example.test', handle: 'old9393', roles: ['READER'] } }); // no principal row: the mint has work to do
    await db.emailVerificationToken.create({ data: { token: 'tok9393', email: 'old9393@example.test', expiresAt: new Date(Date.now() + 600_000), clientStateHash: 'h' } });
    const failing = new Proxy(db, {
      get(t, p) {
        if (p === '$transaction') {
          return (cb: (tx: never) => Promise<unknown>) => t.$transaction(async (tx) => {
            await cb(tx as never);
            throw new Error('mint failed');
          });
        }
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as typeof db;
    await expect(provisionEmailUser(failing, 'old9393@example.test', { spend: (d) => useMagicLink('tok9393', d) })).rejects.toThrow('mint failed');
    expect(await readMagicLink('tok9393', db)).not.toBeNull();
    // and the same link works once the mint does
    const u = await provisionEmailUser(db, 'old9393@example.test', { spend: (d) => useMagicLink('tok9393', d) });
    expect(u.principalId ?? (await db.user.findUniqueOrThrow({ where: { email: 'old9393@example.test' } })).principalId).toBeTruthy();
    expect(await readMagicLink('tok9393', db)).toBeNull();
  });
});
