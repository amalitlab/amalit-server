/**
 * amalit-server#9811 (follow-up of #9786 and #9744): tests only, no behaviour change.
 *
 * 1. The no-identity skip in `chargeClass` reads `!identity.principal && !identity.ip && row.countOnly === true && isRateMemoryClass(...)`.
 *    The two identity terms are each pinned here: a memory-class call with only an address, and one with only a person, is counted once.
 *    Mutants (each shown red): drop `!identity.ip` (the skip then holds for every call with no person, so one with only an address is skipped),
 *    drop `!identity.principal` (the skip then holds for every call with no address, so one with only a person is skipped).
 * 2. The HTTP server's memory counter can be given an injected store (`startRateMemoryCounting(db, { store })` registers the counter the
 *    server's admissions read, by the database client), so the `auth` that reaches the MCP tool gate is read through what the counter
 *    writes: it carries the request's address. Mutant: the tool gate charges with an identity that has no address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { rateMemoryStore, startRateMemoryCounting } from '../modules/auth/lib/rateLimit/index.js';
import { readRateKeys } from '../modules/auth/lib/rateLimit/config.js';
import { rateAlias, type PendingCount } from '../modules/auth/lib/rateLimit/memoryCounts.js';
import { normalizeRateAddress } from '../modules/auth/lib/rateLimit/identity.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { createServer } from './server.js';
import { chargeClass } from './rateClassCharge.js';
import type { RateRow } from './rateClassTable.js';

const COUNTED = 'FAN_OUT_READS:count';
const ROW: RateRow = { status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true };

let server: Server | undefined;
let client: Client | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 981101, githubUsername: 'rate-class-9811', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'FAN_OUT_READS');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => undefined);
  client = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

/** The largest `used` of the rows of one dimension in the count-only bucket class (one row per keyring alias). */
async function used(dimension: string): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: COUNTED, dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}
const charge = (identity: { principal?: string; ip?: string }) => chargeClass({}, { db, workerCredential: null, limiterIdentity: { internal: false, ...identity } }, 'Query', 'probe', { table: new Map([['Query.probe', ROW]]) });

describe('#9811 (1) the no-identity skip needs both terms: a call with an address only, or a person only, is counted', () => {
  it('an address and no person is counted once, in the address dimension', async () => {
    await charge({ ip: '203.0.113.7' });
    expect(await used('ip')).toBe(1);
    expect(await used('principal')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a person and no address is counted once, in the person dimension', async () => {
    await charge({ principal: `USER:${userId}` });
    expect(await used('principal')).toBe(1);
    expect(await used('ip')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('control: neither is not counted and is not refused', async () => {
    await expect(charge({})).resolves.toBeUndefined();
    expect(await db.rateLimitBucket.count({ where: { fieldClass: COUNTED } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9811 (2) the auth that reaches the MCP tool gate carries the request address (an injected store on the server\'s counter)', () => {
  it('a tool call over HTTP is counted for the person and for the address the request came from', async () => {
    const written: PendingCount[] = [];
    const real = rateMemoryStore(db);
    const memory = await startRateMemoryCounting(db, { store: { readPolicies: () => real.readPolicies(), write: async (batch) => { written.push(...batch); } } });
    try {
      client = new Client({ name: 'rate9811', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      expect((await client.callTool({ name: 'amalit_search', arguments: { query: 'x' } })).isError).not.toBe(true);
      expect(memory.counter.size, 'the call was counted in memory, so the store below sees it').toBeGreaterThan(0);
      await memory.flushNow();
    } finally {
      await memory.stop();
    }
    const counted = written.filter((c) => c.bucketClass === COUNTED);
    expect(counted.map((c) => c.dim).sort()).toEqual(['ip', 'principal']);
    // The address is the request's own (the client connected from loopback), as the limiter names it, under every keyring alias.
    const subject = normalizeRateAddress('127.0.0.1')!;
    const expected = new Map([...readRateKeys().keys].map(([id, key]) => [id, rateAlias(id, key, COUNTED, 'ip', subject)] as const));
    expect(counted.find((c) => c.dim === 'ip')!.aliases).toEqual(expected);
    const person = new Map([...readRateKeys().keys].map(([id, key]) => [id, rateAlias(id, key, COUNTED, 'principal', `USER:${userId}`)] as const));
    expect(counted.find((c) => c.dim === 'principal')!.aliases).toEqual(person);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
