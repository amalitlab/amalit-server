/**
 * hadron-server#603 (cor:api:120:02 Sorting), first slice: `sort:` on agentTasks, agentTasksPage, sessions, usageEvents,
 * assets and memoryAssets (the team work items have their own file, resolvers.teamWorkSort603.test.ts). Per list, red first:
 * one key, both directions, two keys, the id tiebreak, a missing value last in both directions, `sort` absent / null / []
 * keeping today's order, the whole list sorted before it is paged, the same field twice refused, the schema's fixed set, and
 * (agentTasksPage) a cursor refused beside a sort. #7322 adds sessionsPage and usageEventsPage, which take exactly their
 * flat list's set. The expected order is computed here from the fixture, not read back from
 * the list under test.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';


const Q = resolvers.Query as any;
type Dir = 'asc' | 'desc';
type Key = { field: string; direction?: Dir };
type Row = { id: string } & Record<string, string | number | Date | null>;

/** The order the spec states: keys first to last, a missing value last in both directions, then the id ascending. */
function expectedOrder(rows: Row[], keys: Key[], rank: Record<string, (v: any) => number> = {}): string[] {
  const val = (r: Row, f: string) => { const v = r[f]; return v === null || v === undefined || v === '' ? null : rank[f] ? rank[f](v) : v instanceof Date ? v.getTime() : v; };
  return [...rows].sort((a, b) => {
    for (const k of keys) {
      const x = val(a, k.field), y = val(b, k.field);
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const c = x < y ? -1 : 1;
      return k.direction === 'desc' ? -c : c;
    }
    return a.id < b.id ? -1 : 1;
  }).map((r) => r.id);
}

interface Suite {
  name: string;
  fields: string[];
  rows: () => Row[];
  /** every row, in the list's own order, through the field under test */
  read: (sort: unknown, paging?: { limit: number; offset: number }) => Promise<string[]>;
  defaultOrder: (rows: Row[]) => string[];
  rank?: Record<string, (v: any) => number>;
  /** fields that hold a NULL on some row */
  nullable: string[];
}

async function user(tag: string) {
  return db.user.create({ data: { id: generateId(), handle: `ls603-${tag}-${generateId()}`, email: `ls603-${tag}-${generateId()}@example.com`, roles: ['READER'] } });
}
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as unknown as Context;

const suites: Suite[] = [];
let readyFor: Array<() => Promise<void>> = [];
let held: Record<string, Row[]> = {};

// ---- agentTasks and agentTasksPage ---------------------------------------------------------------
function taskSuite(field: 'agentTasks' | 'agentTasksPage'): Suite {
  const name = field;
  return {
    name, nullable: ['startBy', 'finishBy', 'updatedAt'],
    fields: ['title', 'status', 'createdAt', 'updatedAt', 'startBy', 'finishBy'],
    rows: () => held[name],
    read: async (sort, paging) => {
      const args: Record<string, unknown> = { appRef: (held as any).appId, limit: 50, ...(paging ?? {}), ...(sort === undefined ? {} : { sort }) };
      const r = await Q[field]({}, args, ctxOf((held as any).userId));
      return (field === 'agentTasks' ? r : r.items).map((t: { id: string }) => t.id);
    },
    defaultOrder: (rows) => [...rows].sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime() || (a.id < b.id ? 1 : -1)).map((r) => r.id),
  };
}
suites.push(taskSuite('agentTasks'), taskSuite('agentTasksPage'));
readyFor.push(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: 'T', urn: `ls603-t-${generateId()}.example` } });
  const u = await user('t');
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'T', urn: `${org.urn}:app` } });
  await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  (held as any).appId = app.id; (held as any).userId = u.id;
  const base = Date.parse('2026-03-01T00:00:00Z');
  const spec: Array<[string, string, number | null, number | null]> = [
    ['beta', 'pending', 1, null], ['alpha', 'backlog', null, 5], ['beta', 'backlog', 3, 2], ['alpha', 'pending', 2, null], ['gamma', 'pending', null, null], ['alpha', 'backlog', 4, 1],
  ];
  const rows: Row[] = [];
  for (const [i, [title, status, startBy, finishBy]] of spec.entries()) {
    const t = await db.agentTask.create({ data: { appId: app.id, ownerUserId: u.id, title, status, createdAt: new Date(base + i * 1000), startBy: startBy === null ? null : new Date(base + startBy * 86_400_000), finishBy: finishBy === null ? null : new Date(base + finishBy * 86_400_000) } as any });
    await db.$executeRaw`UPDATE agent_tasks SET updated_at = ${i % 3 === 0 ? null : new Date(base + (7 - i) * 1000)} WHERE id = ${t.id}`;
    const fresh = await db.agentTask.findUniqueOrThrow({ where: { id: t.id } });
    rows.push({ id: t.id, title, status, createdAt: fresh.createdAt, updatedAt: fresh.updatedAt, startBy: fresh.startBy, finishBy: fresh.finishBy });
  }
  held.agentTasks = rows; held.agentTasksPage = rows;
});

