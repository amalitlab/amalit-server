/**
 * #9341 (#2213 S5, cor:api:120:04) — the platform-module `<field>Page` siblings: `mySecretReadClientsPage`,
 * `secretChangeRequestsPage`, `dashboardWidgetDataPage`, `agentTaskListPage`, `agentProcessListPage`, `questionLogsPage`
 * and `chatAiConfigChoicesPage`. Each is pinned for: 25 rows -> default page of 20, total 25, hasMore true; the pages joined
 * equal the old field's rows in its order; the size edges (limit 0, null, negative, over 200, offset past the end); and the
 * old field's access answer for every caller the old field refuses or empties.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as questionsModule from './resolvers.questions.js';
import { WIDGET_DATA_PROVIDERS } from './resolvers.dashboard.js';
import { memoryQueries } from '../../../../core/api/graphql/schema/resolvers.query.memory.js';

/**
 * #10166: the budget of a row that walks 25 or more rows, or runs a handful of gated resolver calls, on a loaded runner. The default 5,000 ms is
 * what CI's `agentProcessListPage: 25 processes` (5,726 ms) and its sibling (4,142 ms) overran once on a slow shard. Measured with the database
 * pinned to one CPU under fifteen busy loops, over 50 runs: that row takes 14.3 s on average (22.0 s at most) and its sibling 6.7 s (7.5 s), the
 * next six 2.7 to 3.7 s (9.4 s at most), and every other row under 2.3 s. A row that reached 2.5 s there (half the default) has this budget; the
 * others keep the default. It is not an assertion loosened: a stall still fails, at 60 s.
 */
const PAGE_WALK_MS = 60_000;

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
type Page<T = any> = { items: T[]; total: number; hasMore: boolean };

const code = async (p: Promise<unknown>) => p.then(() => null, (e: any) => (e instanceof GraphQLError ? String(e.extensions?.code) : e.name ?? String(e)));

/** Walk every page at `size`; check total and hasMore on each; return the rows in order. */
async function walk(read: (a: Record<string, unknown>) => Promise<Page>, total: number, size: number) {
  const out: any[] = [];
  for (let offset = 0; offset < total; offset += size) {
    const p = await read({ limit: size, offset });
    expect(p.total).toBe(total);
    expect(p.hasMore).toBe(offset + p.items.length < total);
    out.push(...p.items);
  }
  expect(await read({ limit: size, offset: total })).toEqual({ items: [], total, hasMore: false });
  return out;
}

