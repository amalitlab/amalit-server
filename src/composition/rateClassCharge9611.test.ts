/**
 * amalit-server#9611 (class issue 1 of 5 under #1793): the CREDENTIALS rows of the shared rate class table, charged by both
 * entrances, LOG_ONLY. Over the real HTTP endpoints (`/graphql`, `/mcp`) so the mount wiring is what is pinned.
 *
 * Acceptance 2 (each charged field adds one), 3 (an alias is charged; a tool once), 4 (a field charged today is not charged a second
 * time), 5 (counted by person, key and address; no sign-in by address only), 6 (LOG_ONLY: the answer is the one it had), 7 (an
 * unreadable policy store refuses, per entrance), 8 (several fields in one request queue, they do not each hold a connection).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { generateId } from '../shared/lib/id.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { admitRate, COUNT_ONLY_SUFFIX } from '../modules/auth/lib/rateLimit/index.js';
import { RATE_CLASSES } from '../modules/auth/lib/rateLimit/config.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { transportRateIdentity } from '../modules/auth/lib/rateLimit/identity.js';
import { createServer } from './server.js';
import { createMcpServerInstance } from './mcp/server.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey, type RateRow } from './rateClassTable.js';
import { withRootFieldClassCharge, type RateTable } from './rateClassCharge.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>;
let server: Server | undefined;
let client: Client | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 961101, githubUsername: 'rate-class-9611', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'CREDENTIALS');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => undefined);
  client = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function post(query: string, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) {
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query }) });
  const j = (await r.json()) as { data?: Record<string, unknown> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
  return j;
}
/** What the limiter has counted for the charged rows (count-only: the bucket class `CREDENTIALS:count`; pass `CREDENTIALS` for a row that refuses) in one dimension: the largest `used` of its rows (one row per keyring alias). */
async function used(dimension: 'principal' | 'key' | 'ip', bucketClass = 'CREDENTIALS:count'): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}

/** One call of each field this issue charges (the arguments only have to pass GraphQL validation: the charge comes before the resolver). */
const CHARGED_CALLS: Record<string, string> = {
  createAgentWebhook: 'mutation { createAgentWebhook(input:{appRef:"x",entryNodeUrn:"x",name:"x"}) { __typename } }',
  createAppKey: 'mutation { createAppKey(appRef:"x") { __typename } }',
  createAppKeyReadingPrivateMemory: 'mutation { createAppKeyReadingPrivateMemory(appRef:"x") { __typename } }', // #9906
  createUserApiKey: 'mutation { createUserApiKey(label:"x") { __typename } }',
  regenerateAppKey: 'mutation { regenerateAppKey(appRef:"x") { __typename } }',
  rotateAgentWebhook: 'mutation { rotateAgentWebhook(id:"x") { __typename } }',
  requestSignInRemoval: 'mutation { requestSignInRemoval(userRef:"x",provider:APPLE,reason:"x") { __typename } }',
  acceptInvitation: 'mutation { acceptInvitation(slug:"x") }',
  approveMergeUsersConsent: 'mutation { approveMergeUsersConsent(proof:"x",source:"x",target:"x") }',
  startConnection: 'mutation { startConnection(orgRef:"x",provider:GMAIL) { __typename } }',
  startImpersonation: 'mutation { startImpersonation(orgRef:"x",userRef:"x") { __typename } }',
};