// ---- sessions -------------------------------------------------------------------------------------
for (const field of ['sessions', 'sessionsPage'] as const) suites.push({
  name: field, rank: { type: (v: string) => ['DEVELOPER', 'CHATBOT', 'AUTOMATION', 'EDGE'].indexOf(v) }, nullable: ['endedAt', 'turnCount', 'errorCount'], fields: ['startedAt', 'endedAt', 'type', 'turnCount', 'errorCount'],
  rows: () => held.sessions,
  read: async (sort, paging) => {
    const r = await Q[field]({}, { limit: 50, ...(paging ?? {}), ...(sort === undefined ? {} : { sort }) }, ctxOf((held as any).sUser));
    return (field === 'sessions' ? r : r.items).map((s: { id: string }) => s.id);
  },
  defaultOrder: (rows) => [...rows].sort((a, b) => (b.startedAt as Date).getTime() - (a.startedAt as Date).getTime()).map((r) => r.id),
});
readyFor.push(async () => {
  const u = await user('s'); (held as any).sUser = u.id;
  const base = Date.parse('2026-03-01T00:00:00Z');
  const spec: Array<[string, number | null, number | null, number | null]> = [
    ['DEVELOPER', 3, 1, null], ['CHATBOT', null, null, 2], ['DEVELOPER', 5, 1, 0], ['AUTOMATION', null, 4, null], ['CHATBOT', 2, 4, 2], ['DEVELOPER', 9, null, 1],
  ];
  held.sessions = [];
  for (const [i, [type, ended, turns, errs]] of spec.entries()) {
    const s = await db.session.create({ data: { id: generateId(), type: type as any, userId: u.id, startedAt: new Date(base + i * 60_000), endedAt: ended === null ? null : new Date(base + ended * 3_600_000), turnCount: turns, errorCount: errs } });
    held.sessions.push({ id: s.id, type, startedAt: s.startedAt, endedAt: s.endedAt, turnCount: turns, errorCount: errs });
  }
});

// ---- usageEvents ----------------------------------------------------------------------------------
for (const field of ['usageEvents', 'usageEventsPage'] as const) suites.push({
  name: field, nullable: ['model'], fields: ['createdAt', 'type', 'model'],
  rows: () => held.usageEvents,
  read: async (sort, paging) => {
    const r = await Q[field]({}, { limit: 50, ...(paging ?? {}), ...(sort === undefined ? {} : { sort }) }, ctxOf((held as any).uUser));
    return (field === 'usageEvents' ? r : r.items).map((e: { id: string }) => e.id);
  },
  defaultOrder: (rows) => [...rows].sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime() || (a.id < b.id ? 1 : -1)).map((r) => r.id),
});
readyFor.push(async () => {
  const u = await user('u'); (held as any).uUser = u.id;
  const base = Date.parse('2026-03-01T00:00:00Z');
  const spec: Array<[string, string | null]> = [['read', 'glm'], ['write', null], ['read', 'opus'], ['search', 'glm'], ['read', null], ['write', 'opus']];
  held.usageEvents = [];
  for (const [i, [type, model]] of spec.entries()) {
    const e = await db.usageEvent.create({ data: { id: generateId(), type, model, userId: u.id, createdAt: new Date(base + i * 1000) } as any });
    held.usageEvents.push({ id: e.id, type, model, createdAt: e.createdAt });
  }
});

