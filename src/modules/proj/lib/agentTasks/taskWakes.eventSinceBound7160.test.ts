/**
 * #7160 — `pendingSubscribedEventWakes` reads only the events its spec can match. The statement on main joined every event of
 * the App and filtered `since` and the types after the join, so each dueWakes poll read the App's whole event history (920 ms
 * on a production-shaped copy). Two kinds of pin:
 *
 * - SAME ANSWER: for several subscribers, mixed `since`, per-subscription tag, role and type filters, deliveries at every
 *   chain position, ties on `created_at` across a page boundary and the 20-page cap, the function returns exactly what main's
 *   statement (`mainPendingSubscribedEventWakes`, copied below verbatim from main 31b0642220) returns.
 * - ROWS READ: every scan of the events carries, in its own conditions, a constant `created_at` bound (page 1: the spec's
 *   earliest `since`; page 2: its cursor) and the subscribed types, and no single pass of it returns more events than lie in
 *   that bound. From EXPLAIN ANALYZE of the statement the function sends, per pass, so the pin holds whatever plan is picked.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { pendingSubscribedEventWakes, SUBSCRIBER_ALARM_CHAIN_INDEX, type EventSubscription, type PendingTaskWake } from './taskWakes.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);

let app: { id: string };
let otherApp: { id: string };
let workers: Array<{ id: string; role: string | null }>;
let owner: { id: string };

async function seedApp() {
  const suffix = generateId().slice(-10).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'w7160', urn: `w7160-${suffix}.com` } });
  owner = await db.user.create({
    data: { id: generateId(), githubId: 7_160_000 + Math.floor(Math.random() * 100_000), githubUsername: `w7160-${suffix}`, roles: ['READER'] },
    select: { id: true },
  });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  const mk = async (n: string) => {
    const a = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: n, urn: `${org.urn}:${n}` }, select: { id: true } });
    await db.appAgent.create({ data: { appId: a.id, agentId: agent.id } });
    return a;
  };
  app = await mk('team');
  otherApp = await mk('other');
  // 40 workers, for the 40-subscriber shapes of #7160's table; roles cycle (case differs on purpose for the role filter).
  const roles = ['Reviewer', null, 'reviewer', 'Builder', null];
  workers = [];
  for (let i = 0; i < 40; i++) {
    const role = roles[i % roles.length]!;
    const w = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: `W${i}`, slug: `w${i}`, role },
      select: { id: true, role: true },
    });
    workers.push(w);
  }
}

/** Events in bulk: `rows` of [type, ms offset from T0, task index]; tasks are created first, alternating tags and assignees. */
async function seedEvents(appId: string, rows: Array<[string, number, number]>, taskCount: number) {
  const tasks: string[] = [];
  for (let i = 0; i < taskCount; i++) {
    const t = await db.agentTask.create({
      data: {
        appId, title: `T${i}`, tags: i % 3 === 0 ? ['lag'] : [], ownerUserId: owner.id, createdAt: new Date(T0 - 40 * DAY),
        ...(appId === app.id && i % 2 === 0 ? { assigneeWorkerId: workers[i % workers.length]!.id, assignedAt: new Date(T0 - 40 * DAY) } : {}),
      },
      select: { id: true },
    });
    tasks.push(t.id);
  }
  const ids = rows.map(() => generateId());
  await db.agentTeamEvent.createMany({
    data: rows.map(([type, offset, task], i) => ({ id: ids[i]!, appId, taskId: tasks[task % taskCount]!, type, payload: {}, createdAt: new Date(T0 + offset) })),
  });
  return ids;
}

const sub = (types: string[], sinceDaysAgo: number, filters: { tag?: string; role?: string } = {}): EventSubscription => ({
  types, since: new Date(T0 - sinceDaysAgo * DAY), tag: filters.tag ?? null, assigneeRole: filters.role ?? null,
});

const flatten = (m: Map<string, PendingTaskWake[]>) =>
  [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.map((p) => `${p.eventId}|${p.taskId}|${p.eventType}|${p.at.toISOString()}|${p.chainIndex}`)]);

beforeEach(async () => {
  await cleanDb(db);
  await seedApp();
});

