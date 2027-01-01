/**
 * amalit-server#9908, two P3s of #9884's SECURITY review, as gated (Xenophon, issue comment 8269937273, on Victor's answers 8269889756):
 *
 * 1. The pending row is written at the start of `fetchBlocked`, after checks 1 to 6 and before the suspension query. A link that fails
 *    any of checks 1 to 6 never writes one, so it cannot hold off a merge; a start removes only a row it wrote itself.
 * 2. A directory fetched at most 10 seconds ago is fresh for a link; an older one is fetched again, concurrent starts share one fetch.
 *    No link is refused because of the window, the suspension query is sent for every link, and `verifyLink` gets the real age.
 */
import { createPrivateKey, generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { buildLink, type RegistryClient } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { setRegistryClientForTests } from './registryClient.js';
import { refreshDirectory } from './directoryCopy.js';
import { setFeedCursor, setPrefixLength } from './registryState.js';
import { applyChanges } from './applyChange.js';
import { registrySourceUnlinked } from './registrySourceUnlinked.js';
import { AcceptLinkRefused, acceptLinkStart, linkDirectory, LINK_DIRECTORY_FRESH_SECONDS, sha256Hex } from './acceptLinkStart.js';
import { ageDirectory } from '../test/registryFixture.js';
import { PrismaClient } from '../../../generated/prisma/index.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let a: { kid: string; privateJwk: JsonWebKey; client: RegistryClient };
let lines: string[];
let restoreLog: () => void;
let sent: Array<{ method: string; path: string }>;
/** Before each request leaves: how many pending rows exist, and what the merge check answers for the watched account. */
let atRequest: Array<{ path: string; pending: number; unlinked: boolean | null }>;
let watched: { userId: string; identityId: string } | null;
/** Called after the answer to each request, before it is handed back. */
let afterAnswer: ((path: string) => Promise<void>) | null;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  a = await fake.addServer({ id: 'a', url: 'https://a.example.test' });
  const b = await fake.addServer({ id: 'b', url: 'https://b.example.test' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'b');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...b.privateJwk, kid: b.kid }]));
  vi.stubEnv('RESEND_API_KEY', 'k');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  vi.stubEnv('GOOGLE_CLIENT_ID', '');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', '');
  vi.stubEnv('APPLE_TEAM_ID', '');
  setRegistryClientForTests(null);
  sent = [];
  atRequest = [];
  watched = null;
  afterAnswer = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    sent.push({ method: init?.method ?? 'GET', path: url.pathname });
    atRequest.push({
      path: url.pathname,
      pending: await db.registryPendingLink.count(),
      unlinked: watched ? await registrySourceUnlinked(db, watched.userId, watched.identityId) : null,
    });
    const response = await fake.fetch(input, init);
    if (afterAnswer) await afterAnswer(url.pathname);
    return response;
  }) as typeof fetch;
  await setFeedCursor(db, 0n);
  await setPrefixLength(db, 2);
  fake.setPrefixLength(2);
  lines = [];
  restoreLog = redirectLogOutput((l) => lines.push(l), 'info');
});
afterEach(() => {
  restoreLog();
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
});

async function personAtA(name = 'pat'): Promise<{ receipt: string; sub: string }> {
  const { reservation } = await a.client.reserve(name);
  const { id } = await a.client.confirm({ reservation, kind: 'user' });
  const { receipt } = await a.client.commit(reservation);
  return { receipt, sub: id! };
}

async function linkFor(person: { receipt: string }, o: { audience?: string; forged?: boolean } = {}): Promise<string> {
  const key = o.forged ? { kid: a.kid, privateJwk: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) } : a;
  const { token } = await buildLink({
    issuer: 'a', kid: key.kid, privateKey: createPrivateKey({ key: key.privateJwk, format: 'jwk' }), audience: o.audience ?? 'b',
    receipt: person.receipt, earlierHops: [], proof: { m: 'email', value: 'pat@example.test' },
  });
  return token;
}

/**
 * An account of this server that holds `identityId` and whose receipt this server holds: one a merge may take as its source while no
 * link is in progress for the id (`registrySourceUnlinked`). Watched from now on: each registry request records what the merge check says.
 */
async function mergeableAccount(identityId: string, handle = 'patlocal'): Promise<void> {
  const principal = await db.principal.create({ data: { name: handle, kind: 'user' } });
  const user = await db.user.create({ data: { handle, principalId: principal.id, identityId } });
  await db.registryReceipt.create({ data: { principalId: principal.id, receipt: `receipt-${handle}`, hops: [], holderServer: 'b' } });
  expect(await registrySourceUnlinked(db, user.id, identityId)).toBe(true);
  watched = { userId: user.id, identityId };
}

const refusal = (p: Promise<unknown>) => p.then(() => 'accepted', (e: unknown) => (e instanceof AcceptLinkRefused ? e.code : `other: ${String(e)}`));
const paths = () => sent.map((r) => `${r.method} ${r.path}`);
const events = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

