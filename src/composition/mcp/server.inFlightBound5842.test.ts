/**
 * #5842 (MCP scale T3, rulings QBH/QBI/QBJ A) — sessionless `/mcp` bounds the requests in flight, per process and per
 * principal.
 *
 * Over the real HTTP boundary and the real database. A request is held in flight by an exclusive table lock: on
 * `memories` it waits inside its tool call (after authentication), on `user_api_keys` it waits inside authentication.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, request as httpRequest, type Server, type ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../test/startServerFixture.js';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { handleMcpSessionlessRequest } from './server.js';
import { inFlightStateForTests, resetInFlightRefusalLogForTests } from './sessionlessInFlight.js';

let server: Server;
let port: number;
const ENV = ['MCP_SERVING_MODE', 'MCP_MAX_INFLIGHT_PER_PROCESS', 'MCP_MAX_INFLIGHT_PER_PRINCIPAL'] as const;
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await closeServerIfStarted(server);
});

let orgId: string;

async function userKey(githubId: number): Promise<{ userId: string; key: string }> {
  const user = await db.user.create({ data: { id: generateId(), githubId, githubUsername: `if-${githubId}-${generateId().slice(-6)}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: user.id, role: 'CONTRIBUTOR' } });
  const { rawKey } = await mintUserApiKey(db, { userId: user.id, label: 'test', createdBy: user.id, issuedVia: 'portal' });
  return { userId: user.id, key: rawKey };
}

let alice: { userId: string; key: string };
let bob: { userId: string; key: string };

/** Releases of every table lock still held, so a failed assertion never leaves the database locked. */
const heldLocks: Array<() => Promise<void>> = [];
const openClients: ClientRequest[] = [];

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'if-org', urn: `if-${suffix}.com` } });
  orgId = org.id;
  alice = await userKey(58421);
  bob = await userKey(58422);
  process.env.MCP_SERVING_MODE = 'sessionless';
  delete process.env.MCP_MAX_INFLIGHT_PER_PROCESS;
  delete process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL;
});

afterEach(async () => {
  for (const release of heldLocks.splice(0)) await release();
  for (const client of openClients.splice(0)) client.destroy();
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

async function lockTable(table: 'memories' | 'user_api_keys' | 'app_members'): Promise<() => Promise<void>> {
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  let locked!: () => void;
  const taken = new Promise<void>((resolve) => { locked = resolve; });
  const tx = db.$transaction(async (t) => {
    await t.$executeRawUnsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    locked();
    await gate;
  }, { timeout: 60_000 });
  await taken;
  const release = async (): Promise<void> => { unlock(); await tx; };
  heldLocks.push(release);
  return release;
}

/** How many statements are waiting for a lock on `table` in this worker's database. */
async function waitersOn(table: string): Promise<number> {
  const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = '${table}'::regclass
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  return Number(rows[0].n);
}
const untilWaiters = (table: string, n: number) =>
  vi.waitFor(async () => { expect(await waitersOn(table)).toBe(n); }, { timeout: 10_000, interval: 25 });

const listMemories = (id: number | string = 7) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'amalit_list_memories', arguments: {} } });
const listTools = (id: number | string = 2) => ({ jsonrpc: '2.0', id, method: 'tools/list' });

interface Answer { status: number; retryAfter: string | undefined; text: string }

/** One POST on its own connection, with the client request exposed so a test can disconnect it. */
function send(body: unknown, key?: string): { done: Promise<Answer>; client: ClientRequest } {
  const payload = JSON.stringify(body);
  let client!: ClientRequest;
  const done = new Promise<Answer>((resolve, reject) => {
    client = httpRequest({
      host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false,
      headers: {
        accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload), 'mcp-protocol-version': '2025-06-18',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'], text }));
      res.on('error', reject);
    });
    client.on('error', reject);
    client.end(payload);
  });
  openClients.push(client);
  done.catch(() => undefined); // a disconnected request rejects; the test that disconnects does not await it
  return { done, client };
}
const post = (body: unknown, key?: string) => send(body, key).done;

const expectRefused = (answer: Answer, id: number | string | null) => {
  expect(answer.status, answer.text).toBe(429);
  expect(answer.retryAfter).toMatch(/^[1-9]\d*$/);
  expect(JSON.parse(answer.text)).toEqual({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Too many requests in flight. Retry later.', data: { code: 'MCP_IN_FLIGHT_LIMIT' } },
    id,
  });
};
const expectServed = (answer: Answer) => expect(answer.status, answer.text).toBe(200);