// ---- assets and memoryAssets ----------------------------------------------------------------------
const SCAN_RANK: Record<string, number> = { PENDING: 0, CLEAN: 1, BLOCKED: 2 };
for (const field of ['assets', 'memoryAssets'] as const) {
  suites.push({
    name: field, nullable: [], fields: ['filename', 'mimeType', 'sizeBytes', 'scanStatus', 'uploadedAt'],
    rows: () => held.assets, rank: { scanStatus: (v: string) => SCAN_RANK[v] },
    read: async (sort, paging) => {
      const s = sort === undefined ? {} : { sort };
      if (field === 'assets') {
        const r = await Q.assets({}, { limit: 50, ...(paging ?? {}), ...s }, ctxOf((held as any).aUser));
        return r.items.map((a: { id: string }) => a.id);
      }
      const p = paging ? { skip: paging.offset, count: paging.limit } : { count: 50 };
      const r = await Q.memoryAssets({}, { memoryRef: (held as any).aMem, ...p, ...s }, ctxOf((held as any).aUser));
      return r.assets.map((a: { id: string }) => a.id);
    },
    defaultOrder: (rows) => [...rows].sort((a, b) => (b.uploadedAt as Date).getTime() - (a.uploadedAt as Date).getTime() || (field === 'assets' ? (a.id < b.id ? 1 : -1) : 0)).map((r) => r.id),
  });
}
readyFor.push(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: 'A', urn: `ls603-a-${generateId()}.example` } });
  const u = await user('a'); (held as any).aUser = u.id;
  await db.orgMember.create({ data: { userId: u.id, organizationId: org.id, role: 'CONTRIBUTOR' } });
  const mem = await db.memory.create({ data: { id: generateId(), class: 'knowledge', organizationId: org.id, urn: `${org.urn}:docs`, name: 'docs', visibility: 'ORGANIZATION' } });
  (held as any).aMem = mem.id;
  const base = Date.parse('2026-03-01T00:00:00Z');
  const spec: Array<[string, string, number, string]> = [
    ['b.pdf', 'application/pdf', 300, 'CLEAN'], ['a.png', 'image/png', 100, 'PENDING'], ['c.pdf', 'application/pdf', 100, 'BLOCKED'], ['a.txt', 'text/plain', 200, 'CLEAN'], ['d.png', 'image/png', 300, 'PENDING'], ['e.pdf', 'application/pdf', 50, 'CLEAN'],
  ];
  held.assets = [];
  for (const [i, [filename, mimeType, sizeBytes, scanStatus]] of spec.entries()) {
    const a = await db.asset.create({ data: { id: generateId(), memoryId: mem.id, filename, mimeType, sizeBytes, storageKey: `k-${generateId()}`, scanStatus: scanStatus as any, uploadedBy: u.id, uploadedAt: new Date(base + i * 1000) } });
    held.assets.push({ id: a.id, filename, mimeType, sizeBytes, scanStatus, uploadedAt: a.uploadedAt });
  }
});

beforeEach(async () => {
  await cleanDb(db);
  held = {};
  for (const f of readyFor) await f();
});

for (const suite of suites) {
  describe(`#603 ${suite.name} sort`, () => {
    const rank = suite.rank;
    it('without sort, null and [] the order is today\'s', async () => {
      const want = suite.defaultOrder(suite.rows());
      for (const s of [undefined, null, []]) expect(await suite.read(s)).toEqual(want);
    });

    it('each field, both directions, matches the stated order (missing last, id last)', async () => {
      for (const field of suite.fields) {
        for (const direction of ['asc', 'desc'] as const) {
          expect(await suite.read([{ field, direction }]), `${field} ${direction}`).toEqual(expectedOrder(suite.rows(), [{ field, direction }], rank));
        }
        // direction left out is asc
        expect(await suite.read([{ field }]), `${field} default`).toEqual(expectedOrder(suite.rows(), [{ field, direction: 'asc' }], rank));
      }
    });

    it('two keys: the second orders what the first leaves equal', async () => {
      const [a, b] = suite.fields.filter((f) => ['title', 'type', 'filename', 'mimeType', 'status'].includes(f)).concat(suite.fields).slice(0, 2);
      for (const keys of [[{ field: a, direction: 'asc' as Dir }, { field: b, direction: 'desc' as Dir }], [{ field: b, direction: 'desc' as Dir }, { field: a }]]) {
        expect(await suite.read(keys)).toEqual(expectedOrder(suite.rows(), keys, rank));
      }
    });

    it('a missing value is last in both directions', async () => {
      for (const field of suite.nullable) for (const direction of ['asc', 'desc'] as const) {
        const got = await suite.read([{ field, direction }]);
        const missing = new Set(suite.rows().filter((r) => r[field] === null).map((r) => r.id));
        expect(missing.size, `${field} fixture has missing values`).toBeGreaterThan(0);
        expect(got.slice(got.length - missing.size).every((id) => missing.has(id)), `${field} ${direction}`).toBe(true);
      }
    });

    it('the whole list is sorted, then paged', async () => {
      const key = [{ field: suite.fields[0], direction: 'desc' }];
      const whole = await suite.read(key);
      const pages: string[] = [];
      for (let offset = 0; offset < whole.length; offset += 2) pages.push(...(await suite.read(key, { limit: 2, offset })));
      expect(pages).toEqual(whole);
      expect(whole).toEqual(expectedOrder(suite.rows(), key as Key[], rank));
    });

    it('the same field twice is BAD_USER_INPUT, and so is a field outside the set', async () => {
      const f = suite.fields[0];
      await expect(suite.read([{ field: f }, { field: f, direction: 'desc' }])).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await expect(suite.read([{ field: 'userId' }])).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    });
  });
}