describe('#9908 item 1: the pending row is written after checks 1 to 6, before the suspension query', () => {
  it.each([
    ['check 1 (a forged signature)', { forged: true }, 1],
    ['check 2 (for another server)', { audience: 'a' }, 2],
  ] as const)('a link that fails %s writes no row, and a merge of the account goes through meanwhile', async (_name, o, check) => {
    const pat = await personAtA();
    await mergeableAccount(pat.sub);
    expect(await refusal(acceptLinkStart(db, await linkFor(pat, o)))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check });
    // The directory was fetched with no row in place, and the merge check said "unlinked" while the start was in flight.
    expect(atRequest).toEqual([{ path: '/v1/directory', pending: 0, unlinked: true }]);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a link that fails check 3 (a receipt from another registry) writes no row, and a merge goes through meanwhile', async () => {
    const pat = await personAtA();
    await mergeableAccount(pat.sub);
    const token = await linkFor(pat);
    vi.stubEnv('REGISTRY_URL', 'https://another-registry.example.test');
    setRegistryClientForTests(null);
    const toFake = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      toFake(String(input instanceof Request ? input.url : input).replace('https://another-registry.example.test', fake.url), init)) as typeof fetch;
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 3 });
    expect(atRequest).toEqual([{ path: '/v1/directory', pending: 0, unlinked: true }]);
  });

  it('a verified link holds the merge off: the row exists when the suspension query leaves, and after the start', async () => {
    const pat = await personAtA();
    await mergeableAccount(pat.sub);
    const started = await acceptLinkStart(db, await linkFor(pat));
    expect(atRequest).toEqual([
      { path: '/v1/directory', pending: 0, unlinked: true },
      { path: '/v1/identities/suspended', pending: 1, unlinked: false },
    ]);
    const row = await db.registryPendingLink.findFirstOrThrow();
    expect(row).toMatchObject({ identityId: pat.sub, ceremonyHash: sha256Hex(started.ceremony) });
    expect(await registrySourceUnlinked(db, watched!.userId, pat.sub)).toBe(false);
  });

  it('a suspension pushed between the query and the end of the start flags the row', async () => {
    const pat = await personAtA();
    afterAnswer = async (path) => {
      if (path === '/v1/identities/suspended') await applyChanges(db, [{ seq: 1, id: pat.sub, change: 'suspended' }]);
    };
    await acceptLinkStart(db, await linkFor(pat));
    expect((await db.registryPendingLink.findFirstOrThrow()).flaggedAt).not.toBeNull();
  });

  it('a second start of the same link is refused at check 2 and leaves the first start\'s row', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const first = await acceptLinkStart(db, token);
    sent = [];
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(events().filter((e) => e.event === 'fed.link.refused')).toEqual([expect.objectContaining({ check: 2 })]);
    const rows = await db.registryPendingLink.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ceremonyHash).toBe(sha256Hex(first.ceremony));
    expect(paths()).not.toContain('POST /v1/identities/suspended');
  });

  it('a pending row with the link\'s id already there when the insert runs (a concurrent start) is a refusal, not a 500, and stays', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const jti = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
    // The other start's row, as it stands between its insert and its own end; its used id is not there yet, so this start passes check 2.
    await db.registryPendingLink.create({
      data: { jti, identityId: pat.sub, expiresAt: new Date(Date.now() + 60_000), linkHash: 'other', ceremonyHash: 'other', proofMethod: 'email' },
    });
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(paths()).toEqual(['GET /v1/directory']);
    expect(await db.registryPendingLink.findMany({ select: { ceremonyHash: true } })).toEqual([{ ceremonyHash: 'other' }]);
    // Its own line, with no check number: this start passed check 2 (BLIND P3 4 on #9968).
    expect(events().find((e) => e.event === 'fed.link.refused_pending')).toMatchObject({ issuer: 'a' });
    expect(events().filter((e) => e.event === 'fed.link.refused')).toEqual([]);
  });

  it('if the insert fails, the link is refused and no query is sent', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const spy = vi.spyOn(db, '$transaction').mockImplementation((() => Promise.reject(new Error('database gone'))) as typeof db.$transaction);
    try {
      expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    } finally {
      spy.mockRestore();
    }
    expect(paths()).toEqual(['GET /v1/directory']);
    expect(events().find((e) => e.event === 'fed.link.pending_store_failed')).toMatchObject({ error: 'Error' });
    expect(await db.registryPendingLink.count()).toBe(0);
  });
});