describe('#5842 per-principal bound', () => {
  it('refuses the request over the bound with 429, Retry-After and its own code; another principal is served; a finished request frees its slot', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '2';
    const unlock = await lockTable('memories');
    const first = post(listMemories(1), alice.key);
    const second = post(listMemories(2), alice.key);
    await untilWaiters('memories', 2);

    expectRefused(await post(listTools(3), alice.key), 3);
    expectServed(await post(listTools(), bob.key));

    await unlock();
    expectServed(await first);
    expectServed(await second);
    expectServed(await post(listTools(), alice.key));
  });

  it('counts a user across their keys, and an App key as its own principal', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    const other = await mintUserApiKey(db, { userId: alice.userId, label: 'second', createdBy: alice.userId, issuedVia: 'portal' });
    const app = await createDbAppWithKey(db, 'if-app', orgId);
    const unlock = await lockTable('memories');
    const held = post(listMemories(1), alice.key);
    await untilWaiters('memories', 1);

    expectRefused(await post(listTools(3), other.rawKey), 3);
    expectServed(await post(listTools(), app.rawKey));

    await unlock();
    expectServed(await held);
  });
});

describe('#5842 per-process bound', () => {
  it('refuses any principal, and a request with no credential, once the process is full', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const unlock = await lockTable('memories');
    const held = post(listMemories(1), alice.key);
    await untilWaiters('memories', 1);

    expectRefused(await post(listTools(3), bob.key), 3);
    expectRefused(await post(listTools(3)), 3);

    await unlock();
    expectServed(await held);
    expectServed(await post(listTools(), bob.key));
    expect((await post(listTools())).status).toBe(401);
  });

  it('counts a request from its arrival: one still authenticating holds a slot', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const unlock = await lockTable('user_api_keys');
    const held = post(listTools(1), alice.key);
    await untilWaiters('user_api_keys', 1);

    // Refused without waiting for the locked credential table, so before authentication.
    const next = await Promise.race([post(listTools(3), bob.key), new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000))]);
    expect(next, 'the second request was not refused before authentication').not.toBeNull();
    expectRefused(next!, 3);

    await unlock();
    expectServed(await held);
  });
});

describe('#5842 the refusal', () => {
  it('is byte-identical for either bound and any principal, and names no principal and no count', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    const unlock = await lockTable('memories');
    const heldAlice = post(listMemories(1), alice.key);
    const heldBob = post(listMemories(1), bob.key);
    await untilWaiters('memories', 2);

    const overOwnA = await post(listTools(3), alice.key);
    const overOwnB = await post(listTools(3), bob.key);
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '2';
    const overProcess = await post(listTools(3), bob.key);

    expectRefused(overOwnA, 3);
    expect(overOwnB.text).toBe(overOwnA.text);
    expect(overProcess.text).toBe(overOwnA.text);
    expect(new Set([overOwnA.retryAfter, overOwnB.retryAfter, overProcess.retryAfter]).size).toBe(1);

    await unlock();
    expectServed(await heldAlice);
    expectServed(await heldBob);
  });

  it('answers id null for a batch', async () => {
    // #6356: a batch takes one slot per call, and one larger than the bound is refused as too large; so the bound is 2
    // and one held call leaves one slot for a batch of two.
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '2';
    const unlock = await lockTable('memories');
    const held = post(listMemories(1), alice.key);
    await untilWaiters('memories', 1);

    expectRefused(await post([listTools(3), listTools(4)], bob.key), null);
    // A method this path answers 405 holds nothing, so a full process does not change that answer.
    for (const method of ['GET', 'DELETE']) expect((await fetch(`http://127.0.0.1:${port}/mcp`, { method })).status, method).toBe(405);

    await unlock();
    expectServed(await held);
  });
});

