/**
 * #6356 (follow-up to #5842; ruling QGA B, Holger 2026-12-13) — sessionless `/mcp` counts a JSON-RPC batch per call,
 * holds a tool call's slot until its work settles, and refuses a batch that can never be admitted.
 *
 * Over the real HTTP boundary and the real database. A tool call is held by an exclusive lock on `memories`, which
 * `amalit_list_memories` reads inside its call: the number of statements waiting on that lock is the number of tool
 * calls that ran. The wait ignores any abort signal, so it also stands for a tool that does not look at the signal.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, request as httpRequest, type Server, type ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../test/startServerFixture.js';
import { inFlightStateForTests } from './sessionlessInFlight.js';

// The pins wait on held locks and deadlines; the default 5 s would cut a red pin short of its own assertion.
vi.setConfig({ testTimeout: 30_000 });

let server: Server;
let port: number;
const ENV = ['MCP_SERVING_MODE', 'MCP_MAX_INFLIGHT_PER_PROCESS', 'MCP_MAX_INFLIGHT_PER_PRINCIPAL', 'MCP_CALL_DEADLINE_MS'] as const;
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
  const user = await db.user.create({ data: { id: generateId(), githubId, githubUsername: `ib-${githubId}-${generateId().slice(-6)}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: user.id, role: 'CONTRIBUTOR' } });
  const { rawKey } = await mintUserApiKey(db, { userId: user.id, label: 'test', createdBy: user.id, issuedVia: 'portal' });
  return { userId: user.id, key: rawKey };
}

let alice: { userId: string; key: string };
let bob: { userId: string; key: string };

const heldLocks: Array<() => Promise<void>> = [];
const openClients: ClientRequest[] = [];

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'ib-org', urn: `ib-${suffix}.com` } });
  orgId = org.id;
  alice = await userKey(63561);
  bob = await userKey(63562);
  process.env.MCP_SERVING_MODE = 'sessionless';
  delete process.env.MCP_MAX_INFLIGHT_PER_PROCESS;
  delete process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL;
  delete process.env.MCP_CALL_DEADLINE_MS;
});

afterEach(async () => {
  for (const release of heldLocks.splice(0)) await release();
  for (const client of openClients.splice(0)) client.destroy();
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  // Every slot comes back once the held work has settled; a test that leaves one behind fails here.
  await vi.waitFor(() => expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} }), { timeout: 10_000, interval: 25 });
});

async function lockMemories(): Promise<() => Promise<void>> {
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  let locked!: () => void;
  const taken = new Promise<void>((resolve) => { locked = resolve; });
  const tx = db.$transaction(async (t) => {
    await t.$executeRawUnsafe('LOCK TABLE memories IN ACCESS EXCLUSIVE MODE');
    locked();
    await gate;
  }, { timeout: 60_000 });
  await taken;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    unlock();
    await tx;
  };
  heldLocks.push(release);
  return release;
}

/** How many tool calls are waiting on the `memories` lock in this worker's database: the calls that ran. */
async function toolCallsWaiting(): Promise<number> {
  const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'memories'::regclass
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  return Number(rows[0].n);
}
const untilToolCalls = (n: number) =>
  vi.waitFor(async () => { expect(await toolCallsWaiting()).toBe(n); }, { timeout: 10_000, interval: 25 });
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The answer, or null when none came within `ms`: a request that was admitted and is waiting on the lock. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
const answered = async (promise: Promise<Answer>, ms: number, why: string): Promise<Answer> => {
  const answer = await within(promise, ms);
  expect(answer, why).not.toBeNull();
  return answer!;
};

const listMemories = (id: number | string = 7) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'amalit_list_memories', arguments: {} } });
const listTools = (id: number | string = 2) => ({ jsonrpc: '2.0', id, method: 'tools/list' });

interface Answer { status: number; retryAfter: string | undefined; text: string }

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
  done.catch(() => undefined);
  return { done, client };
}
const post = (body: unknown, key?: string) => send(body, key).done;

