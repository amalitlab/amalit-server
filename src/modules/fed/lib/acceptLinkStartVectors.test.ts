/**
 * amalit-server#8932 (S8a): every published link vector of `@amalit/registry-client` 0.1.2, run through this server's whole start step
 * (`acceptLinkStart`), not through `verifyLink` alone. The registry is a stub that serves the vector's directory and its prefix answer;
 * the clock is the vector's (only `Date` is faked); this server is the vector's `self` with its published key.
 *
 * A bad vector is refused (`LINK_REFUSED`) and leaves no pending row. When it reached the checks, the server's one log line names the
 * vector's check, and one refused at checks 1 to 6 never had a pending row at all (#9908 item 1: the row is written at check 7). A
 * vector the start step refuses before the checks (its shape does not parse: an `org` receipt, a `bind` that is not one entry, an
 * oversize token) sends nothing to the registry. Every good vector is accepted.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { setRegistryClientForTests } from './registryClient.js';
import { setFeedCursor, setPrefixLength } from './registryState.js';
import { AcceptLinkRefused, acceptLinkStart } from './acceptLinkStart.js';

const VECTORS = join(process.cwd(), 'node_modules/@amalit/registry-client/vectors');

interface LinkVector {
  name: string;
  token: string;
  directory: unknown;
  now: string;
  self: string;
  registry: string;
  blocked?: string[];
  jtiSeen?: boolean;
  accepts: { google: boolean; github: boolean; email: boolean; appleTeam?: string };
  expect: 'ok' | { code: string; check?: number };
}

const vectors: LinkVector[] = readdirSync(join(VECTORS, 'link')).sort()
  .map((f) => JSON.parse(readFileSync(join(VECTORS, 'link', f), 'utf8')) as LinkVector)
  // These two are about the age of a directory copy the verifier is HANDED; this server always fetches its own for the link.
  .filter((v) => v.name !== 'bad-stale-directory-61-seconds' && v.name !== 'good-directory-60-seconds-old');

const keys = JSON.parse(readFileSync(join(VECTORS, 'keys.json'), 'utf8')) as { servers: Record<string, { active: { kid: string; privateJwk: object } }> };

const realFetch = globalThis.fetch;
let lines: string[];
let restoreLog: () => void;
let requests: Array<{ path: string; body: string; pending: number }>;

/** The registry, for one vector: its directory, an `info`, and its prefix answer. */
function stubRegistry(v: LinkVector): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    requests.push({ path: url.pathname, body: typeof init?.body === 'string' ? init.body : '', pending: await db.registryPendingLink.count() });
    const json = (body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
    if (url.pathname === '/v1/directory') return json(v.directory, { etag: '"v1"' });
    if (url.pathname === '/v1/info') return json({ name: 'r', version: '1', apiVersions: ['1'], prefixLength: 0, promise: 'p' });
    if (url.pathname === '/v1/identities/suspended') return json({ ids: v.blocked ?? [] });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function configure(v: LinkVector): void {
  const key = keys.servers[v.self]!.active;
  vi.stubEnv('REGISTRY_URL', v.registry);
  vi.stubEnv('REGISTRY_SERVER_ID', v.self);
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...key.privateJwk, kid: key.kid }]));
  vi.stubEnv('GOOGLE_CLIENT_ID', v.accepts.google ? 'g' : '');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', v.accepts.google ? 'g' : '');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', v.accepts.github ? 'h' : '');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', v.accepts.github ? 'h' : '');
  vi.stubEnv('RESEND_API_KEY', v.accepts.email ? 'k' : '');
  vi.stubEnv('EMAIL_FROM', v.accepts.email ? 'noreply@example.test' : '');
  for (const name of ['APPLE_CLIENT_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY']) vi.stubEnv(name, v.accepts.appleTeam ? 'x' : '');
  vi.stubEnv('APPLE_TEAM_ID', v.accepts.appleTeam ?? '');
  setRegistryClientForTests(null);
  globalThis.fetch = stubRegistry(v);
}

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterAll(() => { vi.useRealTimers(); });
beforeEach(async () => {
  await cleanDb(db);
  // The cursor is set (the feed loop's boot pass): the start step asks nothing of the feed.
  await setFeedCursor(db, 0n);
  await setPrefixLength(db, 2);
  requests = [];
  lines = [];
  restoreLog = redirectLogOutput((l) => lines.push(l), 'info');
});
afterEach(() => {
  restoreLog();
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
});

