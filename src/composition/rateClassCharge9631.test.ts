/**
 * amalit-server#9631 (a sixth class, SESSION_CREDENTIALS, QAQL a): the four calls that restart and resume workers
 * (`redeemLaunchGrant`, `redeemRelaunchGrant`, `reissueSessionCredential`, `resumeSession`) count in a class of their own, LOG_ONLY on every
 * server, in the counter of their own (`SESSION_CREDENTIALS:count`), and nothing of them reaches CREDENTIALS.
 * Acceptance 1 (each call adds one, to the new class only), 2 (a database with five rows gets the sixth by its migration, log-only, no other
 * row changed), 3 (the policy admin handles the class), 4 (log-only: the answer is the one it had), 5 (an unreadable policy refuses), 6 (41
 * workers restarting twice stay under the numbers); and the second amendment of #9611 (count-only calls never make an older call refuse).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { admitRate, seedRateConfig, type RateTx } from '../modules/auth/lib/rateLimit/index.js';
import { DEFAULTS, RATE_CLASSES } from '../modules/auth/lib/rateLimit/config.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { MCP_SURFACE_PRINCIPALS } from '../shared/test/mcpSurfacePrincipals.js';
import { createMcpServerInstance } from './mcp/server.js';
import { createServer } from './server.js';
import { RATE_CLASS_TABLE } from './rateClassTable.js';

const CALLS: Record<string, string> = {
  redeemLaunchGrant: 'mutation { redeemLaunchGrant(input:{id:"x",launchGrant:"y",hostId:"h"}) { __typename } }',
  redeemRelaunchGrant: 'mutation { redeemRelaunchGrant(input:{relaunchGrant:"y",hostId:"h",sessionId:"s"}) { __typename } }',
  reissueSessionCredential: 'mutation { reissueSessionCredential(sessionId:"s") { __typename } }',
  resumeSession: 'mutation { resumeSession(input:{}) { __typename } }',
};
const ring = process.env.RATE_LIMIT_KEYRING;
let server: Server | undefined;
let base = '';
let token = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 963101, githubUsername: 'rate-class-9631', roles: ['ADMIN'] } });
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'SESSION_CREDENTIALS');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (ring !== undefined) process.env.RATE_LIMIT_KEYRING = ring;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function post(query: string, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) {
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query }) });
  return (await r.json()) as { data?: Record<string, unknown> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
}
async function used(bucketClass: string, dimension: 'principal' | 'key' | 'ip' = 'principal'): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}

describe('#9631 the class and its policy row', () => {
  it('the class is the second of six, with the numbers of QAQT a, and the table charges the four calls to it, count-only', () => {
    expect(RATE_CLASSES).toHaveLength(6);
    expect(RATE_CLASSES[1]).toBe('SESSION_CREDENTIALS');
    expect(DEFAULTS.SESSION_CREDENTIALS).toEqual({ windowSeconds: 900, principalLimit: 200, keyLimit: 200, ipLimit: 400 });
    for (const n of Object.keys(CALLS)) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`), n).toEqual({ status: 'charged', fieldClass: 'SESSION_CREDENTIALS', countOnly: true });
  });
  it('a new database is seeded with the row LOG_ONLY, also where CREDENTIALS is ENFORCING', async () => {
    const row = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'SESSION_CREDENTIALS' } });
    expect([row.enforcementMode, row.principalLimit, row.keyLimit, row.ipLimit, row.windowSeconds]).toEqual(['LOG_ONLY', 200, 200, 400, 900]);
    // The same seed with the env choosing ENFORCING for CREDENTIALS (#8333): it reaches that class only, never the new one.
    await cleanDb(db);
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCING');
    await seedRateConfig(db as unknown as RateTx);
    const credentials = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'CREDENTIALS' } });
    const seeded = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'SESSION_CREDENTIALS' } });
    expect(credentials.enforcementMode).toBe('ENFORCING');
    expect([seeded.enforcementMode, seeded.principalLimit, seeded.keyLimit, seeded.ipLimit, seeded.windowSeconds]).toEqual(['LOG_ONLY', 200, 200, 400, 900]);
  });
});

describe('#9631 each call adds one to the new class and nothing to CREDENTIALS (acceptance 1)', () => {
  it.each(Object.entries(CALLS))('%s', async (_name, query) => {
    await post(query);
    expect(await used('SESSION_CREDENTIALS:count', 'principal')).toBe(1);
    expect(await used('SESSION_CREDENTIALS:count', 'ip')).toBe(1);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'CREDENTIALS' } } })).toBe(0);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: 'SESSION_CREDENTIALS' } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call without sign-in is counted by its address only', async () => {
    await post(CALLS.redeemLaunchGrant!, {});
    expect(await used('SESSION_CREDENTIALS:count', 'ip')).toBe(1);
    expect(await used('SESSION_CREDENTIALS:count', 'principal')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9631 LOG_ONLY and ENFORCING (acceptance 4, and the second amendment of #9611)', () => {
  it('log-only: a call over the limit gets the answer it had before, and is still counted', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'SESSION_CREDENTIALS' }, data: { principalLimit: 1, ipLimit: 1 } });
    const first = await post(CALLS.reissueSessionCredential!);
    const second = await post(CALLS.reissueSessionCredential!);
    expect(JSON.stringify(second.errors?.map((e) => e.message))).toBe(JSON.stringify(first.errors?.map((e) => e.message)));
    expect(second.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('SESSION_CREDENTIALS:count')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('enforcing: calls past the limit are answered, and an exact call of the class by the same person is not refused for them', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'SESSION_CREDENTIALS' }, data: { principalLimit: 2, ipLimit: 2, keyLimit: 2, enforcementMode: 'ENFORCING' } });
    for (let i = 0; i < 4; i++) expect((await post(CALLS.reissueSessionCredential!)).errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('SESSION_CREDENTIALS:count')).toBe(4);
    expect(await used('SESSION_CREDENTIALS')).toBe(0);
    // The same person, past the limit by count-only calls, still makes an exact call of the class: it is admitted and counted in the exact bucket.
    const person = { principal: 'enforcing-person', key: 'enforcing-key', ip: '203.0.113.7', internal: false };
    for (let i = 0; i < 4; i++) await admitRate(db, 'SESSION_CREDENTIALS', person, 1, true);
    const exact = await admitRate(db, 'SESSION_CREDENTIALS', person, 1, false);
    expect(exact.admitted).toBe(true);
    expect(await used('SESSION_CREDENTIALS')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9631 an unreadable policy refuses the calls, even LOG_ONLY (acceptance 5)', () => {
  it.each(Object.entries(CALLS))('%s: RATE_LIMITED, and the resolver did not run', async (_name, query) => {
    const real = db.$transaction.bind(db) as (...a: unknown[]) => unknown;
    vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'function' && String(args[0]).includes('admitRateInTx')) return Promise.reject(Object.assign(new Error('connection lost'), { code: 'P1001' }));
      return real(...args);
    }) as never);
    const out = await post(query);
    expect(out.errors?.[0]?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'SESSION_CREDENTIALS' });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('no tool of the MCP list is in the class, because the one MCP twin, amalit_resume_session, is switched off (#3082): the GraphQL entrance is the only one', async () => {
    for (const [k, row] of RATE_CLASS_TABLE) if (k.startsWith('MCP.')) expect(row.fieldClass, k).not.toBe('SESSION_CREDENTIALS');
    // The runtime fact the line above rests on, for every kind of principal: the tool is not listed, and a call is the SDK's unknown-tool answer,
    // so it reaches no resolver. Turning the tool on is a code change that must give it a row of its own (this test, and the 9611 source pin, fail first).
    for (const auth of Object.values(MCP_SURFACE_PRINCIPALS)) {
      const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
      const client = new Client({ name: 'rate-class-9631', version: '1' });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(remote);
      await client.connect(local);
      try {
        expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('amalit_resume_session');
        const answer = await client.callTool({ name: 'amalit_resume_session', arguments: {} }).then((r) => r, (e: unknown) => e);
        const refused = answer instanceof Error || (answer as { isError?: boolean }).isError === true;
        expect(refused).toBe(true);
        expect(JSON.stringify(answer instanceof Error ? answer.message : answer)).toMatch(/not found|unknown|disabled|no such/i);
        expect(await used('SESSION_CREDENTIALS:count')).toBe(0);
      } finally { await client.close(); await server.close(); }
    }
  });
});

describe('#9631 41 workers restarting twice in one window (acceptance 6)', () => {
  // The arithmetic of the fleet against the defaults, through admitRate with one synthetic identity; how each call is charged is pinned above.
  it('stay under every number of the class, counted by one person, one key and one address', async () => {
    const identity = { principal: 'fleet-person', key: 'fleet-key', ip: '203.0.113.9', internal: false };
    const workers = 41, restarts = 2, callsPerRestart = 2;
    for (let i = 0; i < workers * restarts * callsPerRestart; i++) await admitRate(db, 'SESSION_CREDENTIALS', identity, 1, true);
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'SESSION_CREDENTIALS:count' } });
    const by = (d: string) => rows.filter((r) => r.dimension === d).reduce((m, r) => Math.max(m, Number(r.used)), 0);
    expect(by('principal')).toBe(164);
    expect(by('principal')).toBeLessThanOrEqual(DEFAULTS.SESSION_CREDENTIALS.principalLimit);
    expect(by('key')).toBeLessThanOrEqual(DEFAULTS.SESSION_CREDENTIALS.keyLimit);
    expect(by('ip')).toBeLessThanOrEqual(DEFAULTS.SESSION_CREDENTIALS.ipLimit);
    // The same fleet through the old class would have passed its 30 and 60.
    expect(by('principal')).toBeGreaterThan(DEFAULTS.CREDENTIALS.principalLimit);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9631 an update from five rows (acceptance 2)', () => {
  const MIGRATION = readFileSync(join(process.cwd(), 'prisma/migrations/20261231070000_session_credentials_rate_class_9631/migration.sql'), 'utf8');
  async function sql(text: string) { await db.$executeRawUnsafe(text); }

  it('adds the sixth row, log-only, and changes no other row; a second run changes nothing', async () => {
    await db.$executeRaw`DELETE FROM rate_limit_policies WHERE field_class = 'SESSION_CREDENTIALS'`;
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 777, enforcementMode: 'ENFORCING' } });
    const before = await db.rateLimitPolicy.findMany({ where: { fieldClass: { not: 'SESSION_CREDENTIALS' } }, orderBy: { fieldClass: 'asc' } });
    await sql(MIGRATION);
    const row = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'SESSION_CREDENTIALS' } });
    expect([row.enforcementMode, row.principalLimit, row.keyLimit, row.ipLimit, row.windowSeconds, row.retentionSeconds]).toEqual(['LOG_ONLY', 200, 200, 400, 900, 86400]);
    await db.rateLimitPolicy.update({ where: { fieldClass: 'SESSION_CREDENTIALS' }, data: { principalLimit: 5 } });
    await sql(MIGRATION);
    expect((await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'SESSION_CREDENTIALS' } })).principalLimit).toBe(5);
    expect(await db.rateLimitPolicy.findMany({ where: { fieldClass: { not: 'SESSION_CREDENTIALS' } }, orderBy: { fieldClass: 'asc' } })).toEqual(before);
  });

  it('adds no row where the limiter was never configured (no manifest): the first boot seeds it whole', async () => {
    await db.$executeRaw`DELETE FROM rate_limit_policies`;
    await db.$executeRaw`DELETE FROM rate_limit_manifests`;
    await sql(MIGRATION);
    expect(await db.rateLimitPolicy.count()).toBe(0);
  });
});