describe('#7160 same answer as main', () => {
  it('several subscribers, mixed since, filters, deliveries, page-boundary ties and the 20-page cap', async () => {
    // 3,500 events over 30 days in groups of three that share a created_at (ties on created_at, broken by id, then worker id),
    // of five types; 120 of them in the other App.
    const types = ['task.finished', 'review.verdict', 'task.progress', 'task.assigned', 'chat.posted'];
    const rows: Array<[string, number, number]> = [];
    for (let i = 0; i < 3500; i++) rows.push([types[i % types.length]!, -30 * DAY + Math.floor(i / 3) * Math.floor((30 * DAY) / 1167), i]);
    const ids = await seedEvents(app.id, rows, 60);
    await seedEvents(otherApp.id, rows.slice(0, 120), 4);
    // Deliveries: W1 has every third event delivered at the subscriber position, W2 some at a chain position (also
    // delivered), W3 some recorded but not delivered (still pending), W0 none.
    const deliveries: Prisma.WorkerDeliveryTaskEventCreateManyInput[] = [];
    ids.forEach((id, i) => {
      if (i % 3 === 0) deliveries.push({ workerId: workers[1]!.id, eventId: id, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, deliveredAt: new Date(T0) });
      if (i % 5 === 1) deliveries.push({ workerId: workers[2]!.id, eventId: id, chainIndex: 0, deliveredAt: new Date(T0) });
      if (i % 4 === 2) deliveries.push({ workerId: workers[3]!.id, eventId: id, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, deliveredAt: null, undeliverableAt: new Date(T0), undeliverableReason: 'dormant' });
      // W4, the issue's case: everything but the last day already delivered.
      if (T0 + rows[i]![1] < T0 - DAY) deliveries.push({ workerId: workers[4]!.id, eventId: id, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, deliveredAt: new Date(T0) });
    });
    await db.workerDeliveryTaskEvent.createMany({ data: deliveries });

    const specs: Array<Array<{ workerId: string; subscriptions: EventSubscription[] }>> = [
      // Many pending rows: enough for the 20-page cap (W0 and W3 on four types each over 30 days).
      [
        { workerId: workers[0]!.id, subscriptions: [sub(['task.finished', 'review.verdict', 'task.progress', 'task.assigned'], 31)] },
        { workerId: workers[3]!.id, subscriptions: [sub(['task.finished', 'review.verdict', 'task.progress', 'task.assigned'], 31)] },
        { workerId: workers[1]!.id, subscriptions: [sub(['task.finished', 'review.verdict', 'task.progress', 'task.assigned', 'chat.posted'], 31)] },
        { workerId: workers[2]!.id, subscriptions: [sub(['task.finished', 'review.verdict', 'task.progress', 'task.assigned', 'chat.posted'], 31)] },
      ],
      // Mixed since and disjoint types, two subscriptions on one worker with different since, tag and role filters.
      [
        { workerId: workers[0]!.id, subscriptions: [sub(['task.finished'], 7), sub(['review.verdict'], 20, { tag: 'lag' })] },
        { workerId: workers[1]!.id, subscriptions: [sub(['chat.posted'], 2)] },
        { workerId: workers[2]!.id, subscriptions: [sub(['task.progress', 'task.assigned'], 12, { role: 'REVIEWER' })] },
        { workerId: workers[4]!.id, subscriptions: [sub(['task.finished', 'chat.posted'], 1), sub([], 29)] },
      ],
      // The shapes measured on #7160 (types task.finished and review.verdict, one subscription each):
      ...[
        [[4], [7]], // the issue's case: one worker, 7 days, all but the last day delivered
        [[0], [7]], // one worker, 7 days, none delivered
        [[0, 1, 2, 3], [7]], // four workers, 7 days
        [[...Array(10).keys()], [7]], // ten workers, 7 days
        [[0, 1, 2, 3], [17, 7, 3, 1]], // four workers, mixed since
        [[...Array(40).keys()], [17]], // forty workers, 17 days (capped at 20 pages)
        [[...Array(40).keys()], [1]], // forty workers, 1 day: the undelivered backlog
      ].map(([ws, days]) => ws!.map((w, i) => ({ workerId: workers[w]!.id, subscriptions: [sub(['task.finished', 'review.verdict'], days![i % days!.length]!)] }))),
      // One subscriber whose answer fills exactly page 1 and spills a few rows onto page 2.
      [{ workerId: workers[0]!.id, subscriptions: [sub(['task.finished', 'review.verdict'], 30 * (520 / 1400))] }],
      // A worker of another App, an empty type list and a since in the future: no rows for them.
      [
        { workerId: generateId(), subscriptions: [sub(['task.finished'], 30)] },
        { workerId: workers[1]!.id, subscriptions: [sub([], 30)] },
        { workerId: workers[2]!.id, subscriptions: [sub(['task.finished'], -1)] },
      ],
    ];
    for (const [n, spec] of specs.entries()) {
      const expected = await mainPendingSubscribedEventWakes(db, app.id, spec);
      const actual = await pendingSubscribedEventWakes(db, app.id, spec);
      expect(flatten(actual), `spec ${n}`).toEqual(flatten(expected));
      if (n === 0) expect([...expected.values()].reduce((s, l) => s + l.length, 0), 'spec 0 reaches the 20-page cap').toBe(20 * 500);
      if (n === specs.length - 2) expect([...expected.values()].reduce((s, l) => s + l.length, 0), 'the spill spec spills onto page 2').toBeGreaterThan(500);
      if (n === 7) expect([...expected.values()].reduce((s, l) => s + l.length, 0), 'forty workers, 17 days, reach the cap').toBe(20 * 500);
    }
  }, 120_000);
});

