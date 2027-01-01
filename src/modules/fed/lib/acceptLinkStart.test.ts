/**
 * amalit-server#8932 (S8a) — the start of accepting a link, on server `b`, for a link that server `a` issued. Run against the registry's
 * fake. The checks themselves are the package's; each is driven through this server by the published vectors
 * (`acceptLinkStartVectors.test.ts`). This file holds what is this server's: the order, the fresh directory, the registry down, the
 * prefix query, what the registry hears, the pending row, the pool of names, the logs, the island and the cancel.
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
import { readRegistryState, setFeedCursor, setPrefixLength } from './registryState.js';
import { AcceptLinkRefused, acceptLinkStart, cancelLinkStart, fetchedAtFromAge, sha256Hex } from './acceptLinkStart.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { ageDirectory, userWithIdentity } from '../test/registryFixture.js';
import { PrismaClient } from '../../../generated/prisma/index.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let a: { kid: string; privateJwk: JsonWebKey; client: RegistryClient };
let lines: string[];
let restoreLog: () => void;
/** Every request this server sent the registry: method, path, body. */
let sent: Array<{ method: string; path: string; body: string }>;
/** How many pending rows existed when each request left. */
let pendingAt: number[];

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
  pendingAt = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    sent.push({ method: init?.method ?? 'GET', path: url.pathname, body: typeof init?.body === 'string' ? init.body : '' });
    pendingAt.push(await db.registryPendingLink.count());
    return fake.fetch(input, init);
  }) as typeof fetch;
  // The feed loop's boot pass has set the cursor.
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

/** A person at `a`: their name claimed at the registry, the receipt and their identity id. */
async function personAtA(name = 'pat'): Promise<{ receipt: string; sub: string }> {
  const { reservation } = await a.client.reserve(name);
  const { id } = await a.client.confirm({ reservation, kind: 'user' });
  const { receipt } = await a.client.commit(reservation);
  return { receipt, sub: id! };
}

/** A link `a` issues for `b`, with the email proof. `key` signs it in place of `a`'s registered key. */
async function linkFor(person: { receipt: string }, o: { audience?: string; key?: { kid: string; privateJwk: JsonWebKey }; now?: Date } = {}): Promise<string> {
  const key = o.key ?? a;
  const { token } = await buildLink({
    issuer: 'a', kid: key.kid, privateKey: createPrivateKey({ key: key.privateJwk, format: 'jwk' }), audience: o.audience ?? 'b',
    receipt: person.receipt, earlierHops: [], proof: { m: 'email', value: 'pat@example.test' }, ...(o.now ? { now: o.now } : {}),
  });
  return token;
}

const refusal = (p: Promise<unknown>) => p.then(() => 'accepted', (e: unknown) => (e instanceof AcceptLinkRefused ? e.code : `other: ${String(e)}`));
const registryCalls = () => sent.map((r) => `${r.method} ${r.path}`);
const events = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

describe('#8932 a good link', () => {
  it('is accepted and answers the handle, the issuer and the proof kind', async () => {
    const pat = await personAtA();
    const started = await acceptLinkStart(db, await linkFor(pat));
    expect(started).toMatchObject({ handle: 'pat', issuer: { id: 'a', url: 'https://a.example.test' }, proof: 'email' });
    expect(started.ceremony).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  it('a pending row exists with the id and the hashes, and no token', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const started = await acceptLinkStart(db, token);
    const rows = await db.registryPendingLink.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identityId: pat.sub, linkHash: sha256Hex(token), ceremonyHash: sha256Hex(started.ceremony), proofMethod: 'email' });
    expect(JSON.stringify(rows)).not.toContain(token.split('.')[2]);
    expect(JSON.stringify(rows)).not.toContain(started.ceremony);
  });
});

describe('#8932 the order: directory, pending row, prefix query (#9908 item 1)', () => {
  it('the pending row is written after the directory fetch and the checks before the query, and exists when the query leaves', async () => {
    const pat = await personAtA();
    sent = []; pendingAt = [];
    await acceptLinkStart(db, await linkFor(pat));
    expect(registryCalls()).toEqual(['GET /v1/directory', 'POST /v1/identities/suspended']);
    expect(pendingAt).toEqual([0, 1]);
  });

  it('a forged link (check 1) makes the server send nothing but the directory fetch', async () => {
    const pat = await personAtA();
    const { privateKey } = generateKeyPairSync('ed25519');
    const forged = await linkFor(pat, { key: { kid: a.kid, privateJwk: privateKey.export({ format: 'jwk' }) } });
    sent = [];
    expect(await refusal(acceptLinkStart(db, forged))).toBe('LINK_REFUSED');
    expect(registryCalls()).toEqual(['GET /v1/directory']);
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 1, issuer: 'a' });
  });
});

