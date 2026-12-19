/**
 * #7108 — readers that mean "an alarm in effect" take the recorded escalation end (hrn:node:hadronmemory.com:specs:cor:agt:050:20,
 * V77: "an alarm is in effect while it is unacknowledged and its escalation hasn't stopped; the rule that ends an alarm's
 * episode also takes it out of effect, for every kind of alarm").
 *
 * On a production-shaped copy 87% of the 18,640 unacknowledged alarms already had a recorded end. The roster read every one
 * of them, and classified only the TASK alarms as ended: 5,000 dark-worker and 2,130 lead-cadence alarms whose episodes had
 * ended weeks before still held their workers YOUR_MOVE (hrn:node:hadronmemory.com:specs:cor:agt:050:22: your move is a
 * reaction owed to an alarm). And a saturation alarm never had its end recorded, so it stayed in effect after its episode
 * ended (the listing's `alarmsInEffect`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { umbrellaProjectOf } from '../../../../shared/test/umbrellaProject.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { loadTeamRoster } from '../../../proj/lib/agentTasks/roster.js';
import { STALL_EVENT_TYPE, freezeEndedEscalation, recordEndedEscalations } from '../../../proj/lib/agentTasks/stall.js';
import { SATURATION_EVENT_TYPE } from '../../../proj/lib/agentTasks/saturation.js';
import { readTeamEvents } from '../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { loadWorkerCounts } from './teamMetrics.js';

const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let appId: string;
let agentId: string;
let userId: string;
let lead: string;

const worker = async (name: string): Promise<string> =>
  (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: name.toLowerCase(), heldByUserId: userId }, select: { id: true } })).id;

/** An unacknowledged task-less alarm about `subject`, whose first wake went to `owner`. */
async function tasklessAlarm(type: string, subject: string | null, owner: string | null, at: Date): Promise<string> {
  const id = generateId();
  await db.agentTeamEvent.create({
    data: { id, appId, type, severity: 'alarm', subjectWorkerId: subject, chain: owner ? [{ workerId: owner }] : [], createdAt: at, payload: {} },
  });
  if (owner) await db.agentTeamAlarmSchedule.create({ data: { eventId: id, chainIndex: 0, dueAt: at, wokenAt: at } });
  return id;
}

async function darkAlarm(subject: string, endedAt: Date | null): Promise<string> {
  const id = await tasklessAlarm('alarm.dark-worker', subject, lead, ago(300));
  await db.darkWorkerEpisode.create({ data: { appId, workerId: subject, eventId: id, reason: 'overdue', openedAt: ago(300), endedAt } });
  return id;
}

async function cadenceAlarm(subject: string, endedAt: Date | null): Promise<string> {
  const id = await tasklessAlarm('alarm.lead-cadence', subject, lead, ago(300));
  await db.leadCadenceEpisode.create({ data: { appId, workerId: subject, eventId: id, openedAt: ago(300), endedAt } });
  return id;
}

async function saturationAlarm(endedAt: Date | null): Promise<string> {
  const id = await tasklessAlarm(SATURATION_EVENT_TYPE, null, null, ago(300));
  await db.saturationEpisode.create({ data: { appId, family: 'claude', tier: 'mid', role: 'server-engineer', eventId: id, openedAt: ago(300), endedAt } });
  return id;
}