/** The JSON-RPC messages of a served answer, whether it came as JSON or as an event stream, by id. */
function messagesById(answer: Answer): Map<unknown, { result?: unknown; error?: { code: number; message: string; data?: unknown } }> {
  const trimmed = answer.text.trim();
  const parsed: unknown[] = trimmed.startsWith('{') || trimmed.startsWith('[')
    ? [JSON.parse(trimmed)].flat()
    : trimmed.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
  return new Map(parsed.flat().map((m) => [(m as { id: unknown }).id, m as never]));
}

const expectInFlightRefused = (answer: Answer, id: number | string | null) => {
  expect(answer.status, answer.text).toBe(429);
  expect(answer.retryAfter).toMatch(/^[1-9]\d*$/);
  expect(JSON.parse(answer.text)).toEqual({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Too many requests in flight. Retry later.', data: { code: 'MCP_IN_FLIGHT_LIMIT' } },
    id,
  });
};
const expectBatchTooLarge = (answer: Answer) => {
  expect(answer.status, answer.text).toBe(400);
  expect(answer.retryAfter).toBeUndefined();
  expect(JSON.parse(answer.text)).toEqual({
    jsonrpc: '2.0',
    error: { code: -32600, message: 'split the batch into smaller requests', data: { code: 'MCP_BATCH_TOO_LARGE' } },
    id: null,
  });
};
const expectServed = (answer: Answer) => expect(answer.status, answer.text).toBe(200);

describe('#6356 acceptance 1: a batch of N calls takes N slots', () => {
  it('a batch of 3 at a per-principal bound of 3 fills it, and the next request is refused', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '3';
    const unlock = await lockMemories();
    const batch = post([listMemories(1), listMemories(2), listMemories(3)], alice.key);
    await untilToolCalls(3);

    expectInFlightRefused(await post(listTools(9), alice.key), 9);
    expectServed(await post(listTools(), bob.key));

    await unlock();
    expectServed(await batch);
  });

  it('the process bound counts the calls of a batch too', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '3';
    const unlock = await lockMemories();
    const batch = post([listMemories(1), listMemories(2), listMemories(3)], alice.key);
    await untilToolCalls(3);

    expectInFlightRefused(await post(listTools(9), bob.key), 9);

    await unlock();
    expectServed(await batch);
  });
});

describe('#6356 acceptance 2: a batch within the limit but over the free slots is refused whole', () => {
  it('with 2 of 3 slots free, a batch of 3 gets the #5842 429 with Retry-After, and none of its calls runs', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '3';
    const unlock = await lockMemories();
    const held = post(listMemories(1), alice.key);
    await untilToolCalls(1);
    const before = inFlightStateForTests();

    expectInFlightRefused(await answered(post([listMemories(2), listMemories(3), listMemories(4)], alice.key), 2_000, 'the batch was admitted and its calls ran'), null);
    await settle(300);
    expect(await toolCallsWaiting()).toBe(1);
    expect(inFlightStateForTests()).toEqual(before);

    await unlock();
    expectServed(await held);
  });

  it('the same over the process bound', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '3';
    const unlock = await lockMemories();
    const held = post(listMemories(1), alice.key);
    await untilToolCalls(1);

    expectInFlightRefused(await answered(post([listMemories(2), listMemories(3), listMemories(4)], bob.key), 2_000, 'the batch was admitted and its calls ran'), null);
    await settle(300);
    expect(await toolCallsWaiting()).toBe(1);

    await unlock();
    expectServed(await held);
  });
});