describe('#9908 item 2: a directory at most 10 seconds old is fresh for a link', () => {
  it('the window is 10 seconds', () => {
    expect(LINK_DIRECTORY_FRESH_SECONDS).toBe(10);
  });

  it('two starts within 10 seconds make one fetch, and each sends its own suspension query', async () => {
    await acceptLinkStart(db, await linkFor(await personAtA('pat')));
    await acceptLinkStart(db, await linkFor(await personAtA('sam')));
    expect(paths()).toEqual(['GET /v1/directory', 'POST /v1/identities/suspended', 'POST /v1/identities/suspended']);
  });

  it('concurrent starts with an old copy share one fetch', async () => {
    const tokens = [await linkFor(await personAtA('pat')), await linkFor(await personAtA('sam'))];
    await Promise.all(tokens.map((t) => acceptLinkStart(db, t)));
    expect(paths().filter((p) => p === 'GET /v1/directory')).toHaveLength(1);
  });

  it('a start that read the old copy before another start\'s fetch ended shares that fetch, not a second one (BLIND P2 1)', async () => {
    await refreshDirectory(db);
    await ageDirectory(11);
    sent = [];
    // The second start's reads are answered only once the first start is done: its age read, sent while the first fetch is out, sees the
    // copy still 11 s old, and it goes on only after that fetch has ended and stored a fresh copy. Checking the age outside the shared
    // flight, it would then find no fetch in flight and send a second one.
    let firstDone!: () => void;
    const first = new Promise<void>((resolve) => { firstDone = resolve; });
    const held = new Proxy(db, {
      get(target, key) {
        if (key === '$queryRaw') {
          return (...args: Parameters<typeof db.$queryRaw>) => target.$queryRaw(...args).then(async (rows: unknown) => { await first; return rows; });
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    let second: Promise<unknown> | undefined;
    const toFake = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!second && String(input instanceof Request ? input.url : input).endsWith('/v1/directory')) {
        second = linkDirectory(held);
        // Long enough for the second start's age read to reach the database while the copy is still 11 s old.
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return toFake(input, init);
    }) as typeof fetch;
    await linkDirectory(db);
    firstDone();
    await second;
    expect(paths()).toEqual(['GET /v1/directory']);
  });

  it('a start after 11 seconds fetches again', async () => {
    await acceptLinkStart(db, await linkFor(await personAtA('pat')));
    await ageDirectory(11);
    await acceptLinkStart(db, await linkFor(await personAtA('sam')));
    expect(paths().filter((p) => p === 'GET /v1/directory')).toHaveLength(2);
  });

  it('a server revoked more than 10 seconds ago is refused', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    await refreshDirectory(db);
    fake.setServerState('a', 'revoked');
    await ageDirectory(11);
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 1 });
  });

  it('no link is refused because of the window: with a fresh copy and the registry down, the query still decides (REGISTRY_UNAVAILABLE)', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    await refreshDirectory(db);
    sent = [];
    fake.setDown(true);
    expect(await refusal(acceptLinkStart(db, token))).toBe('REGISTRY_UNAVAILABLE');
    // The copy was used (no fetch), and the suspension query was still sent.
    expect(paths()).toEqual(['POST /v1/identities/suspended']);
  });

  it('the directory handed to the verifier carries its real age', async () => {
    await refreshDirectory(db);
    await ageDirectory(9);
    sent = [];
    const before = Date.now();
    const { fetchedAt } = await linkDirectory(db);
    expect(sent).toEqual([]);
    // Within a second of 9 s: the age is read by the database a moment after `before` (BLIND P3 3: no tight tolerance).
    expect(before - fetchedAt.getTime()).toBeGreaterThanOrEqual(8_000);
    expect(before - fetchedAt.getTime()).toBeLessThan(10_000);
    await ageDirectory(11);
    const again = await linkDirectory(db);
    expect(paths()).toEqual(['GET /v1/directory']);
    expect(Date.now() - again.fetchedAt.getTime()).toBeLessThan(2_000);
  });
});

describe('#9908 item 2: the copy\'s age is read in UTC whatever the session\'s zone (SECURITY P3 F1 on #9968)', () => {
  // `directory_fetched_at` is a TIMESTAMP without a zone holding UTC. Read through the session's zone (`now() - directory_fetched_at`), a
  // session west of UTC sees every copy as hours in the future (fresh for ever) and one east of it sees every copy as hours old. Each call
  // runs through a client whose own connection carries the zone (the #3174 harness, as in acceptLinkStart.test.ts).
  const clients: PrismaClient[] = [];
  const zoneClient = (zone: string) => {
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', `-c TimeZone=${zone}`);
    const client = new PrismaClient({ datasourceUrl: url.toString() });
    clients.push(client);
    return client;
  };
  afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.$disconnect())); });

  it.each(['UTC', 'Europe/Berlin', 'Asia/Tokyo', 'America/Los_Angeles'])('%s: a copy 1 s old is used, one 11 s old is fetched again', async (zone) => {
    await refreshDirectory(db);
    const zoned = zoneClient(zone);
    expect((await zoned.$queryRaw<Array<{ TimeZone: string }>>`SHOW TIME ZONE`)[0]!.TimeZone).toBe(zone);
    await ageDirectory(1);
    sent = [];
    await linkDirectory(zoned);
    expect(paths()).toEqual([]);
    await ageDirectory(11);
    await linkDirectory(zoned);
    expect(paths()).toEqual(['GET /v1/directory']);
  });
});
