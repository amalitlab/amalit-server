/**
 * #9611: the two entrances read the class table. A GraphQL root field and an MCP tool whose row is `charged-here` adds one to the
 * caller's CREDENTIALS count; a tool that calls a charged field is charged once, by the field; a row that is not `charged-here`
 * does no database work; log-only answers an over-limit call as before; and an unreadable limit policy refuses these calls even
 * in log-only (cor:api:260:02), pinned per entrance.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import '../hooks.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { MCP_SURFACE_PRINCIPALS } from '../../shared/test/mcpSurfacePrincipals.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { buildClassTable, CLASS_TABLE, type ClassRow } from '../../modules/auth/lib/rateLimit/classTable.js';
import { CHARGED_CLASS, chargeRootResolvers, chargeToolCall, toolChargeClass, withClassCharge } from '../../modules/auth/lib/rateLimit/classCharge.js';
import { assertRateReadiness, RateLimited } from '../../modules/auth/lib/rateLimit/index.js';
import type { RateIdentity } from '../../modules/auth/lib/rateLimit/identity.js';

const CHARGED_FIELDS = [...CLASS_TABLE].filter(([, r]) => r.state === 'charged-here').map(([k]) => k.split('.')[1]!);
const TABLE = buildClassTable([
  { state: 'charged-here', cls: 'CREDENTIALS', mutations: ['mint'], tools: ['mint_direct'] },
  { state: 'own-check', cls: 'CREDENTIALS', mutations: ['ownCheck'] },
  { state: 'not-charged-yet', cls: 'WRITES', mutations: ['later'], queries: ['peek'] },
]);

type Fn = (parent: unknown, args: unknown, ctx: never) => Promise<any>;
/** A wrapped root map of the test's own fields, typed so the tests call them with the three arguments a resolver takes. */
const charged = (map: Record<string, Record<string, unknown>>, table = TABLE) =>
  chargeRootResolvers(map, table) as Record<'Query' | 'Mutation', Record<string, Fn>>;

const identity = (who: string, extra: Partial<RateIdentity> = {}): RateIdentity => ({ principal: `USER:${who}`, internal: false, ...extra });
const ctxOf = (who: string, extra: Partial<RateIdentity> = {}, database: unknown = db) =>
  ({ db: database, userId: who, limiterIdentity: identity(who, extra) }) as never;
/** The highest count of one dimension of CREDENTIALS, over its key aliases. */
async function used(dimension: 'principal' | 'key' | 'ip'): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'CREDENTIALS', dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}
const setPolicy = async (data: { enforcementMode?: 'LOG_ONLY' | 'ENFORCING'; principalLimit?: number }) => {
  await assertRateReadiness(db); // the policy rows are seeded by the first admission or readiness check
  return db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data });
};
/** A database whose store is down: the answer of an unreadable limit policy. */
const downDb = { $transaction: async () => { throw Object.assign(new Error('down'), { code: 'P1001' }); } };

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.restoreAllMocks(); });