const refusedLine = () => lines.map((l) => JSON.parse(l) as { event?: string; check?: number }).find((l) => l.event === 'fed.link.refused');

describe('#8932 every published link vector, through acceptLinkStart', () => {
  it('there are vectors for each of the eight checks, and good ones', () => {
    const checks = new Set(vectors.flatMap((v) => (v.expect === 'ok' ? [] : [v.expect.check])));
    expect([...checks].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(vectors.filter((v) => v.expect === 'ok').length).toBeGreaterThan(5);
  });

  it.each(vectors.map((v) => [v.name, v] as const))('%s', async (_name, v) => {
    vi.setSystemTime(new Date(v.now));
    configure(v);
    if (v.jtiSeen) {
      const jti = JSON.parse(Buffer.from(v.token.split('.')[1]!, 'base64url').toString()).jti as string;
      await db.registryUsedLinkId.create({ data: { jti, expiresAt: new Date(Date.now() + 300_000) } });
    }
    if (v.expect === 'ok') {
      const started = await acceptLinkStart(db, v.token);
      expect(started.ceremony).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await db.registryPendingLink.count()).toBe(1);
      expect(requests.map((r) => r.path)).toEqual(['/v1/directory', '/v1/identities/suspended']);
      return;
    }
    const error = await acceptLinkStart(db, v.token).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AcceptLinkRefused);
    expect((error as AcceptLinkRefused).code).toBe('LINK_REFUSED');
    expect(await db.registryPendingLink.count()).toBe(0);
    const line = refusedLine();
    if (line) {
      // Reached the checks: the server's line names the vector's check, and only a link past checks 1 to 6 was asked about.
      expect(line.check).toBe(v.expect.check);
      expect(requests.some((r) => r.path === '/v1/identities/suspended')).toBe(v.expect.check! >= 7);
      // #9908 item 1: a link refused at checks 1 to 6 had no pending row at any request, so it never held a merge off.
      if (v.expect.check! <= 6) expect(requests.map((r) => r.pending)).toEqual(requests.map(() => 0));
    } else {
      // Refused before the checks: nothing was sent to the registry.
      expect(requests).toEqual([]);
    }
  });

  it('the vectors refused before the checks are only those whose shape does not parse', async () => {
    const early: string[] = [];
    for (const v of vectors.filter((x) => x.expect !== 'ok')) {
      await cleanDb(db);
      await setFeedCursor(db, 0n);
      vi.setSystemTime(new Date(v.now));
      configure(v);
      requests = [];
      if (v.jtiSeen) {
        const jti = JSON.parse(Buffer.from(v.token.split('.')[1]!, 'base64url').toString()).jti as string;
        await db.registryUsedLinkId.create({ data: { jti, expiresAt: new Date(Date.now() + 300_000) } });
      }
      await acceptLinkStart(db, v.token).catch(() => undefined);
      if (requests.length === 0) early.push(v.name);
      vi.unstubAllEnvs();
    }
    // The hop's claims are not a link's; an `org` receipt has no `sub`; a `bind` that is not one well-formed entry (the shape step parses
    // it with the package's own `bindClaimSchema`). None of them stores a row or reaches the registry. A `jti` already used is refused
    // at check 2 since #9908 (the pending row no longer comes before the checks), after the directory fetch.
    expect(early.sort()).toEqual([
      'bad-1-hop-as-link', 'bad-3-receipt-org', 'bad-7-id-blocked-and-bad-bind',
      'bad-8-apple-empty-team', 'bad-8-apple-no-team', 'bad-8-digest-too-long', 'bad-8-digest-too-short', 'bad-8-extra-member',
      'bad-8-missing-bind', 'bad-8-team-on-google', 'bad-8-team-too-long', 'bad-8-two-entries', 'bad-8-unknown-method',
    ]);
  }, 60_000);
});