describe('#9611 every charged GraphQL field adds one to the CREDENTIALS count (acceptance 2)', () => {
  it('the table charges exactly these eleven here (#9907 added requestSignInRemoval, #9906 createAppKeyReadingPrivateMemory), and issueSecretReadClient by its own check', () => {
    const charged = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'charged' && r.fieldClass === 'CREDENTIALS').map(([k]) => k).sort();
    expect(charged).toEqual(Object.keys(CHARGED_CALLS).map((n) => `Mutation.${n}`).sort());
    expect(RATE_CLASS_TABLE.get('Mutation.issueSecretReadClient')).toEqual({ status: 'own-check', fieldClass: 'CREDENTIALS' });
  });
  it.each(Object.entries(CHARGED_CALLS))('%s', async (_name, query) => {
    await post(query);
    expect(await used('principal')).toBe(1);
    expect(await used('ip')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 what is charged once, and what is not charged', () => {
  it('each alias of one request is charged (acceptance 3)', async () => {
    // createUserApiKey succeeds, so every alias runs (a failing non-null root field would stop the serial rest of the mutation).
    await post('mutation { a: createUserApiKey(label:"a") { __typename } b: createUserApiKey(label:"b") { __typename } c: createUserApiKey(label:"c") { __typename } }');
    expect(await used('principal')).toBe(3);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('issueSecretReadClient, charged by its own check since #9611 as CREDENTIALS, is not charged a second time (acceptance 4)', async () => {
    // Called as the resolver, as `resolvers.issueSecretReadClient3998.test.ts` does: the field is in the schema only where signing is on.
    const call = M.issueSecretReadClient({}, { input: { secretRef: 'x', holderKind: 'USER', autoDelete: false, reason: 'r' } }, { db, userId, roles: ['ADMIN'], workerCredential: null });
    await call.catch(() => undefined);
    expect(await used('principal')).toBe(1);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: 'WRITES' } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a field of a later issue, and the four that wait for QAQL, are not charged: the lookup does no database work', async () => {
    for (const q of ['mutation { redeemLaunchGrant(code:"x") { __typename } }', 'mutation { resumeSession(sessionRef:"x") { __typename } }']) await post(q).catch(() => undefined);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'CREDENTIALS' } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 who is counted (acceptance 5)', () => {
  it('by the person and by the address of a signed-in call', async () => {
    await post(CHARGED_CALLS.createAppKey!);
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: { startsWith: 'CREDENTIALS' } }, select: { dimension: true } });
    expect(new Set(rows.map((r) => r.dimension))).toEqual(new Set(['principal', 'ip']));
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call without sign-in is counted by its address only', async () => {
    await post(CHARGED_CALLS.acceptInvitation!, {});
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: { startsWith: 'CREDENTIALS' } }, select: { dimension: true } });
    expect(new Set(rows.map((r) => r.dimension))).toEqual(new Set(['ip']));
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 LOG_ONLY (acceptance 6)', () => {
  it('a call over the limit gets the answer it had before, and is still counted', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { principalLimit: 1, ipLimit: 1, enforcementMode: 'LOG_ONLY' } });
    const first = await post(CHARGED_CALLS.createAppKey!);
    const second = await post(CHARGED_CALLS.createAppKey!);
    expect(second.errors?.[0]?.extensions?.code).toBe(first.errors?.[0]?.extensions?.code);
    expect(JSON.stringify(second.errors?.map((e) => e.message))).toBe(JSON.stringify(first.errors?.map((e) => e.message)));
    expect(second.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

/**
 * Every transaction that reads the rate limit store fails at that read with `error`: the limiter's manifest read, its first, throws.
 * A transaction that never reads it is left alone. (#9673: chosen by what the transaction does, not by the source text of the function that
 * opened it.)
 */
function failRateStoreWith(error: Error) {
  const real = db.$transaction.bind(db) as (...a: unknown[]) => unknown;
  vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
    const body = args[0];
    if (typeof body !== 'function') return real(...args);
    return real((tx: object) => body(new Proxy(tx, {
      get(target, prop) {
        if (prop === 'rateLimitManifest') return { findUnique: () => Promise.reject(error) };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    })), ...args.slice(1));
  }) as never);
}
/** The policy store cannot be read: the read fails like a lost connection. */
const policyStoreDown = () => failRateStoreWith(Object.assign(new Error('connection lost'), { code: 'P1001' }));

/**
 * An MCP server instance with its own table (#9673: the `rateTable` option, so production code carries no test hook), for the
 * signed-in user with the identity the auth middleware gives a call from 203.0.113.7.
 */