const heldBy = async (workerId: string): Promise<string[]> =>
  (await loadTeamRoster(db, appId, now)).find((e) => e.workerId === workerId)?.alarmEventIds ?? [];

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'InEffect', urn: `in-effect-${suffix}.test` } });
  userId = (await db.user.create({ data: { id: generateId(), handle: `u-${suffix}` } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  lead = await worker('Lead');
});

describe('#7108: the roster holds only alarms in effect as YOUR_MOVE (cor:agt:050:20, :22)', () => {
  it('an ended dark-worker alarm, its end recorded by the pass, is no longer the lead\'s move', async () => {
    const ended = await darkAlarm(await worker('Gone'), ago(200));
    const running = await darkAlarm(await worker('Quiet'), null);
    await recordEndedEscalations(db, now);
    expect(await db.alarmEscalationEnd.count({ where: { eventId: ended } })).toBe(1);
    // #7177: `heldBy` is [] when the lead has no roster entry, so the absence alone proves nothing: the lead's entry holds
    // an alarm still in effect, and only the ended one is out.
    expect(await heldBy(lead)).toEqual([running]);
  });

  it('an ended lead-cadence alarm, its end recorded by the pass, is no longer the lead\'s move', async () => {
    const ended = await cadenceAlarm(await worker('Coordinator'), ago(200));
    const running = await cadenceAlarm(await worker('Slow'), null);
    await recordEndedEscalations(db, now);
    expect(await db.alarmEscalationEnd.count({ where: { eventId: ended } })).toBe(1);
    expect(await heldBy(lead)).toEqual([running]);
  });

  it('alarms still in effect stay the lead\'s move: an open episode, and an ended one whose end no pass has recorded yet', async () => {
    const running = await darkAlarm(await worker('Quiet'), null);
    const cadence = await cadenceAlarm(await worker('Slow'), null);
    await recordEndedEscalations(db, now);
    // V77 built-as: the record lags the end by up to one pass, and the alarm reads as in effect until it exists.
    const unrecorded = await darkAlarm(await worker('Late'), ago(1));
    expect((await heldBy(lead)).sort()).toEqual([running, cadence, unrecorded].sort());
  });

  it('an acknowledged alarm is out of the roster as before, recorded end or not', async () => {
    const acked = await darkAlarm(await worker('Acked'), null);
    await db.agentTeamEvent.update({ where: { id: acked }, data: { acknowledgedAt: ago(5), acknowledgedByUserId: userId } });
    const running = await darkAlarm(await worker('Quiet'), null);
    expect(await heldBy(lead)).toEqual([running]);
  });
});

describe('#7177: the recorded-end clause is one shared fragment, not a copy in each reader', () => {
  it('only stall.ts names alarm_escalation_ends in a raw read', async () => {
    const { readFileSync } = await import('node:fs');
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    expect(read('../../../proj/lib/agentTasks/roster.ts')).not.toContain('alarm_escalation_ends');
    expect(read('./teamMetrics.ts')).not.toContain('alarm_escalation_ends');
    expect(read('../../../proj/api/graphql/schema/resolvers.agentTask.ts')).not.toContain('alarm_escalation_ends');
    expect(read('../../../proj/lib/agentTasks/stall.ts')).toContain('ALARM_HAS_RECORDED_END_SQL');
  });
});

describe('#7108: the team metrics count a worker overdue only on a stall alarm in effect', () => {
  it('a stall alarm with a recorded end does not make its assignee overdue; one without does', async () => {
    const umbrella = await umbrellaProjectOf(db, appId, lead, ago(400));
    const mk = async (name: string) => {
      const assignee = await worker(name);
      const taskId = (await db.agentTask.create({
        data: { id: generateId(), appId, title: 'T', parentTaskId: umbrella, ownerWorkerId: lead, assigneeWorkerId: assignee, assignedAt: ago(200), createdAt: ago(300) } as never,
        select: { id: true },
      })).id;
      const id = generateId();
      await db.agentTeamEvent.create({ data: { id, appId, taskId, type: STALL_EVENT_TYPE['not-started'], severity: 'alarm', chain: [{ workerId: lead }], episodeStart: ago(200), createdAt: ago(185), payload: {} } });
      return { assignee, id };
    };
    const still = await mk('Still');
    const recorded = await mk('Recorded');
    // The record is the answer once written: it is written once and never moves (cor:agt:050:20, built as on #3939).
    await db.alarmEscalationEnd.create({ data: { eventId: recorded.id, endedAt: ago(30) } });
    const counts = await loadWorkerCounts(db, appId, now);
    expect(counts.overdue.ids).toEqual([still.assignee]);
  });
});

describe('#7108: a saturation alarm leaves effect when its episode ends, like every other kind (cor:agt:050:20)', () => {
  const inEffect = async () =>
    (await readTeamEvents({ db } as never, { id: appId }, { appRef: appId, newestFirst: true, alarmsOnly: true, alarmsInEffect: true } as never, 50, db as never)).map((e) => e.id);

  it('the pass records the end at the episode\'s end, and the alarm leaves the in-effect listing', async () => {
    const ended = await saturationAlarm(ago(42));
    const open = await saturationAlarm(null);
    await recordEndedEscalations(db, now);
    expect(await db.alarmEscalationEnd.findUnique({ where: { eventId: ended }, select: { endedAt: true } })).toEqual({ endedAt: ago(42) });
    expect(await db.alarmEscalationEnd.count({ where: { eventId: open } })).toBe(0);
    expect(await inEffect()).toEqual([open]);
  });

  it('acknowledging one whose episode ended first freezes the end at the episode\'s end, as for every other kind', async () => {
    const ended = await saturationAlarm(ago(42));
    const row = await db.agentTeamEvent.findUniqueOrThrow({ where: { id: ended } });
    await freezeEndedEscalation(db, { id: row.id, taskId: null, type: row.type, episodeStart: null, raisedAt: row.createdAt, appId }, now);
    expect(await db.alarmEscalationEnd.findUnique({ where: { eventId: ended }, select: { endedAt: true } })).toEqual({ endedAt: ago(42) });
  });
});