describe('#603 the schema fixes each list\'s set of fields', () => {
  it('refuses a free-text or withheld field, accepts the set', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    await api.start();
    try {
      const run = async (query: string) => {
        const r = await api.executeOperation({ query, variables: { a: (held as any).appId, m: (held as any).aMem } }, { contextValue: ctxOf((held as any).userId) });
        if (r.body.kind !== 'single') throw new Error('body');
        return r.body.singleResult.errors?.[0]?.extensions?.code;
      };
      expect(await run('query($a:ID!){agentTasksPage(appRef:$a,sort:[{field:title,direction:desc}]){total}}')).toBeUndefined();
      for (const bad of ['query($a:ID!){agentTasksPage(appRef:$a,sort:[{field:owner}]){total}}', 'query($a:ID!){agentTasks(appRef:$a,sort:[{field:"title"}]){id}}',
        '{usageEvents(sort:[{field:userId}]){id}}', '{usageEvents(sort:[{field:sessionId}]){id}}', '{sessions(sort:[{field:summary}]){id}}', '{assets(sort:[{field:memoryId}]){total}}',
        '{usageEvents(sort:[{field:createdAt,direction:sideways}]){id}}']) {
        expect(await run(bad), bad).toBe('GRAPHQL_VALIDATION_FAILED');
      }
    } finally { await api.stop(); }
  });
});

describe('#7322 sessionsPage and usageEventsPage: the flat list\'s set, and nothing else changes', () => {
  const run = async (api: ApolloServer<Context>, query: string, ctx: Context) => {
    const r = await api.executeOperation({ query }, { contextValue: ctx });
    if (r.body.kind !== 'single') throw new Error('body');
    return r.body.singleResult;
  };

  it('takes the shared enums; a field some callers get as null is not sortable for anyone', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    await api.start();
    try {
      // An App key is the caller that sees the identity fields as null (cor:acl:090:01).
      const key = { db, roles: [], appId: (held as any).appId, appKeyId: generateId() } as unknown as Context;
      for (const caller of [ctxOf((held as any).uUser), key]) {
        for (const field of ['userId', 'sessionId', 'organizationId', 'appId', 'nodeLoc']) {
          const r = await run(api, `{usageEventsPage(sort:[{field:${field}}]){total}}`, caller);
          expect(r.errors?.[0]?.extensions?.code, field).toBe('GRAPHQL_VALIDATION_FAILED');
        }
      }
      expect((await run(api, '{sessionsPage(sort:[{field:summary}]){total}}', ctxOf((held as any).sUser))).errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
      expect((await run(api, '{sessionsPage(sort:[{field:turnCount,direction:desc}]){total}}', ctxOf((held as any).sUser))).errors).toBeUndefined();
      expect((await run(api, '{usageEventsPage(sort:[{field:model}]){total}}', ctxOf((held as any).uUser))).errors).toBeUndefined();
    } finally { await api.stop(); }
  });

  it('sort changes no total, hasMore or gate', async () => {
    for (const [field, who] of [['sessionsPage', (held as any).sUser], ['usageEventsPage', (held as any).uUser]] as const) {
      const key = field === 'sessionsPage' ? 'turnCount' : 'model';
      const plain = await Q[field]({}, { limit: 2 }, ctxOf(who));
      const sorted = await Q[field]({}, { limit: 2, sort: [{ field: key }] }, ctxOf(who));
      expect({ total: sorted.total, hasMore: sorted.hasMore }, field).toEqual({ total: plain.total, hasMore: plain.hasMore });
      expect(plain.total, field).toBe(6);
      const stranger = await user('x');
      expect((await Q[field]({}, { sort: [{ field: key }] }, ctxOf(stranger.id))).total, field).toBe(0);
    }
  });
});

