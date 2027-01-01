/**
 * #6695: `amalit_team_snapshot` takes a `status` selector, a `finishedOnly` mode and a `countsOnly` mode. The grant gate
 * (cor:agt:050:23) and the result of a call that names none of them are unchanged, and both are pinned here.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { runContext } from '../../../../platform/jobs/appRunDeps.js';
import { resolveRunTools } from '../../../../../composition/lib/runner/tools/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { ROSTER_STATES } from '../../../lib/agentTasks/roster.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
beforeAll(() => server.start());
afterAll(() => server.stop());

const STATUS_VALUES = ['backlog', 'pending', 'started', 'finished', 'cancelled'];
const WINDOW = { since: '2026-10-20T00:00:00Z', until: '2026-10-21T00:00:00Z' };
const IN_WINDOW = new Date('2026-10-20T12:00:00Z');
const BEFORE_WINDOW = new Date('2026-10-19T12:00:00Z');

let orgId: string, appId: string, otherAppId: string, agentId: string, manager: string, triggerId: string;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null });
async function wire(query: string, variables: Record<string, unknown>, c: Context) {
  const answer = await server.executeOperation({ query, variables }, { contextValue: c });
  if (answer.body.kind !== 'single') throw new Error('unexpected incremental response');
  return JSON.parse(JSON.stringify(answer.body.singleResult));
}
async function enable() {
  const out = await wire('mutation($app:ID!,$trigger:ID!){setAutomationTeamSnapshotGrant(appRef:$app,triggerKind:"SCHEDULE",triggerId:$trigger){id}}',
    { app: appId, trigger: triggerId }, ctx(manager));
  expect(out.errors).toBeUndefined();
}
async function revoke() {
  const row = await db.appAutomationTeamSnapshotGrant.findFirstOrThrow({ where: { appId, triggerId, revokedAt: null } });
  const out = await wire('mutation($id:ID!){revokeAutomationTeamSnapshotGrant(id:$id){id}}', { id: row.id }, ctx(manager));
  expect(out.errors).toBeUndefined();
}
async function mintRun(): Promise<AppRun> {
  return db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId: await testRunAgentId(db, orgId, appId), userId: null,
    triggerKind: 'SCHEDULE', triggerId, entryNodeUrn: 'hrn:node:snapshot6695.example:flows:report', status: 'RUNNING' } });
}
const tool = () => resolveRunTools(['amalit_team_snapshot']).tools.find((t) => t.name === 'amalit_team_snapshot')!;
const toolCtx = (run: AppRun) => ({ db, run, principal: runContext(db, run), log: vi.fn() });
async function snapshot(args: Record<string, unknown>): Promise<any> {
  return tool().execute(toolCtx(await mintRun()), { ...WINDOW, ...args });
}
async function refused(args: Record<string, unknown>, code = 'TEAM_SNAPSHOT_INVALID_ARGUMENT') {
  const e = await snapshot(args).then(() => null, (error) => error);
  expect(e, `expected ${code} for ${JSON.stringify(args)}, got success`).not.toBeNull();
  expect(e.extensions?.code ?? e.code).toBe(code);
}

// chk_agent_tasks_shape: a started or finished task has a start and one assignee (finished also an outcome).
const task = (title: string, status: string, extra: Record<string, unknown> = {}) => ({
  appId, title, status, ownerUserId: manager,
  ...(status === 'started' || status === 'finished' ? { startedAt: new Date('2026-10-19T00:00:00Z'), assignedAt: new Date('2026-10-19T00:00:00Z'), assigneeUserId: manager } : {}),
  ...(status === 'finished' ? { resultOutcome: 'succeeded' } : {}),
  ...extra,
});
/** A fixed set: 2 backlog, 3 pending, 3 started (two older than an hour), finished 2 in the window and 1 before it, cancelled 1 in and 1 out. */
async function seed() {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  await db.agentTask.createMany({ data: [
    task('backlog-1', 'backlog'), task('backlog-2', 'backlog'),
    task('pending-1', 'pending'), task('pending-2', 'pending'), task('pending-3', 'pending'),
    task('started-old-1', 'started', { startedAt: hoursAgo(5) }), task('started-old-2', 'started', { startedAt: hoursAgo(2) }),
    task('started-new', 'started', { startedAt: new Date(Date.now() - 10 * 60_000) }),
    task('finished-in-1', 'finished', { finishedAt: IN_WINDOW }), task('finished-in-2', 'finished', { finishedAt: new Date(WINDOW.since) }),
    task('finished-out', 'finished', { finishedAt: BEFORE_WINDOW }),
    task('cancelled-in', 'cancelled', { cancelledAt: IN_WINDOW }), task('cancelled-out', 'cancelled', { cancelledAt: BEFORE_WINDOW }),
    // Neither is counted or listed: another App's, and the App's own project task.
    task('foreign', 'pending', { appId: otherAppId }), task('No project', 'backlog', { handle: 'AT0', taskNumber: 0n }),
  ] });
}
const titles = (out: { tasks: Array<{ title: string }> }) => out.tasks.map((t) => t.title).sort();

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Snapshot', urn: `snapshot6695-${generateId()}.example` } });
  orgId = org.id;
  manager = (await db.user.create({ data: { handle: `snap-${generateId()}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  otherAppId = (await db.app.create({ data: { name: 'Other', urn: `${org.urn}:other`, organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { name: 'Team Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Builder', slug: 'builder' } });
  triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId, name: 'Snapshot automation', cron: '* * * * *',
    entryNodeUrn: 'hrn:node:snapshot6695.example:flows:report' } })).id;
  await enable();
  await seed();
});

describe('#6695 the schema and the grant gate', () => {
  it('names the three new arguments and the bounded start threshold, closed lists in the schema', () => {
    const schema = tool().inputSchema as any;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(['countsOnly', 'cursor', 'finishedOnly', 'limit', 'since', 'startedOlderThanSeconds', 'status', 'until']);
    expect(schema.required).toEqual(['since']);
    expect(schema.properties.status).toMatchObject({ type: 'string', enum: STATUS_VALUES });
    expect(schema.properties.finishedOnly.type).toBe('boolean');
    expect(schema.properties.countsOnly.type).toBe('boolean');
    expect(schema.properties.startedOlderThanSeconds).toMatchObject({ type: 'integer', minimum: 60, maximum: 604800 });
    for (const word of ['status', 'finishedOnly', 'countsOnly', 'startedOlderThanSeconds']) expect(tool().description).toContain(word);
  });

  it.each([
    ['status', { status: 'pending' }], ['finishedOnly', { finishedOnly: true }], ['countsOnly', { countsOnly: true }],
  ])('a run whose automation holds no grant is refused, with %s as with none', async (_n, args) => {
    await revoke();
    await refused(args, 'APP_NOT_FOUND');
    await refused({}, 'APP_NOT_FOUND');
  });

  it('a grant revoked after a counts-only read refuses the next one with the same run', async () => {
    const run = await mintRun();
    const c = toolCtx(run);
    expect((await tool().execute(c, { ...WINDOW, countsOnly: true }) as any).tasksByStatus).toBeDefined();
    await revoke();
    const e = await tool().execute(c, { ...WINDOW, countsOnly: true }).then(() => null, (error) => error);
    expect(e?.extensions?.code).toBe('APP_NOT_FOUND');
  });

  it('a call that names none of the new arguments is unchanged: same keys in the same order, and the same answer as with each one off', async () => {
    const plain = await snapshot({});
    expect(Object.keys(plain)).toEqual(['app', 'since', 'until', 'acquiredAt', 'roster', 'tasks', 'hasMore', 'cursor', 'complete', 'incompleteReason']);
    expect(Object.keys(plain.tasks[0]).sort()).toEqual(['assigneeUserId', 'assigneeWorkerId', 'blocked', 'cancelledAt', 'createdAt', 'description', 'externalId',
      'finishBy', 'finishedAt', 'handle', 'id', 'ownerUserId', 'ownerWorkerId', 'parentTaskId', 'priority', 'properties',
      'references', 'resultEvidence', 'resultOutcome', 'resultSummary', 'source', 'startBy', 'startedAt', 'status', 'tags', 'title'].sort());
    expect(titles(plain)).toEqual(['backlog-1', 'backlog-2', 'cancelled-in', 'finished-in-1', 'finished-in-2', 'pending-1', 'pending-2', 'pending-3',
      'started-new', 'started-old-1', 'started-old-2']);
  });

  it('naming each new mode as false is the same answer as naming none', async () => {
    const strip = (o: any) => JSON.stringify({ ...o, acquiredAt: null });
    const plain = await snapshot({});
    expect(strip(await snapshot({ finishedOnly: false }))).toBe(strip(plain));
    expect(strip(await snapshot({ countsOnly: false }))).toBe(strip(plain));
    expect(strip(await snapshot({ finishedOnly: false, countsOnly: false }))).toBe(strip(plain));
  });
});

describe('#6695 the status selector and finishedOnly', () => {
  it.each(STATUS_VALUES)('status %s lists that status only, with the window rule for the ended ones', async (status) => {
    const out = await snapshot({ status });
    const expected: Record<string, string[]> = {
      backlog: ['backlog-1', 'backlog-2'], pending: ['pending-1', 'pending-2', 'pending-3'],
      started: ['started-new', 'started-old-1', 'started-old-2'], finished: ['finished-in-1', 'finished-in-2'], cancelled: ['cancelled-in'],
    };
    expect(titles(out)).toEqual(expected[status]);
    expect(out.tasks.every((t: { status: string }) => t.status === status)).toBe(true);
  });

  it('finishedOnly lists the finished and cancelled tasks of the window and no live one', async () => {
    expect(titles(await snapshot({ finishedOnly: true }))).toEqual(['cancelled-in', 'finished-in-1', 'finished-in-2']);
  });

  it('finishedOnly with a status of the ended kind narrows it; with a live status it lists nothing', async () => {
    expect(titles(await snapshot({ finishedOnly: true, status: 'finished' }))).toEqual(['finished-in-1', 'finished-in-2']);
    expect(titles(await snapshot({ finishedOnly: true, status: 'cancelled' }))).toEqual(['cancelled-in']);
    expect((await snapshot({ finishedOnly: true, status: 'pending' })).tasks).toEqual([]);
  });

  it('a filtered list returns the window\'s finished tasks, not the oldest tasks by id', async () => {
    // 40 live tasks are older by id than the finished ones created after them; the default first page is the oldest 25 by id.
    await db.agentTask.createMany({ data: Array.from({ length: 40 }, (_, n) => task(`live-${n}`, 'pending')) });
    await db.agentTask.createMany({ data: Array.from({ length: 5 }, (_, n) => task(`late-finished-${n}`, 'finished', { finishedAt: IN_WINDOW })) });
    const unfiltered = await snapshot({});
    expect(unfiltered.tasks.some((t: { title: string }) => t.title.startsWith('late-finished'))).toBe(false);
    const filtered = await snapshot({ finishedOnly: true });
    expect(filtered.hasMore).toBe(false);
    expect(titles(filtered)).toContain('late-finished-4');
    expect(filtered.tasks).toHaveLength(8);
  });

  it('the filters ride the cursor: a continuation must repeat them, and a cursor of a filtered read is refused without them', async () => {
    await db.agentTask.createMany({ data: Array.from({ length: 30 }, (_, n) => task(`more-${n}`, 'finished', { finishedAt: IN_WINDOW })) });
    const first = await snapshot({ finishedOnly: true, limit: 10 });
    expect(first.hasMore).toBe(true);
    const second = await snapshot({ finishedOnly: true, limit: 10, cursor: first.cursor });
    expect(second.tasks.every((t: { status: string }) => ['finished', 'cancelled'].includes(t.status))).toBe(true);
    expect(new Set([...first.tasks, ...second.tasks].map((t: { id: string }) => t.id)).size).toBe(20);
    await refused({ limit: 10, cursor: first.cursor });
    await refused({ finishedOnly: true, status: 'finished', limit: 10, cursor: first.cursor });
    const byStatus = await snapshot({ status: 'finished', limit: 10 });
    await refused({ status: 'cancelled', limit: 10, cursor: byStatus.cursor });
    await refused({ limit: 10, cursor: byStatus.cursor });
    const plain = await snapshot({ limit: 10 });
    await refused({ status: 'finished', limit: 10, cursor: plain.cursor });
    await refused({ finishedOnly: true, limit: 10, cursor: plain.cursor });
  });

  it.each([
    { status: 'done' }, { status: 'PENDING' }, { status: '' }, { status: null }, { status: ['pending'] }, { status: 7 },
    { finishedOnly: 'true' }, { finishedOnly: 1 }, { finishedOnly: null }, { countsOnly: 'yes' }, { countsOnly: 0 }, { countsOnly: null },
  ])('refuses %j as bad input', async (args) => { await refused(args); });
});

describe('#6695 counts only', () => {
  it('returns the envelope and the four counts, and no list', async () => {
    const out = await snapshot({ countsOnly: true });
    expect(Object.keys(out)).toEqual(['app', 'since', 'until', 'acquiredAt', 'tasksByStatus', 'finishedInWindow', 'cancelledInWindow', 'startedOlderThan',
      'rosterCounts', 'hasMore', 'cursor', 'complete', 'incompleteReason']);
    expect(out).toMatchObject({ hasMore: false, cursor: null, complete: true, incompleteReason: null, since: '2026-10-20T00:00:00.000Z' });
    expect(out.app.id).toBe(appId);
  });

  it('counts the tasks the list would show, per status of the closed list, with every status present', async () => {
    const out = await snapshot({ countsOnly: true });
    expect(Object.keys(out.tasksByStatus)).toEqual(STATUS_VALUES);
    expect(out.tasksByStatus).toEqual({ backlog: 2, pending: 3, started: 3, finished: 2, cancelled: 1 });
    expect(out.finishedInWindow).toBe(2);
    expect(out.cancelledInWindow).toBe(1);
    const listed = await snapshot({ limit: 100 });
    expect(Object.values(out.tasksByStatus).reduce((a: number, b) => a + (b as number), 0)).toBe(listed.tasks.length);
  });

  it('counts the started tasks older than the threshold, one hour by default, within 60 to 604800 seconds', async () => {
    expect((await snapshot({ countsOnly: true })).startedOlderThan).toBe(2);
    expect((await snapshot({ countsOnly: true, startedOlderThanSeconds: 3600 })).startedOlderThan).toBe(2);
    expect((await snapshot({ countsOnly: true, startedOlderThanSeconds: 60 })).startedOlderThan).toBe(3);
    expect((await snapshot({ countsOnly: true, startedOlderThanSeconds: 3 * 3600 })).startedOlderThan).toBe(1);
    expect((await snapshot({ countsOnly: true, startedOlderThanSeconds: 604800 })).startedOlderThan).toBe(0);
  });

  it('the default threshold is one hour: a task started 90 minutes ago counts (#8958)', async () => {
    await db.agentTask.create({ data: task('started-90m', 'started', { startedAt: new Date(Date.now() - 90 * 60_000) }) });
    expect((await snapshot({ countsOnly: true })).startedOlderThan).toBe(3);
    expect((await snapshot({ countsOnly: true, startedOlderThanSeconds: 7200 })).startedOlderThan).toBe(2);
  });

  it('counts bound and live session apart: a worker whose open session is quiet is bound and not live (#8958)', async () => {
    const quiet = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Quiet', slug: 'quiet' } });
    const longAgo = new Date(Date.now() - 30 * 86_400_000);
    await db.session.create({ data: { id: generateId(), appId, userId: manager, agentId, workerId: quiet.id, startedAt: longAgo, updatedAt: longAgo } });
    const out = await snapshot({ countsOnly: true });
    expect(out.rosterCounts.bound).toEqual({ true: 1, false: 1 });
    expect(out.rosterCounts.liveSession).toEqual({ true: 0, false: 2 });
  });

  // Why `startedOlderThan` needs no null arm: the database refuses a started task with no start (#8958).
  it('a started task with no startedAt cannot be stored', async () => {
    await expect(db.agentTask.create({ data: task('no-start', 'started', { startedAt: null }) })).rejects.toThrow(/chk_agent_tasks_shape/);
  });

  // Why the started count needs no AT0 clause: the database keeps the project task in backlog, inserted or updated (#8958).
  it('a started project task AT0 cannot be stored', async () => {
    await db.agentTask.deleteMany({ where: { appId, handle: 'AT0' } });
    await expect(db.agentTask.create({ data: task('project-started', 'started', { handle: 'AT0', taskNumber: 0n }) })).rejects.toThrow(/chk_agent_tasks_zero_backlog/);
  });

  it('counts the roster by state, bound and live session, from the rows the list returns', async () => {
    const out = await snapshot({ countsOnly: true });
    const rows = (await snapshot({ limit: 100 })).roster as Array<{ state: string; bound: boolean; liveSession: boolean }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(out.rosterCounts)).toEqual(['byState', 'bound', 'liveSession']);
    expect(Object.keys(out.rosterCounts.byState)).toEqual([...ROSTER_STATES]);
    for (const state of ROSTER_STATES) expect(out.rosterCounts.byState[state]).toBe(rows.filter((r) => r.state === state).length);
    expect(out.rosterCounts.bound).toEqual({ true: rows.filter((r) => r.bound).length, false: rows.filter((r) => !r.bound).length });
    expect(out.rosterCounts.liveSession).toEqual({ true: rows.filter((r) => r.liveSession).length, false: rows.filter((r) => !r.liveSession).length });
  });

  it('serializes well under one page for a large App', async () => {
    await db.agentTask.createMany({ data: Array.from({ length: 300 }, (_, n) => task(`bulk-${n}`, 'pending', { description: 'd'.repeat(4000) })) });
    const out = await snapshot({ countsOnly: true });
    expect(out.tasksByStatus.pending).toBe(303);
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThan(4 * 1024);
  });

  it.each([
    { startedOlderThanSeconds: 59 }, { startedOlderThanSeconds: 604801 }, { startedOlderThanSeconds: 1.5 }, { startedOlderThanSeconds: '3600' },
    { startedOlderThanSeconds: null }, { startedOlderThanSeconds: Number.NaN },
  ])('refuses %j with countsOnly as bad input', async (args) => { await refused({ countsOnly: true, ...args }); });

  it('refuses the arguments that do not apply to a count, and the threshold without counts', async () => {
    await refused({ countsOnly: true, status: 'pending' });
    await refused({ countsOnly: true, finishedOnly: true });
    await refused({ countsOnly: true, limit: 10 });
    await refused({ countsOnly: true, cursor: (await snapshot({ limit: 1 })).cursor });
    await refused({ startedOlderThanSeconds: 3600 });
    await refused({ countsOnly: false, startedOlderThanSeconds: 3600 });
  });

  it('counts nothing of another App, and the window still bounds the ended ones', async () => {
    await db.agentTask.createMany({ data: [task('other-finished', 'finished', { appId: otherAppId, finishedAt: IN_WINDOW }),
      task('other-started', 'started', { appId: otherAppId, startedAt: BEFORE_WINDOW })] });
    const out = await snapshot({ countsOnly: true });
    expect(out.finishedInWindow).toBe(2);
    expect(out.startedOlderThan).toBe(2);
    expect(await snapshot({ countsOnly: true, since: '2026-10-19T00:00:00Z' })).toMatchObject({ finishedInWindow: 3, cancelledInWindow: 2 });
  });
});