describe('#5842 a refusal is visible to operators', () => {
  it('logs which bound was met and its value, at most one line per bound per interval, naming no principal', async () => {
    resetInFlightRefusalLogForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lines = () => warn.mock.calls.filter(([line]) => line === '[mcp] mcp_in_flight_limit').map(([, fields]) => fields);
    try {
      process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
      const unlock = await lockTable('memories');
      const held = post(listMemories(1), alice.key);
      await untilWaiters('memories', 1);
      for (let i = 0; i < 3; i += 1) expectRefused(await post(listTools(3), alice.key), 3);
      expect(lines()).toEqual([{ event: 'mcp_in_flight_limit', bound: 'principal', limit: 1, refused: 1 }]);

      process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
      expectRefused(await post(listTools(3), bob.key), 3);
      expect(lines()[1]).toEqual({ event: 'mcp_in_flight_limit', bound: 'process', limit: 1, refused: 1 });

      // Past the interval, the next line carries what was refused without a line of its own.
      const later = Date.now() + 60_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      delete process.env.MCP_MAX_INFLIGHT_PER_PROCESS;
      expectRefused(await post(listTools(3), alice.key), 3);
      expect(lines()[2]).toEqual({ event: 'mcp_in_flight_limit', bound: 'principal', limit: 1, refused: 3 });

      await unlock();
      expectServed(await held);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('#5842 a request abandoned before dispatch', () => {
  // Authentication does not read `app_members` (principal preparation does) or `memories` (the tool call does), so a
  // waiter on one says how far the request went.
  type Table = 'user_api_keys' | 'app_members' | 'memories';
  /** Holds a tool call at `heldAt`, lets the client leave or stay, and counts who then waits on `reached`. */
  const run = async (heldAt: Table, reached: Table, disconnect: boolean): Promise<number> => {
    const unlockReached = await lockTable(reached);
    const unlockHeld = await lockTable(heldAt);
    const held = send(listMemories(1), alice.key);
    await untilWaiters(heldAt, 1);
    if (disconnect) {
      held.client.destroy();
      await vi.waitFor(() => expect(inFlightStateForTests().process).toBe(0), { timeout: 5_000, interval: 10 });
    }
    await unlockHeld();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const waiting = await waitersOn(reached);
    await unlockReached();
    if (!disconnect) expectServed(await held.done);
    return waiting;
  };

  it('controls: a client that stays reaches its preparation and then its tool', async () => {
    expect(await run('user_api_keys', 'app_members', false)).toBe(1);
    expect(await run('app_members', 'memories', false)).toBe(1);
  });

  it('left during authentication: nothing more is read for it', async () => {
    expect(await run('user_api_keys', 'app_members', true)).toBe(0);
  });

  it('left during preparation: its tool is never reached', async () => {
    expect(await run('app_members', 'memories', true)).toBe(0);
  });
});

describe('#5842 slots are freed', () => {
  it('when the client disconnects during its tool call', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const unlock = await lockTable('memories');
    const held = send(listMemories(1), alice.key);
    await untilWaiters('memories', 1);
    expectRefused(await post(listTools(3), alice.key), 3);

    held.client.destroy();
    // #6356: the tool call keeps its slot while its abandoned work still waits on the lock (it was freed at the response's
    // close before), and gives it back when that work settles.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expectRefused(await post(listTools(3), alice.key), 3);
    await unlock();
    await vi.waitFor(async () => { expectServed(await post(listTools(), alice.key)); }, { timeout: 5_000, interval: 50 });
  });

  it('when the client disconnects during authentication, before its principal is known: neither bound leaks', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const unlock = await lockTable('user_api_keys');
    const held = send(listTools(1), alice.key);
    await untilWaiters('user_api_keys', 1);
    held.client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await unlock();

    // The abandoned request goes on past authentication; give it time to claim (and wrongly keep) a principal slot.
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (let i = 0; i < 3; i += 1) expectServed(await post(listTools(), alice.key));
  });

  it('when the client had already left before the request was taken, so no close is ever signalled', async () => {
    const res = Object.assign(new EventEmitter(), { destroyed: true, writableEnded: false, locals: {}, setHeader: () => undefined, status: () => res, json: () => res });
    const req = { method: 'POST', headers: {}, body: listTools(), protocol: 'http', get: () => 'localhost' };
    await handleMcpSessionlessRequest(req as unknown as Request, res as unknown as Response);
    expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} });
  });

  it('after refusals and errors: a 401, a typed 400 and a 429 each give back what they took', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    for (let i = 0; i < 3; i += 1) {
      expect((await post(listTools())).status).toBe(401);
      expect((await post({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen' }, alice.key)).status).toBe(400);
      expectServed(await post(listTools(), alice.key));
    }
    const unlock = await lockTable('memories');
    const held = post(listMemories(1), alice.key);
    await untilWaiters('memories', 1);
    for (let i = 0; i < 3; i += 1) expectRefused(await post(listTools(3), bob.key), 3);
    await unlock();
    expectServed(await held);
    expectServed(await post(listTools(), bob.key));
  });
});

describe('#5842 the sessionful path is unchanged', () => {
  it('serves past both bounds while MCP_SERVING_MODE is unset', async () => {
    delete process.env.MCP_SERVING_MODE;
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } };
    const unlock = await lockTable('user_api_keys');
    const first = post(initialize, alice.key);
    const second = post(initialize, alice.key);
    await untilWaiters('user_api_keys', 2);
    await unlock();
    expectServed(await first);
    expectServed(await second);
  });
});
