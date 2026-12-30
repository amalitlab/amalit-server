/**
 * #6958 items 1 and 2 (the follow-ups of #6352's MCP share arm; cor:acl:010:01, cor:acl:010:02, cor:dmo:060:08): what the
 * MCP share gates cost, pinned by what they send, and that batching them changes no answer.
 *
 * - `amalit_list_memories` gives each share its level in one batch: the share rows and the grantee's memberships are read
 *   once, so the call costs the same at any number of shares (it asked the write gate once per share).
 * - `getAccessibleMemoryIds` (a person's and a platform admin's) and `readableSharedMemoryIds` read the caller's share rows
 *   once per call and pass them on (they read them, then read them again in the batch gate, then once more per share).
 * - The answers are the point gates' answers, an ended share included: it is read with the others and admits nobody.
 * - `amalit_run_task`'s memory discovery judges a platform admin's accessible set once (it judged it again in a second batch).
 *
 * The world grows in equal units: each unit is an owner with a free-standing personal memory shared `writer`, an
 * org-owned one shared `reader`, one whose `writer` share has ended, and one whose grantee left the organization. Each
 * cost is measured at one unit count and again at twice it. Statements are counted on a logged client for the library
 * calls (QueryCount3638) and as Prisma operations in a work scope for the MCP tool (#7097), which runs on the shared client.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type MemoryShareRole } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { newWorkScope, runInWorkScope } from '../../shared/lib/telemetry/workScope.js';
import { QueryCount3638 } from '../../shared/test/diagnostics/queryCount3638.js';
import {
  canReadMemory, canWriteToMemory, filterReadableMemoryIds, getAccessibleMemoryIds, readableSharedMemoryIds,
} from '../../modules/core/mcp/access-control.js';
import { findLiveMemoryShares, type WholeLiveShares } from '../../modules/core/lib/memoryShareEnd.js';
import { createTestableMcpServer } from '../mcp/server.js';

const UNITS = 3;
const loggedClient = () => new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
let logged: ReturnType<typeof loggedClient>;
const counter = new QueryCount3638();
const sqlSeen: string[] = [];
/**
 * #8324: Prisma's connection pool checks a connection that has sat idle with a bare `SELECT 1` before it hands it out (seen
 * now and then after a 2 s pause, on most calls after 11 s, and on 13 of 300 back-to-back calls under full CPU load). The
 * gates never send it, so it is not counted: a pass that met one counted a statement the other did not (`{all: 21}` against
 * `{all: 20}` on the person path).
 */
const POOL_CHECK = /^\s*SELECT 1\s*$/i;
/** #8324: each measured call's statements, by pass and measure, so a mismatch names the statement that differs. */
const passSql: Record<string, string[]> = {};
/**
 * #8324: Prisma's library engine hands each query event to JavaScript through its own queue, apart from the call's result,
 * so a call's last event can arrive after the call has resolved: counted in no window, or in the next one. A pass whose last
 * statement (the `loadKnownShares` membership read) arrived late counted `{all: 20}` against the other pass's `{all: 21}`.
 * So each counted window is closed by a fence: one marked statement on the logged client, waited for until its own event
 * arrives. The events come through that one queue in the order they were logged, so every earlier statement's event is in
 * by then. The fence itself is not counted.
 */
const FENCE = 'query_log_fence_8324';
let fenceSeen: (() => void) | undefined;
/**
 * #8324: when set, the query events from the first statement it matches on are held and delivered 50 ms later, in order, as
 * the engine's queue sometimes delivers a call's last event after the call has resolved.
 */
let lateFrom: RegExp | undefined;
const held: string[] = [];
/** #8479: the statements `deliver` held (not the fence, not the pool check), so a case can show the delay took place. */
const heldSql: string[] = [];
function deliver(query: string): void {
  if (held.length === 0 && !lateFrom?.test(query)) { onQuery(query); return; }
  held.push(query);
  if (!POOL_CHECK.test(query) && !query.includes(FENCE)) heldSql.push(query);
  if (held.length === 1) setTimeout(() => { while (held.length) onQuery(held.shift()!); }, 50);
}

function onQuery(query: string): void {
  if (POOL_CHECK.test(query)) return;
  if (query.includes(FENCE)) { fenceSeen?.(); return; }
  counter.record(query); sqlSeen.push(query);
}