/** The shared size rules: default 20, 0 / null-ish / negative are count-only or default, over 200 is served as 200, offset below 0 is 0. */
async function sizeEdges(read: (a: Record<string, unknown>) => Promise<Page>, total: number) {
  const def = await read({});
  expect(def.items).toHaveLength(Math.min(20, total));
  expect(def).toMatchObject({ total, hasMore: total > 20 });
  expect((await read({ limit: null })).items).toHaveLength(Math.min(20, total));
  expect(await read({ limit: 0 })).toEqual({ items: [], total, hasMore: total > 0 });
  expect(await read({ limit: -4 })).toEqual({ items: [], total, hasMore: total > 0 });
  expect((await read({ limit: 100_000 })).items).toHaveLength(Math.min(200, total));
  expect((await read({ limit: 2, offset: -9 })).items).toEqual((await read({ limit: 2, offset: 0 })).items);
  expect(await read({ offset: total + 5 })).toEqual({ items: [], total, hasMore: false });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

// ───────────────────────────────── mySecretReadClientsPage ─────────────────────────────────
describe('mySecretReadClientsPage', () => {
  let ownerId: string; let appId: string; let secretId: string; let workerId: string; let clientId: string; let grantId: string;
  const ctx = (userId = ownerId, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
  const spent = async () => Number((await db.rateLimitBucket.aggregate({ _sum: { used: true }, where: { fieldClass: 'OTHER_READS' } }))._sum.used ?? 0);
  const page = (a: Record<string, unknown> = {}, c = ctx()) => Q.mySecretReadClientsPage({}, a, c) as Promise<Page>;

  async function copyClients(n: number) {
    const tag = generateId();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`INSERT INTO grants SELECT (jsonb_populate_record(g, jsonb_build_object('id', $2 || 'g' || n))).*
        FROM grants g, generate_series(1, $3::int) n WHERE g.id = $1`, grantId, tag, n);
      await tx.$executeRawUnsafe(`INSERT INTO secret_read_clients SELECT (jsonb_populate_record(c, jsonb_build_object('id', $2 || 'c' || n,
          'grant_id', $2 || 'g' || n, 'secret_id', $4::text, 'created_at', c.created_at - n * interval '1 minute'))).*
        FROM secret_read_clients c, generate_series(1, $3::int) n WHERE c.id = $1`, clientId, tag, n, secretId);
    });
  }

  beforeEach(async () => {
    vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
    await cleanDb(db); await upsertPlatformActions(db);
    ownerId = (await db.user.create({ data: { handle: `p9341-${generateId()}` } })).id;
    const orgId = (await db.organization.create({ data: { name: 'P9341', urn: `p9341-${generateId()}.test` } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
    appId = (await db.app.create({ data: { name: 'P9341', urn: `p9341-${generateId()}:app`, organizationId: orgId } })).id;
    const agent = await db.agent.create({ data: { name: 'A', urn: `p9341-${generateId()}:agent`, organizationId: orgId } });
    workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'one', slug: 'one' } })).id;
    secretId = (await M.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'p', kind: 'generic', value: 'v' }, ctx())).id;
    const created = await M.issueSecretReadClient({}, { input: { secretRef: secretId, holderKind: 'WORKER', holderRef: workerId, autoDelete: false, maxReads: 2, reason: 't' } }, ctx());
    clientId = created.clientId; grantId = created.grantId;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`UPDATE grants SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute',
        verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2 WHERE id = $1`, grantId, ownerId);
    });
    await copyClients(24);
  });

  it('25 clients: default page 20 / total 25 / hasMore; the pages joined are the old field\'s rows, in its order; size edges', async () => {
    const old = await Q.mySecretReadClients({}, { limit: 200 }, ctx());
    expect(old).toHaveLength(25);
    const rows = await walk((a) => page(a), 25, 7);
    expect(rows).toEqual(old);
    await sizeEdges((a) => page(a), 25);
  }, PAGE_WALK_MS);

  it('spends the rate admission once per call; limit 0 too', async () => {
    const before = await spent();
    await page();
    const one = (await spent()) - before;
    expect(one).toBeGreaterThan(0); // the class is really charged in this environment
    await page({ limit: 0 });
    expect((await spent()) - before).toBe(2 * one);
  });

  it('a caller who can never be a person gets the empty page with total 0 and spends nothing', async () => {
    const before = await spent();
    const callers = [ctx(ownerId, { appId, appKeyId: 'k' }), ctx(ownerId, { impersonation: { by: 'op' } as any }), ctx(ownerId, { appId, clientId: 'run:x' } as any), ctx(ownerId, { userId: undefined })];
    for (const c of callers) {
      expect(await page({}, c)).toEqual({ items: [], total: 0, hasMore: false });
      expect(await Q.mySecretReadClients({}, {}, c)).toEqual([]);
    }
    expect(await spent()).toBe(before);
  });

  it('a bound worker sees only its own holder clients, as the old field does', async () => {
    const mine = await runAsActor({ workerId, agentId: null }, () => page({ limit: 200 }));
    const old = await runAsActor({ workerId, agentId: null }, () => Q.mySecretReadClients({}, { limit: 200 }, ctx()));
    expect(mine.items).toEqual(old);
    expect(mine.total).toBe(old.length);
  });
});

