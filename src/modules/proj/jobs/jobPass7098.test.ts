/**
 * hadron-server#7098 — the stall evaluator and the matcher under `runJobPass`: one `job.pass` line naming every step with
 * its time and database work, so the log alone names the slowest step; and the same alarms, wakes and ends with the
 * lines (and the `db.op` detail) on and off. No SQL text and no argument reaches a line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { runJobPass, setLogDetailForTest } from '../../../shared/lib/telemetry/jobLine.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { TASK_STALL_JOB, taskStallPass, taskStallTick } from './taskStallEvaluator.js';
import { TASK_MATCHER_JOB, taskMatcherTick } from './taskMatcher.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MIN = 60_000;
const NOW = new Date('2026-12-18T12:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN);
const MARKER = 'zz7098marker';

const STALL_STEPS = [
  'record-pass', 'stalls', 'host-delivery', 'dark-workers', 'lead-cadence', 'stale-sweeps', 'saturation', 'team-dark',
  'relaunch-stuck', 'wake-due-owners', 'escalation-ends', 'clear-stall-marks', 'undeliverable-wakes', 'session-ends',
  'host-operations', 'context-resets',
];
const MATCHER_STEPS = [
  'lost-hosts', 'lapsed-availability', 'expired-stop-signals', 'interrupted-matches', 'context-cap', 'purge-match-outcomes',
  'match', 'desired-starts',
];

const undo: Array<() => void> = [];
afterEach(() => { while (undo.length) undo.pop()!(); });
const capture = () => {
  const lines: Array<Record<string, unknown>> = [];
  undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
  return lines;
};

/** A team with a lead and an engineer; the engineer holds a task assigned an hour ago and never started, the lead a queued one. */
async function fixture() {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'jp-org', urn: `jp-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubUsername: `jp-${suffix}`, roles: ['READER'] } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const mk = (name: string, reportsTo: string | null) => db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: user.id, reportsToWorkerId: reportsTo },
    select: { id: true },
  });
  const lead = await mk('Ada', null);
  const eng = await mk('Liam', lead.id);
  await db.agentTask.create({ data: { appId: app.id, title: `stalled ${MARKER}`, ownerUserId: user.id, assigneeWorkerId: eng.id, assignedAt: at(60) } });
  await db.agentTask.create({ data: { appId: app.id, title: `queued ${MARKER}`, ownerUserId: user.id } });
  return { app };
}

/** What a pass changed, without ids or times: the events by type and the tasks by status. */
async function outcome() {
  const events = await db.agentTeamEvent.groupBy({ by: ['type', 'severity'], _count: true, orderBy: { type: 'asc' } });
  const tasks = await db.agentTask.findMany({ select: { title: true, status: true, assigneeWorkerId: true }, orderBy: { title: 'asc' } });
  return { events, tasks: tasks.map((t) => ({ title: t.title, status: t.status, assigned: t.assigneeWorkerId !== null })) };
}

describe('#7098 the stall evaluator and the matcher under runJobPass', () => {
  beforeEach(() => { undo.push(setLogDetailForTest('off')); });

  it('raise the same alarms, wakes and ends, and match the same tasks, with the lines and the detail on and off', async () => {
    await fixture();
    const plainStall = await taskStallTick(db, NOW);
    const plainMatch = await taskMatcherTick(db, NOW);
    const plain = await outcome();
    expect(plainStall.raised).toBeGreaterThan(0);

    await fixture();
    undo.push(setLogDetailForTest('statements'));
    const lines = capture();
    const linedStall = await runJobPass(TASK_STALL_JOB, () => taskStallTick(db, NOW));
    const linedMatch = await runJobPass(TASK_MATCHER_JOB, () => taskMatcherTick(db, NOW));
    expect(linedStall).toEqual(plainStall);
    expect(linedMatch).toEqual(plainMatch);
    expect(await outcome()).toEqual(plain);
    expect(lines.filter((l) => l.event === 'job.pass')).toHaveLength(2);
    expect(lines.filter((l) => l.event === 'db.op').length).toBeGreaterThan(0);
  });

  it('write one line per pass naming every step, with its database work, so the slowest step can be named', async () => {
    await fixture();
    const lines = capture();
    await runJobPass(TASK_STALL_JOB, () => taskStallPass(db, NOW));
    await runJobPass(TASK_MATCHER_JOB, () => taskMatcherTick(db, NOW));
    const [stall, matcher] = lines.filter((l) => l.event === 'job.pass') as Array<Record<string, unknown> & { steps: Array<Record<string, number | string>> }>;
    expect(stall).toMatchObject({ job: 'task-stall', outcome: 'ok' });
    expect(stall.steps.map((s) => s.step)).toEqual(STALL_STEPS);
    expect(matcher).toMatchObject({ job: 'task-matcher', outcome: 'ok' });
    expect(matcher.steps.map((s) => s.step)).toEqual(MATCHER_STEPS);
    for (const pass of [stall, matcher]) {
      expect(pass.db_ops as number).toBeGreaterThan(0);
      const stepOps = pass.steps.reduce((n, s) => n + (s.db_ops as number), 0);
      expect(stepOps).toBe(pass.db_ops);
      for (const s of pass.steps) expect(s.outcome, String(s.step)).toBe('ok');
      const slowest = [...pass.steps].sort((a, b) => (b.duration_ms as number) - (a.duration_ms as number))[0];
      expect(slowest.duration_ms as number).toBeGreaterThan(0);
    }
    expect(stall.steps.find((s) => s.step === 'stalls')!.db_ops as number).toBeGreaterThan(0);
  });

  it('the db.op lines carry no SQL text and no argument, only model, operation, time, rows and where they ran', async () => {
    await fixture();
    expect(await db.agentTask.count({ where: { title: { contains: MARKER } } })).toBe(2); // the marker is in the data
    undo.push(setLogDetailForTest('statements'));
    const lines = capture();
    await runJobPass(TASK_STALL_JOB, async () => {
      await taskStallTick(db, NOW);
      await db.agentTask.findMany({ where: { title: { contains: MARKER } } });
      await db.$queryRaw`SELECT ${MARKER}::text AS m`;
    });
    const ops = lines.filter((l) => l.event === 'db.op');
    expect(ops.length).toBeGreaterThan(10);
    const text = JSON.stringify(lines);
    expect(text).not.toContain(MARKER);
    expect(text).not.toMatch(/SELECT|INSERT|UPDATE agent|FROM /);
    for (const op of ops) {
      expect(Object.keys(op).filter((k) => !['time', 'level', 'service', 'release'].includes(k)).sort())
        .toEqual(['event', 'job', 'model', 'ms', 'operation', 'outcome', 'rows', 'step']);
      expect(op.job).toBe('task-stall');
    }
    expect(ops.some((o) => o.step === 'stalls')).toBe(true);
    expect(ops.some((o) => o.step === null && o.operation === '$queryRaw' && o.model === null)).toBe(true);
  });

  it('write no db.op line with the detail off', async () => {
    await fixture();
    const lines = capture();
    await runJobPass(TASK_STALL_JOB, () => taskStallTick(db, NOW));
    expect(lines.filter((l) => l.event === 'db.op')).toHaveLength(0);
    expect(lines.filter((l) => l.event === 'job.pass')).toHaveLength(1);
  });
});