describe('#6356 acceptance 3: a slot is held while its work runs', () => {
  it('a client that disconnects during its tool call keeps its slot until the call settles', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    const unlock = await lockMemories();
    const held = send(listMemories(1), alice.key);
    await untilToolCalls(1);

    held.client.destroy();
    await settle(500);
    // The work is still waiting on the lock, so it still holds its slot.
    expect(await toolCallsWaiting()).toBe(1);
    expectInFlightRefused(await post(listTools(3), alice.key), 3);
    expectInFlightRefused(await post(listTools(3), bob.key), 3);

    await unlock();
    await vi.waitFor(async () => { expectServed(await post(listTools(), alice.key)); }, { timeout: 5_000, interval: 50 });
  });
});

describe('#6356 acceptance 4: the deadline', () => {
  it('answers a still-connected caller with the typed MCP_CALL_DEADLINE refusal and frees the slot while the ignored work runs on', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    process.env.MCP_CALL_DEADLINE_MS = '400';
    const unlock = await lockMemories();

    const answer = await answered(post(listMemories(1), alice.key), 5_000, 'no answer at the deadline');
    expectServed(answer);
    const entry = messagesById(answer).get(1);
    expect(entry?.result).toBeUndefined();
    expect(entry?.error).toEqual({ code: -32000, message: expect.any(String), data: { code: 'MCP_CALL_DEADLINE' } });
    expect(JSON.stringify(entry)).not.toMatch(/INTERNAL_SERVER_ERROR|requestId|amalit_list_memories|alice|ib-/i);

    // The tool ignored the abort: it is still waiting on the lock, and its slot has been given back once.
    expect(await toolCallsWaiting()).toBe(1);
    expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} });
    expectServed(await post(listTools(), alice.key));

    // Its late end neither answers anyone nor gives a slot back a second time.
    await unlock();
    await settle(300);
    expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} });
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '2';
    const relock = await lockMemories();
    const a = post(listMemories(5), alice.key);
    const b = post(listMemories(6), alice.key);
    await untilToolCalls(2);
    expectInFlightRefused(await post(listTools(7), alice.key), 7);
    await relock();
    await a;
    await b;
  });

  it('in a batch, only the overrunning call carries the refusal', async () => {
    process.env.MCP_CALL_DEADLINE_MS = '400';
    const unlock = await lockMemories();

    const answer = await answered(post([listMemories(1), listTools(2)], alice.key), 5_000, 'no answer at the deadline');
    expectServed(answer);
    const byId = messagesById(answer);
    expect(byId.get(1)?.error?.data).toEqual({ code: 'MCP_CALL_DEADLINE' });
    expect(byId.get(2)?.error).toBeUndefined();
    expect(byId.get(2)?.result).toBeDefined();

    await unlock();
  });
});

/** How many statements are waiting on the `user_api_keys` lock: the requests held in authentication. */
async function authWaiting(): Promise<number> {
  const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'user_api_keys'::regclass
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  return Number(rows[0].n);
}