// ───────────────────────────────── secretChangeRequestsPage ─────────────────────────────────
describe('secretChangeRequestsPage', () => {
  let userId: string; let otherId: string; let appId: string;
  const ctx = (over: Record<string, unknown> = {}): Context => ({ db, userId, roles: [], ...over } as unknown as Context);
  const page = (a: Record<string, unknown> = {}, c = ctx()) => Q.secretChangeRequestsPage({}, a, c) as Promise<Page>;
  const bulk = (n: number, requester = userId) => db.$executeRawUnsafe(`INSERT INTO secret_change_requests
    (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,write_version,created_at,expires_at)
    SELECT 'bulk-' || $3 || lpad(g::text,4,'0'), $1, 'n' || g, 'generic', '{}'::jsonb, 'DELETE', $2, 'open', 'snap', false,
      (clock_timestamp() AT TIME ZONE 'UTC') - g * interval '1 second', (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 hour'
    FROM generate_series(1, ${n}) g`, appId, requester, generateId());

  beforeEach(async () => {
    vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32)); vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', 'localhost'); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'http://localhost:4000');
    await cleanDb(db); await upsertPlatformActions(db);
    userId = (await db.user.create({ data: { email: `${generateId()}@p9341.test` } })).id;
    otherId = (await db.user.create({ data: { email: `${generateId()}@p9341.test` } })).id;
    appId = (await db.app.create({ data: { ownerUserId: userId, name: 'P9341', urn: `${generateId().toLowerCase()}:p9341` } })).id;
  });

  it('25 open requests: pages joined equal the old field, newest first; size edges; never another user\'s rows or total', async () => {
    await bulk(25); await bulk(4, otherId);
    const old = await Q.secretChangeRequests({}, {}, ctx());
    expect(old).toHaveLength(25);
    expect(await walk((a) => page(a), 25, 7)).toEqual(old);
    await sizeEdges((a) => page(a), 25);
  });

  it('the pages reach every request past the old cut of 100', async () => {
    await bulk(105);
    expect(await Q.secretChangeRequests({}, {}, ctx())).toHaveLength(100);
    const rows = await walk((a) => page(a), 105, 50);
    expect(new Set(rows.map((r) => r.id)).size).toBe(105);
    expect(rows.slice(0, 100)).toEqual(await Q.secretChangeRequests({}, {}, ctx()));
  });

  it('an unswept expired request is neither listed nor counted', async () => {
    await bulk(3);
    await db.$executeRaw`INSERT INTO secret_change_requests (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,write_version,expires_at)
      VALUES (${`exp-${generateId()}`},${appId},'expired','generic','{}'::jsonb,'DELETE',${userId},'open','snap',false,(clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second')`;
    const p = await page();
    expect(p.total).toBe(3);
    expect(p.items).toHaveLength(3);
  });

  it('every non-person caller gets the empty page with total 0 (no oracle), signing off included', async () => {
    await bulk(3);
    const none = { items: [], total: 0, hasMore: false };
    for (const over of [{ impersonation: {} }, { appKeyId: 'k' }, { userId: undefined }, { sessionBindingRefused: true }, { clientId: 'run:some-run' }]) {
      expect(await page({}, ctx(over)), JSON.stringify(over)).toEqual(none);
      expect(await Q.secretChangeRequests({}, {}, ctx(over))).toEqual([]);
    }
    expect(await runAsActor({ workerId: generateId(), agentId: null }, () => page())).toEqual(none);
    expect(await page({}, ctx({ userId: otherId }))).toEqual(none);
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    expect(await page()).toEqual(none);
    expect(await Q.secretChangeRequests({}, {}, ctx())).toEqual([]);
  });
});