describe('#7160 rows read', () => {
  it('page 1 reads only events at or after the earliest since and of a subscribed type; page 2 none older than its cursor', async () => {
    // 4,200 events over 30 days: 1,200 of the subscribed type, 3,000 of others. One subscriber from 20 days back.
    const rows: Array<[string, number, number]> = [];
    for (let i = 0; i < 4200; i++) rows.push([i % 7 < 2 ? 'task.finished' : 'task.progress', -30 * DAY + i * Math.floor((30 * DAY) / 4200), i]);
    await seedEvents(app.id, rows, 20);
    const since = new Date(T0 - 20 * DAY);
    const spec = [{ workerId: workers[0]!.id, subscriptions: [{ types: ['task.finished'], since, tag: null, assigneeRole: null }] }];

    const sent: Prisma.Sql[] = [];
    const spy = { $queryRaw: (sql: Prisma.Sql) => { sent.push(sql); return db.$queryRaw(sql); } } as unknown as PrismaClient;
    const out = await pendingSubscribedEventWakes(spy, app.id, spec);
    const wakes = out.get(workers[0]!.id) ?? [];
    expect(wakes.length).toBeGreaterThan(500);
    expect(sent.length).toBe(2);

    const inRange = (from: Date) => rows.filter(([type, offset]) => type === 'task.finished' && T0 + offset >= from.getTime()).length;
    // A constant created_at bound (a bound parameter, shown as `('…'::cstring)::timestamp`, or a literal; not w.since) and the
    // type list, in every scan's own conditions.
    const bounded = /created_at >= \(?'[0-9T:. -]+'(?:::cstring\))?::timestamp without time zone/;
    const typed = /type = ANY \('\{task\.finished\}'::text\[\]\)/;
    for (const [page, sql, from] of [['page 1', sent[0]!, since], ['page 2', sent[1]!, wakes[499]!.at]] as const) {
      const scan = await eventScans(sql);
      for (const c of scan.conditions) {
        expect(c, `${page}: a constant created_at bound at the scan`).toMatch(bounded);
        expect(c, `${page}: the type list at the scan`).toMatch(typed);
      }
      expect(scan.maxRowsPerPass, page).toBeLessThanOrEqual(inRange(from));
    }
  }, 60_000);
});

/**
 * Each scan of agent_team_events in the statement's plan, from EXPLAIN ANALYZE: the most rows one pass of it returned, and its
 * own conditions. Per pass, not summed over loops: with no table statistics a planner may rescan a bounded scan once per outer
 * row (hosted CI rescanned it once per task), which reads no event outside the bound. The conditions show the bounds are applied
 * AT the scan, whatever the plan; on main `since` was only a join filter and the types a semi join, so no scan carried them.
 */