describe('#8932 a fresh directory for each link (at most 10 seconds old, #9908 item 2)', () => {
  it('a link from a server revoked a minute ago is refused, though the background copy (11 seconds old) still shows it joined', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    await refreshDirectory(db);
    fake.setServerState('a', 'revoked');
    await ageDirectory(11);
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
  });

  it('and one suspended a minute ago', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    await refreshDirectory(db);
    fake.setServerState('a', 'suspended');
    await ageDirectory(11);
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 1 });
  });

  it('with the registry down a link is refused (REGISTRY_UNAVAILABLE) when the background copy is older than 10 seconds (11)', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    await refreshDirectory(db);
    await ageDirectory(11);
    fake.setDown(true);
    expect(await refusal(acceptLinkStart(db, token))).toBe('REGISTRY_UNAVAILABLE');
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a failed prefix query is REGISTRY_UNAVAILABLE, and the link is used up', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    fake.failNext('/v1/identities/suspended', 'network');
    expect(await refusal(acceptLinkStart(db, token))).toBe('REGISTRY_UNAVAILABLE');
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryUsedLinkId.count()).toBe(1);
  });
});

describe('#8932 the prefix query', () => {
  it('older suspension: a link for an id suspended long before is refused, by the prefix query', async () => {
    const pat = await personAtA();
    fake.blockIdentity(pat.sub, 'suspended');
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 7 });
  });

  it.each([[2, 2], [0, 0]])('B sends at most prefixLength characters: with prefix_length %i the prefix is %i characters', async (length, chars) => {
    await setPrefixLength(db, length);
    fake.setPrefixLength(length);
    const pat = await personAtA();
    await acceptLinkStart(db, await linkFor(pat));
    const query = sent.find((r) => r.path === '/v1/identities/suspended')!;
    expect((JSON.parse(query.body) as { prefix: string }).prefix).toBe(pat.sub.slice(0, chars));
  });

  it('an empty prefix_length is read from GET /v1/info first, only once the checks before the query passed', async () => {
    await db.$executeRaw`UPDATE registry_state SET prefix_length = NULL`;
    const pat = await personAtA();
    sent = [];
    await acceptLinkStart(db, await linkFor(pat));
    expect(registryCalls()).toEqual(['GET /v1/directory', 'GET /v1/info', 'POST /v1/identities/suspended']);
  });

  it('a prefix_length longer than the registry\'s now is read again from GET /v1/info, stored, and the query asked once more (FIT note 2)', async () => {
    fake.setPrefixLength(1);
    const pat = await personAtA();
    sent = [];
    await acceptLinkStart(db, await linkFor(pat));
    expect(registryCalls()).toEqual(['GET /v1/directory', 'POST /v1/identities/suspended', 'GET /v1/info', 'POST /v1/identities/suspended']);
    const queries = sent.filter((r) => r.path === '/v1/identities/suspended').map((r) => (JSON.parse(r.body) as { prefix: string }).prefix);
    expect(queries).toEqual([pat.sub.slice(0, 2), pat.sub.slice(0, 1)]);
    expect((await readRegistryState(db))?.prefixLength).toBe(1);
  });

  it('if the length read again is still too long, the link is REGISTRY_UNAVAILABLE, and is used up', async () => {
    fake.setPrefixLength(1);
    const pat = await personAtA();
    const toFake = globalThis.fetch;
    // An info answer that still says 2, as a registry part way through lowering its length might.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await toFake(input, init);
      if (!String(input instanceof Request ? input.url : input).endsWith('/v1/info')) return response;
      const info = (await response.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...info, prefixLength: 2 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('REGISTRY_UNAVAILABLE');
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryUsedLinkId.count()).toBe(1);
  });

  it('no request to the registry carries the handle or the whole id', async () => {
    const pat = await personAtA('patricia');
    sent = [];
    await acceptLinkStart(db, await linkFor(pat));
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) {
      expect(`${r.path} ${r.body}`).not.toContain('patricia');
      expect(`${r.path} ${r.body}`).not.toContain(pat.sub);
    }
  });
});