describe('#6356 security F1 (#6581): before authentication a request holds ONE process slot, whatever it carries', () => {
  it('unauthenticated batches held in authentication leave room for another caller', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '6';
    // Well formed, so the credential lookup runs (and waits on the lock), but no key has this value.
    const unknownKey = `hdr_user_${'0'.repeat(64)}`;
    const unlock = await lockMemories();
    const lockAuth = await (async () => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      let locked!: () => void;
      const taken = new Promise<void>((resolve) => { locked = resolve; });
      const tx = db.$transaction(async (t) => {
        await t.$executeRawUnsafe('LOCK TABLE user_api_keys IN ACCESS EXCLUSIVE MODE');
        locked();
        await gate;
      }, { timeout: 60_000 });
      await taken;
      let done = false;
      const release = async (): Promise<void> => { if (done) return; done = true; open(); await tx; };
      heldLocks.push(release);
      return release;
    })();

    const strangers = [1, 2].map(() => post([listMemories(1), listMemories(2), listMemories(3)], unknownKey));
    await vi.waitFor(async () => { expect(await authWaiting()).toBe(2); }, { timeout: 10_000, interval: 25 });
    expect(inFlightStateForTests(), 'a request still authenticating was charged for every message it carries').toEqual({ process: 2, principals: {} });

    // A third caller is admitted (it waits on the credential lock like the others) rather than refused at the door.
    const caller = post(listTools(9), alice.key);
    expect(await within(caller, 1_000), 'the caller was refused while unauthenticated batches held the process bound').toBeNull();

    await lockAuth();
    for (const answer of await Promise.all(strangers)) expect(answer.status, answer.text).toBe(401);
    expectServed(await caller);
    expect(await toolCallsWaiting()).toBe(0);
    await unlock();
  });

  it('after authentication the rest of a batch is taken under both bounds at once, or the whole batch is refused', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '4';
    const unlock = await lockMemories();
    const held = post([listMemories(1), listMemories(2)], bob.key);
    await untilToolCalls(2);
    const before = inFlightStateForTests();

    // One slot is free before authentication, but the batch needs three: refused whole, nothing runs, nothing kept.
    expectInFlightRefused(await answered(post([listMemories(3), listMemories(4), listMemories(5)], alice.key), 2_000, 'the batch was admitted and its calls ran'), null);
    await settle(300);
    expect(await toolCallsWaiting()).toBe(2);
    expect(inFlightStateForTests()).toEqual(before);

    await unlock();
    expectServed(await held);
  });
});

describe('#6356 acceptance 5: what still holds', () => {
  it('405 holds nothing, subscriptions/listen is refused 400, and a refused request changes no counter', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '2';
    for (const method of ['GET', 'DELETE']) expect((await fetch(`http://127.0.0.1:${port}/mcp`, { method })).status, method).toBe(405);
    expect((await post([listTools(1), { jsonrpc: '2.0', id: 2, method: 'subscriptions/listen' }], alice.key)).status).toBe(400);
    expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} });

    const unlock = await lockMemories();
    const held = post([listMemories(1), listMemories(2)], alice.key);
    await untilToolCalls(2);
    const before = inFlightStateForTests();
    expectInFlightRefused(await post(listTools(3), alice.key), 3);
    expect(inFlightStateForTests()).toEqual(before);
    await unlock();
    expectServed(await held);
  });
});

describe('#6356 acceptance 6: a batch that can never be admitted (QGA B)', () => {
  it('a batch of 4 at a per-caller limit of 3 gets MCP_BATCH_TOO_LARGE, no Retry-After, and none of its calls runs', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '3';
    const unlock = await lockMemories();

    expectBatchTooLarge(await answered(post([listMemories(1), listMemories(2), listMemories(3), listMemories(4)], alice.key), 2_000, 'the batch was admitted and its calls ran'));
    await settle(300);
    expect(await toolCallsWaiting()).toBe(0);
    expect(inFlightStateForTests()).toEqual({ process: 0, principals: {} });
    await unlock();
  });

  it('gives the same answer when every slot is already taken, and changes no counter', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '3';
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '3';
    const unlock = await lockMemories();
    const held = post([listMemories(1), listMemories(2), listMemories(3)], alice.key);
    await untilToolCalls(3);
    const before = inFlightStateForTests();

    const full = await post([listTools(1), listTools(2), listTools(3), listTools(4)], alice.key);
    expectBatchTooLarge(full);
    expect(inFlightStateForTests()).toEqual(before);
    // Decided before authentication: the same bytes with another caller's key, or none.
    expect((await post([listTools(1), listTools(2), listTools(3), listTools(4)], bob.key)).text).toBe(full.text);
    expect((await post([listTools(1), listTools(2), listTools(3), listTools(4)])).text).toBe(full.text);

    await unlock();
    expectServed(await held);
  });

  it('a process bound below the per-caller limit refuses a batch over it the same way', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '2';
    expectBatchTooLarge(await post([listTools(1), listTools(2), listTools(3)], alice.key));
    expectServed(await post([listTools(1), listTools(2)], alice.key));
  });
});