// #7493 (test gaps found on #7485): the default order's id tiebreak, and a bad sort refused before any read. The default
// fixtures above have ids that rise with their timestamps and no equal timestamps, so `[{ startedAt: 'desc' }]` or
// `[{ id: 'desc' }]` alone passes every case there; these rows have equal timestamps and an id out of time order.
describe('#7493 sessionsPage and usageEventsPage: the default order and the refusal order', () => {
  // Four ids in ascending order. lo, mid and hi share the newest timestamp; `old` has the greatest id but is older, so an
  // order by `id desc` alone puts it first, and the default must not.
  const [lo, mid, hi, old] = ['1', '2', '3', '4'].map((d) => `7493${'0'.repeat(27)}${d}`);
  const NEWEST = new Date('2026-04-01T00:00:00Z');
  const OLDER = new Date('2026-03-31T00:00:00Z');

  it('sessionsPage: the default is startedAt desc, then id desc', async () => {
    // Inserted lo, hi, mid, old: neither id ascending nor id descending, so a missing tiebreak does not pass by luck.
    for (const [id, startedAt] of [[lo, NEWEST], [hi, NEWEST], [mid, NEWEST], [old, OLDER]] as const) {
      await db.session.create({ data: { id, type: 'DEVELOPER', userId: (held as any).sUser, startedAt } });
    }
    const page = await Q.sessionsPage({}, { limit: 4 }, ctxOf((held as any).sUser));
    expect(page.items.map((s: { id: string }) => s.id)).toEqual([hi, mid, lo, old]);
    // the same rows through an explicit startedAt desc: the id comes last, ascending
    const sorted = await Q.sessionsPage({}, { limit: 4, sort: [{ field: 'startedAt', direction: 'desc' }] }, ctxOf((held as any).sUser));
    expect(sorted.items.map((s: { id: string }) => s.id)).toEqual([lo, mid, hi, old]);
  });

  it('usageEventsPage: the default is createdAt desc, then id desc', async () => {
    for (const [id, createdAt] of [[lo, NEWEST], [hi, NEWEST], [mid, NEWEST], [old, OLDER]] as const) {
      await db.usageEvent.create({ data: { id, type: 'read', userId: (held as any).uUser, createdAt } as any });
    }
    const page = await Q.usageEventsPage({}, { limit: 4 }, ctxOf((held as any).uUser));
    expect(page.items.map((e: { id: string }) => e.id)).toEqual([hi, mid, lo, old]);
    const sorted = await Q.usageEventsPage({}, { limit: 4, sort: [{ field: 'createdAt', direction: 'desc' }] }, ctxOf((held as any).uUser));
    expect(sorted.items.map((e: { id: string }) => e.id)).toEqual([lo, mid, hi, old]);
  });

  it('sessionsPage refuses a bad sort before anything is read, even where a blank workerRef would read nothing', async () => {
    const who = ctxOf((held as any).sUser);
    // A blank workerRef narrows to the empty page without an error (the read gate), so only the sort check can refuse here.
    const blank = await Q.sessionsPage({}, { workerRef: '   ' }, who);
    expect({ items: blank.items.length, total: blank.total }).toEqual({ items: 0, total: 0 });
    await expect(Q.sessionsPage({}, { workerRef: '   ', sort: [{ field: 'type' }, { field: 'type', direction: 'desc' }] }, who))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(Q.sessionsPage({}, { workerRef: '   ', sort: [{ field: 'userId' }] }, who))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
});

describe('#603 agentTasksPage cursors and sort', () => {
  const page = (args: Record<string, unknown>) => Q.agentTasksPage({}, { appRef: (held as any).appId, ...args }, ctxOf((held as any).userId));
  it('a cursor used with a sort is refused; a sorted page makes none; an unsorted page still does', async () => {
    const first = await page({ limit: 2 });
    expect(first.nextCursor).toBeTruthy();
    await expect(page({ limit: 2, after: first.nextCursor, sort: [{ field: 'title' }] })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    const sorted = await page({ limit: 2, sort: [{ field: 'title' }] });
    expect(sorted.hasMore).toBe(true);
    expect(sorted.nextCursor).toBeNull();
    const next = await page({ limit: 2, after: first.nextCursor });
    expect(next.items).toHaveLength(2);
  });
  it('sort changes no total and no gate: another App\'s caller still gets APP_NOT_FOUND', async () => {
    expect((await page({ limit: 1, sort: [{ field: 'title' }] })).total).toBe(6);
    const stranger = await user('x');
    await expect(Q.agentTasksPage({}, { appRef: (held as any).appId, sort: [{ field: 'title' }] }, ctxOf(stranger.id))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
  });
});
