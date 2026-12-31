/**
 * amalit-server#9839 item 3 (SECURITY delta F5 on #9776): a mailbox-connect start nonce must not be born after End access.
 *
 * Both starts (`POST /auth/{provider}/start`, GraphQL `startConnection`) judged the caller's sign-in without a lock and then wrote
 * the nonce under no anchor. End access holds the person's authority anchor exclusively and deletes the person's unredeemed
 * nonces, so a start that judged the old access number, then wrote after End access committed, left a live nonce: the browser leg
 * redeems it and attaches a mailbox to an org as the person.
 *
 * The race is made deterministic: this test plays End access (the exclusive anchor, the access number up, the nonces deleted)
 * on its own connection, a start made with the old token waits behind the anchor, and the commit lets it through. Real Express
 * app over HTTP, real database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signJwt } from '../../../auth/auth/index.js';
import { authorityAnchorDomain, lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

const ENV_KEYS = ['BASE_URL', 'FRONTEND_URL', 'GMAIL_CLIENT_ID'] as const;
const savedEnv: Record<string, string | undefined> = {};

let server: Server;
let baseUrl: string;
let orgId: string;
let adminId: string;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeServerIfStarted(server);
});

beforeEach(async () => {
  await cleanDb(db);
  process.env.BASE_URL = baseUrl;
  process.env.FRONTEND_URL = 'https://portal.example';
  process.env.GMAIL_CLIENT_ID = 'gmail-client-id.example';
  orgId = (await db.organization.create({ data: { name: 'Race Org', urn: 'race-org-9839' } })).id;
  adminId = (await db.user.create({ data: { githubId: 983901, githubUsername: 'race-admin', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});

const nonces = () => db.authHandoffCode.count({ where: { kind: { startsWith: 'exchange_start' } } });
const flows = () => db.connectionFlow.count();

/**
 * Waits until a session of THIS database waits for THIS person's user anchor (the start, behind the exclusive anchor). `pg_locks` is
 * cluster-wide, so the wait is filtered on the database and on the anchor's own two-key lock (the key scheme of `lockAnchor`): a waiter of
 * another test worker must not release the gate before the start is waiting.
 */
async function waitForAnchorWaiter(): Promise<void> {
  const domain = authorityAnchorDomain('user');
  for (let i = 0; i < 400; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks
       WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND classid::bigint = (hashtext(${domain})::bigint & 4294967295)
         AND objid::bigint = (hashtext(${adminId})::bigint & 4294967295)`;
    if (n > 0n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no start waited for the person\'s anchor');
}

/**
 * Plays End access on the person: holds their anchor exclusively, raises the access number and deletes the unredeemed nonces,
 * and commits only once `during` (the start, begun with the old token) is waiting behind the anchor.
 */
async function endAccessWhile(during: () => Promise<unknown>): Promise<unknown> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const held = new Promise<void>((resolve) => { locked = resolve; });
  const ending = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: adminId }], 'exclusive');
    await tx.$executeRaw`UPDATE users SET access_epoch = access_epoch + 1 WHERE id = ${adminId}`;
    await tx.authHandoffCode.deleteMany({ where: { userId: adminId, redeemedAt: null } });
    locked();
    await gate;
  });
  await held;
  const started = during();
  await waitForAnchorWaiter();
  release();
  await ending;
  return started;
}

describe('amalit-server#9839: a connect start whose sign-in ended while it waited mints no nonce', () => {
  it('REST: POST /auth/gmail/start with the old token, End access committing while it waits, is the bad-token 401 and no nonce exists', async () => {
    const jwt = await signJwt({ sub: adminId, roles: ['READER'] });
    const res = (await endAccessWhile(() => fetch(`${baseUrl}/auth/gmail/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ orgId, redirect: '/' }),
    }))) as Response;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid or expired token' });
    expect(await nonces()).toBe(0);
  });

  it('GraphQL: startConnection with the old token, End access committing while it waits, is refused and leaves no nonce and no flow row', async () => {
    const jwt = await signJwt({ sub: adminId, roles: ['READER'] });
    const res = (await endAccessWhile(() => fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ query: `mutation { startConnection(provider: GMAIL, orgRef: "${orgId}") { authorizeUrl } }` }),
    }))) as Response;
    const body = (await res.json()) as { data?: { startConnection?: unknown } | null; errors?: Array<{ extensions?: { code?: string } }> };
    expect(body.data?.startConnection ?? null).toBeNull();
    expect(body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await nonces()).toBe(0);
    expect(await flows()).toBe(0);
  });

  it('control: the same start with the new number (a sign-in after End access) gets its nonce', async () => {
    await db.$executeRaw`UPDATE users SET access_epoch = 1 WHERE id = ${adminId}`;
    const jwt = await signJwt({ sub: adminId, roles: ['READER'], ae: 1 });
    const res = await fetch(`${baseUrl}/auth/gmail/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ orgId, redirect: '/' }),
    });
    expect(res.status).toBe(200);
    expect(await nonces()).toBe(1);
  });
});