async function connectWithTable(table: RateTable): Promise<Client> {
  const auth = { userId, roles: ['ADMIN'], limiterIdentity: transportRateIdentity({ userId, workerCredential: null }, '203.0.113.7') };
  const mcpServer = createMcpServerInstance(auth as never, () => undefined, null, { rateTable: table });
  const c = new Client({ name: 'rate9611', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(remote);
  await c.connect(local);
  return c;
}

describe('#9611 an unreadable limit store refuses the charged calls, even LOG_ONLY (acceptance 7), per entrance', () => {
  it('GraphQL: RATE_LIMITED, and the resolver did not run', async () => {
    policyStoreDown();
    const out = await post(CHARGED_CALLS.createUserApiKey!);
    expect(out.errors?.[0]?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'CREDENTIALS' });
    expect(await db.userApiKey.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('GraphQL: a field no class charges still answers while the store is down', async () => {
    policyStoreDown();
    const out = await post('query { __typename }');
    expect(out.errors).toBeUndefined();
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  const chargedTool = (): RateTable => new Map([...RATE_CLASS_TABLE, [rateKey('MCP', 'amalit_whoami'), { status: 'charged', fieldClass: 'CREDENTIALS', countOnly: true } as RateRow]]);
  async function connect(): Promise<Client> {
    const c = new Client({ name: 'rate9611', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  }
  it('MCP: a tool whose row is charged adds one per call, counted by the person and the address', async () => {
    client = await connectWithTable(chargedTool());
    expect((await client.callTool({ name: 'amalit_whoami', arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: 'amalit_whoami', arguments: {} })).isError).not.toBe(true);
    expect(await used('principal')).toBe(2);
    expect(await used('ip')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('MCP: a tool whose row is not charged is not counted', async () => {
    client = await connect();
    await client.callTool({ name: 'amalit_whoami', arguments: {} });
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'CREDENTIALS' } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('MCP: RATE_LIMITED with the store down, and the handler did not run', async () => {
    client = await connectWithTable(chargedTool());
    policyStoreDown();
    const out = await client.callTool({ name: 'amalit_whoami', arguments: {} });
    expect(out).toMatchObject({ isError: true, structuredContent: { error: { code: 'RATE_LIMITED', fieldClass: 'CREDENTIALS' } } });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 several charged fields in one request (acceptance 8)', () => {
  it('queue on the request: at most one admission transaction is open at a time, and each is counted', async () => {
    const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    let open = 0;
    let most = 0;
    let admissions = 0;
    // An admission is a transaction that reads the limiter's manifest (as `failRateStoreWith` tells them apart, #9781); other work
    // that opens a transaction neither raises `most` nor counts as an admission.
    vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
      const body = args[0];
      if (typeof body !== 'function') return real(...args);
      let admission = false;
      const run = real((tx: object) => body(new Proxy(tx, {
        get(target, prop) {
          if (prop === 'rateLimitManifest' && !admission) { admission = true; open += 1; most = Math.max(most, open); admissions += 1; }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      })), ...args.slice(1));
      return run.finally(() => { if (admission) open -= 1; });
    }) as never);
    // The root fields of a QUERY run together (a mutation's run in series), so the wrapper is called concurrently with one context.
    const table = new Map<string, RateRow>([['Query.probe', { status: 'charged', fieldClass: 'CREDENTIALS' }]]);
    const wrapped = withRootFieldClassCharge({ Query: { probe: async () => 'ok' } }, table).Query.probe as (...a: unknown[]) => Promise<string>;
    const ctx = { db, userId, roles: ['ADMIN'] };
    expect(await Promise.all(Array.from({ length: 12 }, () => wrapped({}, {}, ctx, {})))).toEqual(Array(12).fill('ok'));
    expect(admissions).toBeGreaterThanOrEqual(12);
    expect(most).toBe(1);
    expect(await used('principal', 'CREDENTIALS')).toBe(12);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 review pins: the key dimension, a charged field that cannot be charged, other store failures, an own-check tool', () => {
  const probeTable = new Map<string, RateRow>([['Query.probe', { status: 'charged', fieldClass: 'CREDENTIALS' }]]);
  const probe = (field: unknown) => withRootFieldClassCharge({ Query: { probe: field } }, probeTable).Query.probe as (...a: unknown[]) => Promise<string>;

  it('a user API key and an App key are each counted in the key dimension', async () => {
    await probe(async () => 'ok')({}, {}, { db, userId, roles: ['ADMIN'], apiKeyId: 'k1' }, {});
    expect(await used('key', 'CREDENTIALS')).toBe(1);
    await db.rateLimitBucket.deleteMany({ where: { fieldClass: { startsWith: 'CREDENTIALS' } } });
    await probe(async () => 'ok')({}, {}, { db, appId: 'a1', appKeyId: 'ak1' }, {});
    expect(await used('key', 'CREDENTIALS')).toBe(1);
    const keyRows = await db.rateLimitBucket.findMany({ where: { fieldClass: { startsWith: 'CREDENTIALS' }, dimension: 'key' } });
    expect(keyRows.length).toBeGreaterThan(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  // #9781 (the no-identity skip of #9613): a memory class with no person, App or address to count by is not counted and the call goes
  // on; CREDENTIALS and OUTBOUND keep the limiter's refusal of such a call. Widening the skip to either of them fails the first two.
  it.each(['CREDENTIALS', 'OUTBOUND'] as const)('%s: a call with no person, App or address is refused, and its resolver does not run', async (fieldClass) => {
    const ran = vi.fn(async () => 'ok');
    const wrapped = withRootFieldClassCharge({ Query: { probe: ran } }, new Map<string, RateRow>([['Query.probe', { status: 'charged', fieldClass, countOnly: true }]])).Query.probe as (...a: unknown[]) => Promise<string>;
    await expect(wrapped({}, {}, { db }, {})).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(ran).not.toHaveBeenCalled();
  });
  it('FAN_OUT_READS: the same call is not counted and its resolver runs', async () => {
    const ran = vi.fn(async () => 'ok');
    const wrapped = withRootFieldClassCharge({ Query: { probe: ran } }, new Map<string, RateRow>([['Query.probe', { status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true }]])).Query.probe as (...a: unknown[]) => Promise<string>;
    expect(await wrapped({}, {}, { db }, {})).toBe('ok');
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a charged row with no class, in a table that did not go through the builder, throws', async () => {
    const wrapped = withRootFieldClassCharge({ Query: { probe: async () => 'ok' } }, new Map<string, RateRow>([['Query.probe', { status: 'charged', fieldClass: null }]])).Query.probe as (...a: unknown[]) => Promise<string>;
    await expect(wrapped({}, {}, { db, userId }, {})).rejects.toThrow(/has no class/);
  });

  it('a charged field called without a request context is refused, and its resolver does not run', async () => {
    const ran = vi.fn(async () => 'ok');
    await expect(probe(ran)({}, {}, undefined, {})).rejects.toThrow(/without a request context/);
    expect(ran).not.toHaveBeenCalled();
  });

  it('mounting throws for a charged field that is neither a function nor has a resolve', () => {
    expect(() => probe({ subscribe: () => 1 })).toThrow(/neither a function nor/);
    expect(() => probe(null)).toThrow(/neither a function nor/);
  });

  const failStoreWith = failRateStoreWith;
  it.each([['pool timeout', 'P2024'], ['server closed the connection', 'P1017']])('%s refuses with RATE_LIMITED', async (_n, code) => {
    failStoreWith(Object.assign(new Error('store'), { code }));
    const ran = vi.fn(async () => 'ok');
    await expect(probe(ran)({}, {}, { db, userId, roles: ['ADMIN'] }, {})).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'CREDENTIALS' } });
    expect(ran).not.toHaveBeenCalled();
  });
  // Only an outage (storeUnavailable) is RATE_LIMITED. Any other fault reaches the caller as it is, and the resolver does not run.
  it.each([
    ['a serialization failure', { code: 'P2034' }],
    ['a deadlock', { code: 'P2010', meta: { code: '40P01' } }],
    ['a statement timeout', { code: 'P2010', meta: { code: '57014' } }],
    ['a lock timeout', { code: 'P2010', meta: { code: '55P03' } }],
    ['a programming error', {}],
  ])('%s is not turned into RATE_LIMITED: the same error reaches the caller and the resolver does not run', async (_n, props) => {
    const fault = Object.assign(new Error('store fault'), props);
    failStoreWith(fault); // restored by afterEach's vi.restoreAllMocks()
    const ran = vi.fn(async () => 'ok');
    await expect(probe(ran)({}, {}, { db, userId, roles: ['ADMIN'] }, {})).rejects.toBe(fault);
    expect(ran).not.toHaveBeenCalled();
  });

  it('MCP: a tool whose row is own-check is not charged by the gate (it keeps its own single check)', async () => {
    client = await connectWithTable(new Map([...RATE_CLASS_TABLE, [rateKey('MCP', 'amalit_whoami'), { status: 'own-check', fieldClass: 'CREDENTIALS' } as RateRow]]));
    await client.callTool({ name: 'amalit_whoami', arguments: {} });
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'CREDENTIALS' } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 count only (the amendment): a new row never refuses over a limit, whatever the class mode', () => {
  const countOnlyRow: RateRow = { status: 'charged', fieldClass: 'CREDENTIALS', countOnly: true };
  const plainRow: RateRow = { status: 'charged', fieldClass: 'CREDENTIALS' };
  const call = (row: RateRow) => withRootFieldClassCharge({ Query: { probe: async () => 'ok' } }, new Map([['Query.probe', row]])).Query.probe as (...a: unknown[]) => Promise<string>;
  beforeEach(async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { principalLimit: 1, ipLimit: 1, enforcementMode: 'ENFORCING' } });
  });
  const ctx = () => ({ db, userId, roles: ['ADMIN'] });

  it('every charged row of the real table is count-only', () => {
    for (const [k, r] of RATE_CLASS_TABLE) if (r.status === 'charged') expect(r.countOnly, k).toBe(true);
  });
  it('ENFORCING, over the limit: a count-only row is served and counted', async () => {
    expect(await call(countOnlyRow)({}, {}, ctx(), {})).toBe('ok');
    expect(await call(countOnlyRow)({}, {}, ctx(), {})).toBe('ok');
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
  it('ENFORCING, over the limit: the same call to a row without the flag refuses', async () => {
    // With no address a closed class refuses under ENFORCING at once (the count-only row above is served without one); give it one.
    const withAddress = { ...ctx(), limiterIdentity: { principal: `USER:${userId}`, ip: '203.0.113.5', internal: false } };
    await call(plainRow)({}, {}, withAddress, {});
    await expect(call(plainRow)({}, {}, withAddress, {})).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
  it('ENFORCING over HTTP: a real charged field over the limit gets the answer it had, not RATE_LIMITED', async () => {
    const first = await post(CHARGED_CALLS.createAppKey!);
    const second = await post(CHARGED_CALLS.createAppKey!);
    expect(second.errors?.[0]?.extensions?.code).toBe(first.errors?.[0]?.extensions?.code);
    expect(second.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
  it('an unreadable store still refuses a count-only row', async () => {
    policyStoreDown();
    await expect(call(countOnlyRow)({}, {}, ctx(), {})).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'CREDENTIALS' } });
  });
  it('issueSecretReadClient, newly CREDENTIALS, is counted and not refused over the limit under ENFORCING', async () => {
    const run = () => M.issueSecretReadClient({}, { input: { secretRef: 'x', holderKind: 'USER', autoDelete: false, reason: 'r' } }, { db, userId, roles: ['ADMIN'], workerCredential: null }).catch((e: { extensions?: { code?: string } }) => e);
    await run();
    const second = (await run()) as { extensions?: { code?: string } };
    expect(second?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9611 second amendment: a count-only call never uses up the limit that older calls share', () => {
  const countOnlyRow: RateRow = { status: 'charged', fieldClass: 'CREDENTIALS', countOnly: true };
  const countOnlyCall = withRootFieldClassCharge({ Query: { probe: async () => 'ok' } }, new Map([['Query.probe', countOnlyRow]])).Query.probe as (...a: unknown[]) => Promise<string>;
  const identity = () => ({ principal: `USER:${userId}`, key: 'USER_KEY:k9', ip: '203.0.113.9', internal: false });
  beforeEach(async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { principalLimit: 2, keyLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
  });
  it('past the limit for the person, the key and the address, an older call by the same ones is still served', async () => {
    const ctx = { db, userId, roles: ['ADMIN'], limiterIdentity: identity() };
    for (let i = 0; i < 6; i += 1) expect(await countOnlyCall({}, {}, ctx, {})).toBe('ok');
    expect(await used('principal')).toBe(6);
    expect(await used('key')).toBe(6);
    expect(await used('ip')).toBe(6);
    // The older call: a refusing admission of the class, by the same person, key and address.
    await expect(admitRate(db, 'CREDENTIALS', identity())).resolves.toMatchObject({ admitted: true });
    expect(await used('principal', 'CREDENTIALS')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
  it('the older calls still refuse past their own count', async () => {
    await admitRate(db, 'CREDENTIALS', identity());
    await admitRate(db, 'CREDENTIALS', identity());
    await expect(admitRate(db, 'CREDENTIALS', identity())).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
  it('the count-only suffix cannot make one class name into another (condition 1)', () => {
    const classes: readonly string[] = RATE_CLASSES;
    for (const a of classes) for (const b of classes) expect(`${a}${COUNT_ONLY_SUFFIX}`, `${a}+suffix vs ${b}`).not.toBe(b);
  });
  it('the count-only counter is readable beside the class\'s own, by bucket class (condition 4, 6)', async () => {
    const ctx = { db, userId, roles: ['ADMIN'], limiterIdentity: identity() };
    await countOnlyCall({}, {}, ctx, {});
    await admitRate(db, 'CREDENTIALS', identity());
    const classes = (await db.rateLimitBucket.findMany({ where: { fieldClass: { startsWith: 'CREDENTIALS' } }, select: { fieldClass: true } })).map((r) => r.fieldClass);
    expect(new Set(classes)).toEqual(new Set(['CREDENTIALS', `CREDENTIALS${COUNT_ONLY_SUFFIX}`]));
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
