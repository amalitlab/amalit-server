/**
 * amalit-server#8929 (S9) — what the tests of receiving suspensions share: a server that joined the registry's fake, users that
 * hold an identity id, a feed answer the test scripts, and a clock for the two ages the server reads (the directory copy's and the
 * registry's last word).
 */
import { vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';
import { mountPushRoutes } from '../api/pushRoutes.js';
import express from 'express';
import type { Server } from 'node:http';

export const realFetch = globalThis.fetch;

export interface JoinedFake {
  fake: FakeRegistry;
  kid: string;
  /** Every request URL the server sent the registry, in order (the fake's own log has no query). */
  requests: string[];
}

/** A clean database and a server `eu` joined to a fresh fake (with `canSuspend` when asked: amalit-server#8935). `feed` may rewrite the answer of `GET /v1/identities/changes`. */
export async function joinFake(feed?: (real: Response, url: URL) => Promise<Response>, opts: { canSuspend?: boolean } = {}): Promise<JoinedFake> {
  await cleanDb(db);
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu', canSuspend: opts.canSuspend });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', '');
  setRegistryClientForTests(null);
  const requests: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    // Anything that is not the registry (a test's own call to a route it mounted) goes where it was going.
    if (!url.href.startsWith(fake.url)) return realFetch(input, init);
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
    const real = await fake.fetch(input, init);
    return feed && url.pathname === '/v1/identities/changes' && url.search ? feed(real, url) : real;
  }) as typeof fetch;
  fillFedSlots();
  return { fake, kid, requests };
}

export function leaveFake(): void {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
}

export const identityOf = (n: number): string => n.toString(16).padStart(32, '0');

/** A live user that holds the identity id `identityId`. */
export async function userWithIdentity(identityId: string, handle: string) {
  return db.user.create({ data: { email: `${handle}@example.test`, handle, identityId } });
}

/** An open pending link for `identityId`. */
export async function pendingLinkFor(identityId: string, jti: string) {
  return db.registryPendingLink.create({
    data: {
      jti, identityId, expiresAt: new Date(Date.now() + 3_600_000), linkHash: `lh-${jti}`, ceremonyHash: `ch-${jti}`, proofMethod: 'email',
    },
  });
}

/** The feed cursor as a number, or null while it is unset. */
export async function cursorOf(): Promise<number | null> {
  const row = await db.registryState.findUnique({ where: { id: 1 } });
  return row?.feedCursor == null ? null : Number(row.feedCursor);
}

export async function setCursor(n: number): Promise<void> {
  await db.$executeRaw`INSERT INTO registry_state (id, feed_cursor) VALUES (1, ${BigInt(n)}) ON CONFLICT (id) DO UPDATE SET feed_cursor = EXCLUDED.feed_cursor`;
}

/** Makes the copy of the directory `seconds` old. */
export async function ageDirectory(seconds: number): Promise<void> {
  await db.$executeRaw`UPDATE registry_state SET directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC' - make_interval(secs => ${seconds})`;
}

/** Makes the registry's last word `seconds` old (null: never). */
export async function ageWord(seconds: number | null): Promise<void> {
  if (seconds === null) await db.$executeRaw`UPDATE registry_state SET last_registry_word_at = NULL`;
  else await db.$executeRaw`UPDATE registry_state SET last_registry_word_at = clock_timestamp() AT TIME ZONE 'UTC' - make_interval(secs => ${seconds})`;
}

/** Answers `GET /v1/identities/changes?since=n` with exactly `answer` (what a restored registry could say). */
export const scriptedFeed = (answer: (since: number) => { changes: Array<{ seq: number; id: string; change: 'suspended' | 'lifted' }>; last: number }) =>
  async (_real: Response, url: URL): Promise<Response> =>
    new Response(JSON.stringify(answer(Number(url.searchParams.get('since')))), { status: 200, headers: { 'content-type': 'application/json' } });

/** The push route on a bare app with the JSON parser the server's frame gives it. `post` sends a body; `close` ends the listener. */
export async function startPushApp(): Promise<{ post: (body: unknown) => Promise<Response>; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  mountPushRoutes(app);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    post: (body) => fetch(`${base}/fed/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