async function eventScans(sql: Prisma.Sql): Promise<{ maxRowsPerPass: number; conditions: string[] }> {
  const [row] = await db.$queryRaw<Array<{ 'QUERY PLAN': unknown }>>(Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
  const plan = (row!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan;
  const scans: PlanNode[] = [];
  const walk = (n: PlanNode) => {
    if (n['Relation Name'] === 'agent_team_events') scans.push(n);
    for (const c of n.Plans ?? []) walk(c);
  };
  walk(plan);
  expect(scans.length, 'the plan scans agent_team_events').toBeGreaterThan(0);
  return {
    maxRowsPerPass: Math.max(...scans.map((n) => n['Actual Rows'])),
    conditions: scans.map((n) => [n['Index Cond'], n['Recheck Cond'], n.Filter].filter(Boolean).join(' AND ')),
  };
}
type PlanNode = { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Index Cond'?: string; 'Recheck Cond'?: string; Filter?: string; Plans?: PlanNode[] };

// ---- main 31b0642220's statement, verbatim, as the reference answer ---------------------------------------------------------
const liveApp = (t: string) => Prisma.sql`EXISTS (
  SELECT 1 FROM apps a LEFT JOIN organizations o ON o.id = a.organization_id
  WHERE a.id = ${Prisma.raw(t)}.app_id AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL
    AND (a.organization_id IS NULL OR o.deleted_at IS NULL))`;
async function mainPendingSubscribedEventWakes(
  db: PrismaClient, appId: string, workers: Array<{ workerId: string; subscriptions: EventSubscription[] }>,
): Promise<Map<string, PendingTaskWake[]>> {
  const out = new Map<string, PendingTaskWake[]>();
  const spec = workers
    .map((w) => {
      const subs = w.subscriptions
        .map((x) => ({ types: [...new Set(x.types)], since: x.since.toISOString(), tag: x.tag, role: x.assigneeRole }))
        .filter((x) => x.types.length > 0);
      return {
        worker_id: w.workerId,
        types: [...new Set(subs.flatMap((x) => x.types))],
        since: subs.length === 0 ? null : new Date(Math.min(...subs.map((x) => Date.parse(x.since)))).toISOString(),
        subs,
      };
    })
    .filter((w) => w.types.length > 0 && w.since !== null);
  if (spec.length === 0) return out;

  type Row = { workerId: string; eventId: string; type: string; taskId: string; title: string; handle: string; at: Date };
  let after: { at: Date; eventId: string; workerId: string } | null = null;
  for (let page = 0; page < 20; page++) {
    const rows: Row[] = await db.$queryRaw<Row[]>(Prisma.sql`
      SELECT w.worker_id AS "workerId", e.id AS "eventId", e.type, t.id AS "taskId", t.title, t.handle, e.created_at AS at
      FROM jsonb_to_recordset(${JSON.stringify(spec)}::jsonb) AS w(worker_id text, types jsonb, since timestamp, subs jsonb)
      JOIN workers ww ON ww.id = w.worker_id AND ww.app_id = ${appId} AND ww.retired_at IS NULL
      JOIN agent_team_events e ON e.app_id = ${appId} AND e.created_at >= w.since
           AND e.type IN (SELECT jsonb_array_elements_text(w.types))
      JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
      LEFT JOIN workers aw ON aw.id = t.assignee_worker_id AND aw.app_id = t.app_id
      WHERE ${liveApp('t')}
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset(w.subs) AS s(types jsonb, since timestamp, tag text, role text)
                    WHERE e.created_at >= s.since AND e.type IN (SELECT jsonb_array_elements_text(s.types))
                      AND (s.tag IS NULL OR s.tag = ANY (t.tags))
                      AND (s.role IS NULL OR lower(aw.role) = lower(s.role)))
        AND NOT EXISTS (SELECT 1 FROM worker_delivery_task_events x WHERE x.worker_id = w.worker_id AND x.event_id = e.id AND x.delivered_at IS NOT NULL)
        AND (${after === null ? Prisma.sql`TRUE` : Prisma.sql`(e.created_at, e.id, w.worker_id) > (${toNaiveUtc(after.at)}::timestamp, ${after.eventId}, ${after.workerId})`})
      ORDER BY e.created_at, e.id, w.worker_id
      LIMIT 500`);
    for (const r of rows) {
      out.set(r.workerId, [...(out.get(r.workerId) ?? []), {
        workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, event: 'EVENT',
        title: r.title, handle: r.handle, at: r.at, eventType: r.type,
      }]);
    }
    if (rows.length < 500) break;
    const last = rows[rows.length - 1]!;
    after = { at: last.at, eventId: last.eventId, workerId: last.workerId };
  }
  return out;
}