// ───────────────────────────────── dashboardWidgetDataPage ─────────────────────────────────
describe('dashboardWidgetDataPage', () => {
  let userId: string;
  const ctx = (extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], workerCredential: null, ...extra });
  const page = (a: Record<string, unknown> = {}, c = ctx()) => Q.dashboardWidgetDataPage({}, a, c) as Promise<Page>;

  beforeEach(async () => {
    await cleanDb(db);
    userId = (await db.user.create({ data: { handle: `dash-${generateId()}`, roles: ['READER'] } })).id;
    // 25 placements, each with its own configuration so none is deduplicated; position order is the index order.
    await db.dashboardWidget.createMany({ data: Array.from({ length: 25 }, (_, i) => ({
      userId, type: 'MEMORY_STATS' as const, position: i, config: { n: i },
    })) });
  });

  it('25 widgets: default page 20, pages joined equal the old field in position order, size edges', async () => {
    const old = await Q.dashboardWidgetData({}, {}, ctx());
    expect(old).toHaveLength(25);
    expect(await walk((a) => page(a), 25, 7)).toEqual(old);
    await sizeEdges((a) => page(a), 25);
  });

  it('limit 5 runs the providers of those 5 widgets only; limit 0 runs none', async () => {
    const spy = vi.spyOn(memoryQueries, 'memories');
    const p = await page({ limit: 5 });
    expect(p).toMatchObject({ total: 25, hasMore: true });
    expect(p.items).toHaveLength(5);
    expect(spy).toHaveBeenCalledTimes(5);
    spy.mockClear();
    expect(await page({ limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
    expect(spy).not.toHaveBeenCalled();
    // duplicates of one configured widget on a page still run once
    await db.dashboardWidget.updateMany({ where: { userId }, data: { config: { n: 0 } } });
    spy.mockClear();
    expect((await page({ limit: 5 })).items).toHaveLength(5);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('never another user\'s widgets; a non-user or impersonated caller gets the empty page', async () => {
    const other = (await db.user.create({ data: { handle: `dash-o-${generateId()}`, roles: ['READER'] } })).id;
    await db.dashboardWidget.create({ data: { userId: other, type: 'AGENT_STATS', position: 0 } });
    expect((await page({ limit: 200 })).total).toBe(25);
    const none = { items: [], total: 0, hasMore: false };
    expect(await page({}, ctx({ userId: undefined }))).toEqual(none);
    expect(await page({}, ctx({ impersonation: { actorId: other } } as any))).toEqual(none);
    expect(await Q.dashboardWidgetData({}, {}, ctx({ userId: undefined }))).toEqual([]);
  });
  // #9421 item 2: every DashboardWidgetType has a provider, so the "no provider is in neither rows nor total" rule is the row
  // query's own `type IN (provider types)` filter. It is pinned by taking one provider out of the map for the test and seeding
  // that type: the placement is in neither the rows nor the total. Without the filter it is counted (total 26).
  it('a placement whose type has no provider is in neither the rows nor the total', async () => {
    const provider = WIDGET_DATA_PROVIDERS.get('AGENT_STATS')!;
    await db.dashboardWidget.create({ data: { userId, type: 'AGENT_STATS', position: 99 } });
    expect((await page({ limit: 200 })).total).toBe(26);
    WIDGET_DATA_PROVIDERS.delete('AGENT_STATS');
    try {
      const p = await page({ limit: 200 });
      expect(p.total).toBe(25);
      expect(p.items).toHaveLength(25);
      expect((await page({ limit: 0 })).total).toBe(25);
    } finally {
      WIDGET_DATA_PROVIDERS.set('AGENT_STATS', provider);
    }
  });
});

// ───────────────────────────── agentTaskListPage / agentProcessListPage ─────────────────────────────
describe('agentTaskListPage and agentProcessListPage', () => {
  let org: { id: string; urn: string }; let reader: string; let outsider: string; let agentId: string;
  const ctx = (userId = reader, extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId, roles: ['READER'], ...extra });

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    org = await db.organization.create({ data: { name: 'Lists', urn: `p9341-${n}.example` }, select: { id: true, urn: true } });
    reader = (await db.user.create({ data: { handle: `p9341r-${n}`, roles: ['READER'] } })).id;
    outsider = (await db.user.create({ data: { handle: `p9341o-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'a', urn: `${org.urn}:a-system` } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'a', urn: `${org.urn}:a`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
    agentId = agent.id;
    const idx = await db.node.create({ data: { memoryId: mem.id, loc: 'processes', name: 'processes', content: 'x' } });
    for (let i = 0; i < 25; i++) {
      const loc = String(i).padStart(2, '0');
      await db.node.create({ data: { memoryId: mem.id, loc: `tasks:t${loc}`, name: `t${loc}`, content: 'b', isRunnable: true } });
      const proc = await db.node.create({ data: { memoryId: mem.id, loc: `processes:p${loc}`, name: `p${loc}`, content: 'b', role: 'process' } });
      await db.edge.create({ data: { memoryId: mem.id, sourceId: proc.id, targetId: idx.id, name: `when ${loc}`, loc: `e${loc}` } });
    }
    await db.agent.update({ where: { id: agentId }, data: { processesIndexRef: idx.id } });
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  });

  const ids = (rows: any[]) => rows.map((r) => r.node.id);

  it('agentTaskListPage: 25 tasks, pages joined equal agentTaskList in its order, size edges', async () => {
    const old = await Q.agentTaskList({}, { ref: agentId }, ctx());
    expect(old).toHaveLength(25);
    const read = (a: Record<string, unknown>) => Q.agentTaskListPage({}, { ref: agentId, ...a }, ctx()) as Promise<Page>;
    expect(ids(await walk(read, 25, 7))).toEqual(ids(old));
    await sizeEdges(read, 25);
  }, PAGE_WALK_MS);

  it('agentProcessListPage: 25 processes, pages joined equal agentProcessList in its order, size edges', async () => {
    const old = await Q.agentProcessList({}, { ref: agentId }, ctx());
    expect(old).toHaveLength(25);
    const read = (a: Record<string, unknown>) => Q.agentProcessListPage({}, { ref: agentId, ...a }, ctx()) as Promise<Page>;
    expect(ids(await walk(read, 25, 7))).toEqual(ids(old));
    await sizeEdges(read, 25);
  }, PAGE_WALK_MS);

  it('gate parity: the page refuses or empties exactly as the old field does, for an outsider and an unknown Agent', async () => {
    for (const [oldName, pageName] of [['agentTaskList', 'agentTaskListPage'], ['agentProcessList', 'agentProcessListPage']] as const) {
      for (const [ref, c] of [[agentId, ctx(outsider)], [generateId(), ctx()], [agentId, ctx(reader, { userId: undefined })]] as const) {
        const o = await Q[oldName]({}, { ref }, c).then((r: any[]) => ({ rows: r.length }), (e: any) => ({ code: e.extensions?.code, message: e.message }));
        const p = await Q[pageName]({}, { ref }, c).then((r: Page) => ({ rows: r.total }), (e: any) => ({ code: e.extensions?.code, message: e.message }));
        expect(p, `${pageName} ${String(ref).slice(0, 4)}`).toEqual(o);
      }
    }
  }, PAGE_WALK_MS);
});

// ───────────────────────────────────── questionLogsPage ─────────────────────────────────────
describe('questionLogsPage', () => {
  let admin: string; let outsider: string; let orgId: string; let mem: { id: string };
  const as = (userId = admin): Context => ({ db, userId, roles: [], workerCredential: null }) as Context;
  const read = (a: Record<string, unknown> = {}, c = as()) => Q.questionLogsPage({}, { memoryRef: mem.id, ...a }, c) as Promise<Page>;

  beforeEach(async () => {
    await cleanDb(db);
    admin = (await db.user.create({ data: { handle: `ql-${generateId()}` } })).id;
    outsider = (await db.user.create({ data: { handle: `qlo-${generateId()}` } })).id;
    orgId = (await db.organization.create({ data: { name: 'QL', urn: `ql-${generateId()}.test` } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
    mem = await M.createMemory(null, { orgRef: orgId, name: 'logs' }, as());
    const first = await M.createQuestionLog(null, { memoryRef: mem.id, loc: 'questions', defaultDeciders: [admin] }, as());
    const tpl = await db.node.findUniqueOrThrow({ where: { id: first.row.id } });
    // 200 more logs: the 201st is beyond questionLogs's cap of 200.
    const { id: _id, ...rest } = tpl;
    await db.node.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ ...rest, loc: `questions-${String(i).padStart(3, '0')}`, urn: undefined })) as any });
  });

  it('201 logs: total 201 where the old field refuses; the pages reach all, in (memory, loc) order; size edges', async () => {
    expect(await code(Q.questionLogs({}, { memoryRef: mem.id }, as()))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
    const rows = await walk((a) => read(a), 201, 50);
    const locs = rows.map((r) => r.row.loc);
    expect(new Set(locs).size).toBe(201);
    // An explicit expectation, not the JS sort of the result: the database orders by its own collation, and the two agree only for these ASCII locs.
    expect(locs).toEqual(['questions', ...Array.from({ length: 200 }, (_, i) => `questions-${String(i).padStart(3, '0')}`)]);
    await sizeEdges((a) => read(a), 201);
  }, PAGE_WALK_MS);

  it('below the cap the pages joined equal the old field', async () => {
    await db.node.deleteMany({ where: { memoryId: mem.id, loc: { gte: 'questions-024' } } }); // 1 + 24 = 25 logs
    const old = await Q.questionLogs({}, { memoryRef: mem.id }, as());
    expect(old).toHaveLength(25);
    const rows = await walk((a) => read(a), old.length, 7);
    expect(rows.map((r) => r.row.id)).toEqual(old.map((r: any) => r.row.id));
  }, PAGE_WALK_MS);

  it('scope rules as the old field: unknown or unreadable is the empty page; both or neither ref is BAD_USER_INPUT', async () => {
    const none = { items: [], total: 0, hasMore: false };
    expect(await read({}, as(outsider))).toEqual(none);
    expect(await Q.questionLogsPage({}, { memoryRef: generateId() }, as())).toEqual(none);
    expect(await Q.questionLogsPage({}, { appRef: generateId() }, as())).toEqual(none);
    for (const args of [{}, { appRef: 'a', memoryRef: mem.id }]) {
      expect(await code(Q.questionLogsPage({}, args, as()))).toBe('BAD_USER_INPUT');
      expect(await code(Q.questionLogs({}, args, as()))).toBe('BAD_USER_INPUT');
    }
  }, PAGE_WALK_MS);

  it('the old field\'s cap is its own: lowering it does not touch the page', async () => {
    vi.spyOn(questionsModule.questionListBounds, 'logCap').mockReturnValue(2);
    expect(await code(Q.questionLogs({}, { memoryRef: mem.id }, as()))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
    expect((await read()).total).toBe(201);
  }, PAGE_WALK_MS);
});

// ─────────────────────────────────── chatAiConfigChoicesPage ───────────────────────────────────
describe('chatAiConfigChoicesPage', () => {
  let admin: string; let member: string; let outsider: string; let appId: string;
  const ctx = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
  const read = (a: Record<string, unknown> = {}, c = ctx(admin)) => Q.chatAiConfigChoicesPage({}, { appRef: appId, ...a }, c) as Promise<Page>;

  beforeEach(async () => {
    await cleanDb(db);
    const s = generateId();
    const org = await db.organization.create({ data: { name: 'Choices', urn: `choices-${s}.example` } });
    [admin, member, outsider] = await Promise.all(['admin', 'member', 'outsider'].map(async (h) => (await db.user.create({ data: { handle: `${h}-${s}`, roles: ['READER'] } })).id));
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
    appId = (await db.app.create({ data: { organizationId: org.id, name: 'W', urn: `${org.urn}:w` } })).id;
    await db.appMember.createMany({ data: [{ appId, userId: admin, role: 'admin' }, { appId, userId: member, role: 'reader' }] });
    // 24 enabled own configs + the built-in default = 25 rows; one disabled config is no row.
    await db.aiServiceConfig.createMany({ data: Array.from({ length: 24 }, (_, i) => ({ appId, name: `cfg-${String(i).padStart(2, '0')}`, provider: 'anthropic', model: 'm', enabled: true })) });
    await db.aiServiceConfig.create({ data: { appId, name: 'off', provider: 'anthropic', model: 'm', enabled: false } });
  });

  it('the built-in default is row 0 and counts: 24 own + 1 = 25; pages joined equal the old field; size edges', async () => {
    const old = await Q.chatAiConfigChoices({}, { appRef: appId }, ctx(admin));
    expect(old).toHaveLength(25);
    expect(old[0]).toMatchObject({ value: 'default', isDefault: true });
    const rows = await walk((a) => read(a), 25, 7);
    expect(rows).toEqual(old);
    await sizeEdges((a) => read(a), 25);
  });

  it('offset math across the default row: page 2 of size 10 starts at row 10 and the default is on page 1 only', async () => {
    const old = await Q.chatAiConfigChoices({}, { appRef: appId }, ctx(admin));
    expect((await read({ limit: 10, offset: 0 })).items).toEqual(old.slice(0, 10));
    expect((await read({ limit: 10, offset: 10 })).items).toEqual(old.slice(10, 20));
    expect((await read({ limit: 10, offset: 1 })).items).toEqual(old.slice(1, 11));
    expect((await read({ limit: 1, offset: 0 })).items).toEqual([old[0]]);
    expect((await read({ limit: 1, offset: 1 })).items).toEqual([old[1]]);
    expect(await read({ limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
  });

  it('gate parity: a missing App, a non-member, an App key and an impersonation get the old field\'s one answer', async () => {
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e.name);
    const missing = await answer(Q.chatAiConfigChoicesPage({}, { appRef: generateId() }, ctx(admin)));
    expect(missing).toBe(await answer(Q.chatAiConfigChoices({}, { appRef: generateId() }, ctx(admin))));
    for (const c of [ctx(outsider), { db, appId, roles: [] } as unknown as Context, ctx(admin, { impersonation: { actorId: outsider } } as any)]) {
      expect(await answer(read({}, c))).toBe(missing);
      expect(await answer(Q.chatAiConfigChoices({}, { appRef: appId }, c))).toBe(missing);
    }
    expect((await read({}, ctx(member))).total).toBe(25);
  });
});