describe('#8932 a link is accepted once; a refused one leaves only its used id', () => {
  it('a link presented twice is refused the second time', async () => {
    const token = await linkFor(await personAtA());
    await acceptLinkStart(db, token);
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    // Refused at check 2, the used id (#9908: the pending row no longer comes first), with the issuer for the admin (FIT note 3).
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 2, issuer: 'a' });
  });

  it('a refused link leaves no pending row and keeps its used jti', async () => {
    const pat = await personAtA();
    fake.blockIdentity(pat.sub, 'suspended');
    await acceptLinkStart(db, await linkFor(pat)).catch(() => undefined);
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryUsedLinkId.count()).toBe(1);
  });

  it('a receipt whose iss is not this server\'s REGISTRY_URL is refused at check 3 (Xan, 8266139612)', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    vi.stubEnv('REGISTRY_URL', 'https://another-registry.example.test');
    setRegistryClientForTests(null);
    const toFake = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      toFake(String(input instanceof Request ? input.url : input).replace('https://another-registry.example.test', fake.url), init)) as typeof fetch;
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(events().find((e) => e.event === 'fed.link.refused')).toMatchObject({ check: 3 });
  });
});

describe('#8932 this server\'s own pool of names (step 8)', () => {
  const principal = (data: { name: string; status?: string; releaseReason?: string | null }) => db.principal.create({
    data: { name: data.name, kind: 'user', status: data.status ?? 'active', ...(data.status === 'released' ? { releasedAt: new Date() } : {}), releaseReason: data.releaseReason ?? null },
  });

  it('a name held here by another account is refused, and the admin\'s line is logged with the issuer and no handle', async () => {
    const pat = await personAtA();
    await principal({ name: 'pat' });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
    const line = lines.find((l) => l.includes('fed.link.handle_taken_here'))!;
    expect(JSON.parse(line)).toMatchObject({ event: 'fed.link.handle_taken_here', issuer: 'a' });
    expect(line).not.toContain('"pat"');
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a name held by a live account of another person is refused; held by this person\'s own account, it goes on (SECURITY P3 5)', async () => {
    const pat = await personAtA();
    const owned = await principal({ name: 'pat' });
    const other = await db.user.create({ data: { email: 'other@example.test', handle: 'pat', identityId: 'f'.repeat(32), principalId: owned.id } });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
    await db.user.update({ where: { id: other.id }, data: { identityId: pat.sub } });
    expect((await acceptLinkStart(db, await linkFor(pat))).handle).toBe('pat');
  });

  it('a name released by a deletion is let through, for the person whose receipt names it', async () => {
    const pat = await personAtA();
    await principal({ name: 'pat', status: 'released', releaseReason: 'deletion' });
    expect((await acceptLinkStart(db, await linkFor(pat))).handle).toBe('pat');
  });

  it('a name released by a rename is refused, with its own log reason', async () => {
    const pat = await personAtA();
    await principal({ name: 'pat', status: 'released', releaseReason: 'rename' });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
    expect(events().some((e) => e.event === 'fed.link.handle_released_by_rename' && e.issuer === 'a')).toBe(true);
  });

  it('a released row with no reason is refused (QAIV)', async () => {
    const pat = await personAtA();
    await principal({ name: 'pat', status: 'released' });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
    expect(events().some((e) => e.event === 'fed.link.handle_released_here')).toBe(true);
  });

  it('an account deleted with an open claim and no receipt: its name is released with no reason, and a link for that name is refused', async () => {
    // #8936 (the deletion that writes `deletion` only with a stored receipt) is not on main yet: this is the row such a deletion leaves.
    const pat = await personAtA();
    await principal({ name: 'pat', status: 'released', releaseReason: null });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
  });

  it('a name released by a displacement is refused: #8937 hands such a name over in its own transaction, never by a link', async () => {
    const pat = await personAtA();
    await principal({ name: 'pat', status: 'released', releaseReason: 'displacement' });
    expect(await refusal(acceptLinkStart(db, await linkFor(pat)))).toBe('LINK_HANDLE_TAKEN_HERE');
  });
});

describe('#8932 logs, the island and the cancel', () => {
  it('the token is in no log line', async () => {
    const pat = await personAtA();
    const good = await linkFor(pat);
    await acceptLinkStart(db, good);
    fake.blockIdentity(pat.sub, 'suspended');
    const refused = await linkFor(pat);
    await acceptLinkStart(db, refused).catch(() => undefined);
    for (const token of [good, refused]) for (const part of token.split('.')) expect(lines.join('\n')).not.toContain(part);
  });

  it('on an island the start refuses and nothing is sent', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    setRegistryClientForTests(null);
    sent = [];
    expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    expect(sent).toEqual([]);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a token that does not parse is refused before anything is stored or sent', async () => {
    sent = [];
    for (const junk of ['', 'a.b.c', 'x'.repeat(40_000), 42, null]) expect(await refusal(acceptLinkStart(db, junk))).toBe('LINK_REFUSED');
    expect(sent).toEqual([]);
    expect(events().filter((e) => e.event === 'fed.link.refused_early').map((e) => e.reason)).toEqual(Array(5).fill('shape'));
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('cancel removes the pending row only when both the link and the ceremony match', async () => {
    const token = await linkFor(await personAtA());
    const { ceremony } = await acceptLinkStart(db, token);
    await cancelLinkStart(db, token, 'x'.repeat(43));
    expect(await db.registryPendingLink.count()).toBe(1);
    // The right ceremony with another token of the same id (its signature changed) is not enough either (SECURITY P3 6).
    const [head, body, signature] = token.split('.') as [string, string, string];
    const altered = `${head}.${body}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
    await cancelLinkStart(db, altered, ceremony);
    expect(await db.registryPendingLink.count()).toBe(1);
    await cancelLinkStart(db, token, ceremony);
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryUsedLinkId.count()).toBe(1);
  });
});

describe('#8932 the edges BLIND named (F1, F3, F5)', () => {
  it('F1: a directory with no stored age is refused as REGISTRY_UNAVAILABLE, never passed on as an invalid date', () => {
    expect(() => fetchedAtFromAge(null, Date.now())).toThrow(RegistryUnavailable);
    expect(() => fetchedAtFromAge(Number.POSITIVE_INFINITY, Date.now())).toThrow(RegistryUnavailable);
    expect(fetchedAtFromAge(10, 1_000_000).getTime()).toBe(990_000);
  });

  it('F3: if removing the pending row fails, the caller still gets the refusal, and the failure is logged', async () => {
    const pat = await personAtA();
    // Refused at check 7, after its row was written (#9908: a link that fails checks 1 to 6 writes none).
    fake.blockIdentity(pat.sub, 'suspended');
    const blocked = await linkFor(pat);
    const original = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    // The first transaction stores the pending row; the second is the cleanup after the refusal.
    const spy = vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) =>
      ++calls === 2 ? Promise.reject(new Error('database gone')) : original(...args)) as typeof db.$transaction);
    try {
      expect(await refusal(acceptLinkStart(db, blocked))).toBe('LINK_REFUSED');
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(events().find((e) => e.event === 'fed.link.pending_cleanup_failed')).toMatchObject({ error: 'Error' });
  });

  it('F5: a start that outlives its link is refused after the checks, and leaves no pending row', async () => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const exp = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number }).exp;
    const toFake = globalThis.fetch;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    try {
      // The clock passes the link's exp while the prefix query (the last call) is out.
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await toFake(input, init);
        // After the answer: the registry signed and checked the call at the real time.
        if (String(input instanceof Request ? input.url : input).endsWith('/v1/identities/suspended')) vi.setSystemTime(exp * 1000 + 1000);
        return response;
      }) as typeof fetch;
      expect(await refusal(acceptLinkStart(db, token))).toBe('LINK_REFUSED');
    } finally {
      vi.useRealTimers();
    }
    expect(registryCalls()).toContain('POST /v1/identities/suspended');
    expect(await db.registryPendingLink.count()).toBe(0);
  });
});

describe('#8932 the writer rule of #9595 and the row\'s length (LOCAL P2, P3)', () => {
  /** Holds `users ... FOR UPDATE` on the account with this identity id, as a merge does, until `release` is called. */
  function holdAccount(identityId: string): { held: Promise<void>; release: () => void; done: Promise<unknown> } {
    let release!: () => void;
    let held!: () => void;
    const heldP = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const done = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE identity_id = ${identityId} FOR UPDATE`;
      held();
      await gate;
    }, { timeout: 20_000 });
    return { held: heldP, release, done };
  }
  const settledWithin = (p: Promise<unknown>, ms: number) =>
    Promise.race([p.then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

  it('P2: the pending row is stored only once a merge holding the account has let it go', async () => {
    const pat = await personAtA();
    await userWithIdentity(pat.sub, 'patlocal');
    const token = await linkFor(pat);
    const lock = holdAccount(pat.sub);
    await lock.held;
    const started = acceptLinkStart(db, token).catch((e: unknown) => e);
    try {
      expect(await settledWithin(started, 500)).toBe(false);
      expect(await db.registryPendingLink.count()).toBe(0);
      // The directory is fetched before the row (#9908); the prefix query waits for it.
      expect(registryCalls()).toEqual(['GET /v1/directory']);
    } finally {
      lock.release();
      await lock.done;
    }
    await started;
    expect(registryCalls()).toEqual(['GET /v1/directory', 'POST /v1/identities/suspended']);
  });

  it('P2: the row of a refused link is removed only once a merge holding the account has let it go', async () => {
    const pat = await personAtA();
    await userWithIdentity(pat.sub, 'patlocal');
    // Refused at check 7, after its row was written (#9908: a link that fails checks 1 to 6 writes none).
    fake.blockIdentity(pat.sub, 'suspended');
    const blocked = await linkFor(pat);
    let lock: ReturnType<typeof holdAccount> | undefined;
    const toFake = globalThis.fetch;
    // The merge takes the account while the prefix query is out: after the insert, before the refusal's delete.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!lock && String(input instanceof Request ? input.url : input).endsWith('/v1/identities/suspended')) {
        lock = holdAccount(pat.sub);
        await lock.held;
      }
      return toFake(input, init);
    }) as typeof fetch;
    const started = acceptLinkStart(db, blocked).catch((e: unknown) => e);
    try {
      expect(await settledWithin(started, 800)).toBe(false);
      expect(await db.registryPendingLink.count()).toBe(1);
    } finally {
      lock?.release();
      await lock?.done;
    }
    expect(await started).toBeInstanceOf(AcceptLinkRefused);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('P3: the row ends 300 seconds after the start when the link\'s exp is later', async () => {
    const pat = await personAtA();
    // Issued 50 s ahead (inside the 60 s iat skew), so its exp is 350 s after the start.
    const issued = new Date(Date.now() + 50_000);
    const token = await linkFor(pat, { now: issued });
    const before = Date.now();
    await acceptLinkStart(db, token);
    const row = await db.registryPendingLink.findFirstOrThrow();
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 300_000 - 1000);
    expect(row.expiresAt.getTime()).toBeLessThan(issued.getTime() + 300_000);
  });
});

describe('#8932 the stored times are UTC whatever the session\'s zone (train 460)', () => {
  // `expires_at` of both tables is a TIMESTAMP without a zone that the client and the sweep read as UTC. A raw parameter is
  // converted by the session's zone; orca1's cluster runs Europe/Berlin, and train 460 saw the row an hour late. Each start here
  // runs through a client whose own connection carries the zone (the #3174 harness); the shared session is never changed.
  const clients: PrismaClient[] = [];
  const zoneClient = (zone: string) => {
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', `-c TimeZone=${zone}`);
    const client = new PrismaClient({ datasourceUrl: url.toString() });
    clients.push(client);
    return client;
  };
  afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.$disconnect())); });

  it.each(['UTC', 'Europe/Berlin', 'Asia/Tokyo', 'America/Los_Angeles'])('%s: the pending row and the used id end when the link says', async (zone) => {
    const pat = await personAtA();
    const token = await linkFor(pat);
    const exp = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number }).exp;
    const zoned = zoneClient(zone);
    expect((await zoned.$queryRaw<Array<{ TimeZone: string }>>`SHOW TIME ZONE`)[0]!.TimeZone).toBe(zone);
    const before = Date.now();
    await acceptLinkStart(zoned, token);
    const row = await db.registryPendingLink.findFirstOrThrow();
    // min(exp, start + 300 s), never an offset away.
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Math.min(exp * 1000, Date.now() + 300_000));
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(Math.min(exp * 1000, before + 300_000) - 1000);
    expect((await db.registryUsedLinkId.findFirstOrThrow()).expiresAt.getTime()).toBe(exp * 1000);
  });
});