describe('#9611 the GraphQL entrance', () => {
  it.each(CHARGED_FIELDS)('%s adds one to the CREDENTIALS count of the caller, before its resolver answers', async (field) => {
    const ctx = ctxOf(`u-${field}`, { ip: '203.0.113.7' });
    await ((resolvers.Mutation as Record<string, (...a: unknown[]) => unknown>)[field]!({}, { input: {}, id: 'x' }, ctx) as Promise<unknown>).catch(() => undefined);
    expect(await used('principal')).toBe(1);
    expect(await used('ip')).toBe(1);
  });

  it('counts by person or App, by key when there is one, and by address; a call without sign-in by address only', async () => {
    const map = charged({ Mutation: { mint: async () => 'ok' } });
    await map.Mutation.mint({}, {}, ctxOf('p', { key: 'USER_KEY:k', ip: '203.0.113.9' }));
    expect([await used('principal'), await used('key'), await used('ip')]).toEqual([1, 1, 1]);
    await cleanDb(db);
    await map.Mutation.mint({}, {}, { db, limiterIdentity: { ip: '203.0.113.9', internal: false } } as never);
    expect([await used('principal'), await used('key'), await used('ip')]).toEqual([0, 0, 1]);
  });

  it('charges every alias of one request, and the aliases queue: no two hold a database connection at once', async () => {
    const map = charged({ Mutation: { mint: async () => 'ok' } });
    let open = 0, widest = 0;
    const counting = new Proxy(db, { get: (target, prop, receiver) => {
      if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => { widest = Math.max(widest, ++open); try { return await (target.$transaction as (...a: unknown[]) => unknown)(...args); } finally { open--; } };
    } });
    const ctx = ctxOf('aliases', { ip: '203.0.113.1' }, counting);
    await Promise.all([1, 2, 3, 4, 5].map(() => map.Mutation.mint({}, {}, ctx)));
    expect(await used('principal')).toBe(5);
    expect(widest).toBe(1);
  });

  it('does no database work for a row that is not charged-here, and wraps none (an own-check field is never charged a second time)', async () => {
    const touched = vi.fn();
    const silent = new Proxy({}, { get: () => { touched(); throw new Error('database touched'); } });
    const calls: string[] = [];
    const fns = { ownCheck: async () => { calls.push('ownCheck'); return 1; }, later: async () => { calls.push('later'); return 2; }, peek: async () => { calls.push('peek'); return 3; } };
    const map = charged({ Mutation: { ownCheck: fns.ownCheck, later: fns.later }, Query: { peek: fns.peek } }, TABLE);
    expect(map.Mutation.ownCheck).toBe(fns.ownCheck);
    expect(map.Mutation.later).toBe(fns.later);
    expect(map.Query.peek).toBe(fns.peek);
    for (const f of [map.Mutation.ownCheck, map.Mutation.later]) await f({}, {}, { db: silent } as never);
    await map.Query.peek({}, {}, { db: silent } as never);
    expect(touched).not.toHaveBeenCalled();
    expect(calls).toEqual(['ownCheck', 'later', 'peek']);
  });

  it('refuses boot for a root field the table does not list, rather than leaving it unlimited', () => {
    expect(() => chargeRootResolvers({ Query: { unlisted: async () => 1 } }, TABLE)).toThrow('Query unlisted has no row');
  });

  it('the composed map wraps exactly the charged-here fields, and each charges the class of its row', () => {
    for (const kind of ['Query', 'Mutation'] as const) {
      for (const [name, fn] of Object.entries(resolvers[kind] as Record<string, unknown>)) {
        const row = CLASS_TABLE.get(`${kind}.${name}`) as ClassRow;
        expect(row, `${kind}.${name}`).toBeDefined();
        expect((fn as Record<symbol, unknown>)[CHARGED_CLASS], `${kind}.${name}`).toBe(row.state === 'charged-here' ? row.cls : undefined);
      }
    }
  });

  it('log-only: a call over the limit gets the same answer as before, and is still counted', async () => {
    const map = charged({ Mutation: { mint: async () => ({ answer: 42 }) } }, TABLE);
    const ctx = () => ctxOf('over', { ip: '203.0.113.3' });
    await map.Mutation.mint({}, {}, ctx());
    await setPolicy({ principalLimit: 1, enforcementMode: 'LOG_ONLY' });
    expect(await map.Mutation.mint({}, {}, ctx())).toEqual({ answer: 42 });
    expect(await map.Mutation.mint({}, {}, ctx())).toEqual({ answer: 42 });
    expect(await used('principal')).toBe(3);
  });

  it('an unreadable limit policy refuses the call even in log-only, and the resolver never runs', async () => {
    await setPolicy({ enforcementMode: 'LOG_ONLY' });
    const resolver = vi.fn(async () => 'ran');
    const map = charged({ Mutation: { mint: resolver } }, TABLE);
    const refusal = await map.Mutation.mint({}, {}, ctxOf('down', { ip: '203.0.113.4' }, downDb)).catch((e) => e);
    expect(refusal).toBeInstanceOf(RateLimited);
    expect(refusal.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'CREDENTIALS', retryAfterSeconds: 900 });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('withClassCharge returns the resolver itself for a row that charges nothing', () => {
    const f = async () => 1;
    expect(withClassCharge('Mutation', 'later', f, TABLE)).toBe(f);
    expect(withClassCharge('Mutation', 'mint', f, TABLE)).not.toBe(f);
  });
});

describe('#9611 the MCP entrance', () => {
  it('charges a tool whose own row is charged-here once, and a tool that calls a charged field once (by the field)', async () => {
    const map = charged({ Mutation: { mint: async () => 'ok' } });
    const auth = { userId: 'tool-user', roles: [] } as never;
    // A tool with a row of its own.
    await chargeToolCall(toolChargeClass('amalit_mint_direct', TABLE)!, auth, db, auth);
    expect(await used('principal')).toBe(1);
    // A tool whose row charges nothing, calling the charged field: the field charges, the tool does not.
    const quiet = buildClassTable([{ state: 'not-charged-yet', cls: 'OTHER_READS', tools: ['calls_a_field'] }]);
    expect(toolChargeClass('amalit_calls_a_field', quiet)).toBeUndefined();
    await map.Mutation.mint({}, {}, { db, userId: 'tool-user', limiterIdentity: identity('tool-user2') } as never);
    expect(await used('principal')).toBe(1);
  });

  it('an unreadable limit policy refuses a charged tool even in log-only', async () => {
    await expect(chargeToolCall('CREDENTIALS', {}, downDb as never, { userId: 'u' } as never)).rejects.toBeInstanceOf(RateLimited);
  });

  it('the real server charges a tool whose row says so, before its handler, and refuses an unlisted tool at registration', async () => {
    const table = CLASS_TABLE as Map<string, ClassRow>;
    table.set('Tool.amalit_whoami', { cls: 'CREDENTIALS', state: 'charged-here' });
    try {
      const server = createMcpServerInstance(MCP_SURFACE_PRINCIPALS.user as never, () => undefined, { kind: 'multi-app' });
      const client = new Client({ name: 'class-entrance-9611', version: '1' });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(remote);
      await client.connect(local);
      try {
        await client.callTool({ name: 'amalit_whoami', arguments: {} }).catch(() => undefined);
        expect(await used('principal')).toBe(1);
        await client.callTool({ name: 'amalit_server_info', arguments: {} }).catch(() => undefined);
        expect(await used('principal')).toBe(1); // a tool whose row charges nothing adds nothing
      } finally { await client.close(); await server.close(); }
      table.delete('Tool.amalit_whoami');
      expect(() => createMcpServerInstance(MCP_SURFACE_PRINCIPALS.user as never, () => undefined, { kind: 'multi-app' })).toThrow('Tool amalit_whoami has no row');
    } finally { table.set('Tool.amalit_whoami', { cls: 'OTHER_READS', state: 'not-charged-yet' }); }
  });
});