/** Wait until every statement sent so far on the logged client has had its query event delivered. */
async function settle(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const seen = new Promise<void>((resolve, reject) => {
    fenceSeen = resolve;
    timer = setTimeout(() => reject(new Error(`#8324: the fence's query event did not arrive within 10 s`)), 10_000);
  });
  try {
    // #8479: awaited together, so `seen` has its handler before the fence query is awaited.
    await Promise.all([logged.$queryRawUnsafe(`SELECT 1 AS ${FENCE}`), seen]);
  } finally { clearTimeout(timer); fenceSeen = undefined; }
}

let orgId: string;
let grantee: string, adminGrantee: string;
let units = 0;
type Mem = { id: string; urn: string };
const writers: Mem[] = [], readers: Mem[] = [], ended: Mem[] = [], departed: Mem[] = [];

const signIn = (userId: string, roles: string[] = []): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles }) as AuthContext;

async function grow(): Promise<void> {
  const u = units++;
  const owner = (await db.user.create({ data: { handle: `owner6958-${u}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: owner, role: 'CONTRIBUTOR' } });
  const leaver = (await db.user.create({ data: { handle: `leaver6958-${u}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: leaver, role: 'READER', deletedAt: new Date() } });
  const personal = (name: string, org: boolean): Promise<Mem> => db.memory.create({
    data: { id: generateId(), urn: `org6958.example:${name}-${u}`, name, class: 'personal', userId: owner, ...(org ? { organizationId: orgId } : { ownerUserId: owner }) },
    select: { id: true, urn: true },
  });
  const w = await personal('w', false), r = await personal('r', true), e = await personal('e', false), d = await personal('d', true);
  writers.push(w); readers.push(r); ended.push(e); departed.push(d);
  for (const who of [grantee, adminGrantee]) {
    await db.memoryShare.create({ data: { memoryId: w.id, granteeId: who, grantorId: owner, role: 'writer' } });
    await db.memoryShare.create({ data: { memoryId: r.id, granteeId: who, grantorId: owner, role: 'reader' } });
    await db.memoryShare.create({ data: { memoryId: e.id, granteeId: who, grantorId: owner, role: 'writer', endsAt: new Date(Date.now() - 60_000) } });
  }
  await db.memoryShare.create({ data: { memoryId: d.id, granteeId: leaver, grantorId: owner, role: 'writer' } });
}

/**
 * The statements `f` sends through the logged client, warm (a first call fills any cache), and how many touch the shares.
 * #8324: each call is settled, so the window holds the measured call's statements, all of them and no others.
 */
async function sent(label: string, f: () => Promise<unknown>): Promise<{ all: number; shares: number }> {
  await f();
  await settle();
  sqlSeen.length = 0;
  counter.begin();
  await f();
  await settle();
  const all = counter.end().sqlCount;
  passSql[label] = [...sqlSeen];
  return { all, shares: sqlSeen.filter((q) => /memory_shares/.test(q)).length };
}

/** #8324: the statements measured call `a` sent and `b` did not (a bind list of any length reads as one). */
function sqlMinus(a: string, b: string): string[] {
  const shape = (q: string) => q.replace(/\$\d+(?:\s*,\s*\$\d+)*/g, '$n');
  const left = (passSql[b] ?? []).map(shape);
  return (passSql[a] ?? []).map(shape).filter((q) => { const i = left.indexOf(q); if (i < 0) return true; left.splice(i, 1); return false; });
}

/** #8324: the statements one pass of a measure sent and the other did not. */
function sqlDiff(measure: string): { onlySmall: string[]; onlyLarge: string[] } {
  return { onlySmall: sqlMinus(`small.${measure}`, `large.${measure}`), onlyLarge: sqlMinus(`large.${measure}`, `small.${measure}`) };
}

/** The Prisma operations one MCP tool call sends, counted in a work scope as the request line counts them. */
async function toolOps(auth: AuthContext, tool: string, args: Record<string, unknown>): Promise<number> {
  const mcp = createTestableMcpServer(auth);
  await mcp.callToolText(tool, args);
  const scope = newWorkScope('mcp');
  await runInWorkScope(scope, () => mcp.callToolText(tool, args));
  return scope.dbOps;
}

async function costs(pass: 'small' | 'large') {
  const person = signIn(grantee), admin = signIn(adminGrantee, ['ADMIN']);
  return {
    listMemories: await toolOps(person, 'amalit_list_memories', {}),
    adminListMemories: await toolOps(admin, 'amalit_list_memories', {}),
    accessible: await sent(`${pass}.accessible`, () => getAccessibleMemoryIds(logged as never, person)),
    adminAccessible: await sent(`${pass}.adminAccessible`, () => getAccessibleMemoryIds(logged as never, admin)),
    shared: await sent(`${pass}.shared`, () => readableSharedMemoryIds(logged as never, person)),
  };
}

/** Each shared memory's level as the point gates give it: what the batch must give too. */
async function pointLevels(auth: AuthContext): Promise<Map<string, string>> {
  const levels = new Map<string, string>();
  for (const m of [...writers, ...readers, ...ended, ...departed]) {
    if (!(await canReadMemory(db, auth, m.id))) continue;
    levels.set(m.urn, (await canWriteToMemory(db, auth, m.id)) ? 'read-write' : 'read-only');
  }
  return levels;
}

function listedLevels(text: string): Map<string, string> {
  const levels = new Map<string, string>();
  for (const m of [...writers, ...readers, ...ended, ...departed]) {
    const line = text.split('\n').find((l) => l.includes(`${m.urn}**`));
    if (line) levels.set(m.urn, line.includes('read-write') ? 'read-write' : 'read-only');
  }
  return levels;
}

beforeAll(async () => {
  await cleanDb(db);
  logged = loggedClient();
  logged.$on('query', (e) => deliver(e.query));
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org6958.example' } })).id;
  grantee = (await db.user.create({ data: { handle: 'grantee6958' } })).id;
  adminGrantee = (await db.user.create({ data: { handle: 'admin6958', roles: ['ADMIN'] as never } })).id;
  for (const who of [grantee, adminGrantee]) await db.orgMember.create({ data: { organizationId: orgId, userId: who, role: 'READER' } });
}, 600_000);

afterAll(async () => { await logged?.$disconnect(); });

describe('#6958 the MCP share gates read the shares once and cost the same at any number of shares', () => {
  it('amalit_list_memories, getAccessibleMemoryIds and readableSharedMemoryIds', async () => {
    for (let i = 0; i < UNITS; i++) await grow();
    const small = await costs('small');
    for (let i = 0; i < UNITS; i++) await grow();
    const large = await costs('large');
    const why = JSON.stringify({ small, large });
    expect(large.listMemories, why).toBe(small.listMemories);
    expect(large.adminListMemories, why).toBe(small.adminListMemories);
    const whySql = (measure: string) => JSON.stringify({ small, large, ...sqlDiff(measure) });
    expect(large.accessible, whySql('accessible')).toEqual(small.accessible);
    expect(large.adminAccessible, whySql('adminAccessible')).toEqual(small.adminAccessible);
    expect(large.shared, whySql('shared')).toEqual(small.shared);
    // The caller's share rows are read once per call, and passed on.
    expect(large.accessible.shares, why).toBe(1);
    expect(large.adminAccessible.shares, why).toBe(1);
    expect(large.shared.shares, why).toBe(1);
  }, 600_000);

  it('#8324: a measured call whose query events arrive after it resolved counts the same statements', async () => {
    expect(writers.length, 'the world is grown by the first case').toBe(2 * UNITS);
    const person = signIn(grantee);
    try {
      const onTime = await sent('onTime.accessible', () => getAccessibleMemoryIds(logged as never, person));
      // Only the measured call (the second) is delivered late, from its share-membership read (`loadKnownShares`, its last
      // statement) on: the warm call's events arrive as usual, as in the failing CI pass.
      let calls = 0;
      heldSql.length = 0;
      const late = await sent('late.accessible', () => {
        lateFrom = ++calls === 2 ? /FROM "public"\."org_members".* "public"\."org_members"\."organization_id" IN/ : undefined;
        return getAccessibleMemoryIds(logged as never, person);
      });
      expect(calls).toBe(2);
      // #8479: the delay took place (a `lateFrom` that matches nothing holds nothing, and the case would prove nothing), and
      // what was held is the end of the measured call, counted inside its window.
      expect(heldSql.length, 'deliver() held no statement: lateFrom matched nothing').toBeGreaterThan(0);
      expect(passSql['late.accessible'].slice(-heldSql.length), 'the held statements are the measured call\'s last, counted').toEqual(heldSql);
      expect(late, JSON.stringify({ onTime, late, onlyOnTime: sqlMinus('onTime.accessible', 'late.accessible'), onlyLate: sqlMinus('late.accessible', 'onTime.accessible') })).toEqual(onTime);
    } finally { lateFrom = undefined; }
  }, 120_000);

  it('a platform admin\'s amalit_run_task discovery gates the accessible set once', async () => {
    expect(writers.length, 'the world is grown by the first case').toBe(2 * UNITS);
    const admin = signIn(adminGrantee, ['ADMIN']);
    const mcp = createTestableMcpServer(admin);
    const hint = { memory: 'no-such-memory-6958', task: 'no-such-task-6958' };
    expect(await mcp.callToolText('amalit_run_task', hint)).toContain('No memory matches');
    // #7552: only the reads of `memories` are counted, so an unrelated added read (a node, a key, a session) does not break the pin,
    // while a second row gate or a skipped load does. #7726: every read method of the memory model is watched, so a gate that reads
    // with `findFirst`, `findUnique` or `count` is counted too; raw SQL (`$queryRaw`), a `$transaction` client and another model's `include` are not. Beyond the accessible set: its rows' names
    // and the admin's own personal and private rows, two loads, no second gate.
    const readMethods = ['findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy'] as const;
    const memoryReads = async (f: () => Promise<unknown>) => {
      const spies: Array<ReturnType<typeof vi.spyOn>> = [];
      try {
        // The cast only satisfies spyOn's overloads: every name here is a read method of the model delegate.
        for (const method of readMethods) spies.push(vi.spyOn(db.memory, method as 'findMany'));
        await f();
        return spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
      } finally { for (const spy of spies) spy.mockRestore(); }
    };
    const discovery = await memoryReads(() => mcp.callToolText('amalit_run_task', hint));
    const accessible = await memoryReads(() => getAccessibleMemoryIds(db, admin));
    expect(accessible, 'the accessible set reads memories').toBeGreaterThan(0);
    expect(discovery - accessible, JSON.stringify({ discovery, accessible })).toBe(2);
  }, 120_000);

  it.each([['a person', false], ['a platform admin', true]] as const)(
    'for %s, the batch gives the ids and levels the point gates give, an ended share and a departed grantee left out',
    async (_who, isAdmin) => {
      const auth = isAdmin ? signIn(adminGrantee, ['ADMIN']) : signIn(grantee);
      expect(writers.length, 'the world is grown by the case above').toBe(2 * UNITS);
      const expected = await pointLevels(auth);
      // The point gates themselves: writer shares write, reader shares read, an ended share admits nothing.
      for (const m of writers) expect(expected.get(m.urn), m.urn).toBe('read-write');
      for (const m of readers) expect(expected.get(m.urn), m.urn).toBe('read-only');
      for (const m of [...ended, ...departed]) expect(expected.has(m.urn), m.urn).toBe(false);
      const listed = await createTestableMcpServer(auth).callToolText('amalit_list_memories', {});
      expect(listedLevels(listed)).toEqual(expected);
      const byId = new Map([...writers, ...readers, ...ended, ...departed].map((m) => [m.id, m.urn]));
      const accessible = (await getAccessibleMemoryIds(db, auth)).filter((id) => byId.has(id)).map((id) => byId.get(id)).sort();
      expect(accessible).toEqual([...expected.keys()].sort());
      const shared = (await readableSharedMemoryIds(db, auth)).map((id) => byId.get(id)).sort();
      expect(shared).toEqual([...expected.keys()].sort());
    }, 120_000,
  );
});

// #7726: the `shareRoles` a row gate is handed must hold the caller's whole live set (a row with no entry is judged to have no
// share). The type pins the callers: only `findLiveMemoryShares(db, userId)` yields the whole set, so a map read for chosen
// memories, or a hand-built one, fails `tsc` where a caller passes it. `@ts-expect-error` turns red when the type admits it.
describe('#7726 shareRoles is the whole live set, by type', () => {
  it('a partial or hand-built map is not accepted by the row gate', () => {
    // Never run: only the types matter, and `tsc` is the check.
    const _types = async () => {
      const whole: WholeLiveShares = await findLiveMemoryShares(db, grantee);
      // @ts-expect-error a map read for chosen memories is not the whole set
      const partial: WholeLiveShares = await findLiveMemoryShares(db, grantee, ['m1']);
      const options = (o: NonNullable<Parameters<typeof filterReadableMemoryIds>[3]>) => o;
      options({ shareRoles: whole });
      const handBuilt = new Map<string, MemoryShareRole>([['m1', 'reader']]);
      // @ts-expect-error a hand-built map is not the whole set (the map itself is valid: the brand is the only error)
      options({ shareRoles: handBuilt });
      return partial;
    };
    expect(_types).toBeTypeOf('function');
  });
});
