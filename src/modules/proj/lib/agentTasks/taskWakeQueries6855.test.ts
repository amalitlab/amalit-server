/**
 * #6855 — the child-end query of `pendingTaskWakes` and the candidates read of `recordUndeliverableTaskWakes` were
 * rewritten for speed only. These cases pin the rows each one returns, one per exclusion: all of them also pass on the
 * statements they replaced. The timings are measured on a production-sized seed, not here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { PASSIVE_EVENT_TYPES } from '../../../platform/lib/agentTasks/events.js';
import { pendingTaskWakes, recordUndeliverableTaskWakes } from './taskWakes.js';

const MIN = 60_000;
const DAY = 86_400_000;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * MIN);

type Ref = { id: string };
type Team = { orgId: string; appId: string; userId: string; agentId: string; owner: Ref; lead: Ref; other: Ref };
let A: Team;
let B: Team;

async function worker(team: Pick<Team, 'appId' | 'userId' | 'agentId'>, name: string): Promise<Ref> {
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: team.appId, agentId: team.agentId, name, slug: name.toLowerCase(), heldByUserId: team.userId, heldAt: now },
    select: { id: true },
  });
}
async function makeTeam(label: string): Promise<Team> {
  const suffix = `${label}-${generateId().slice(-8)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: suffix, urn: `${suffix}.test` } });
  const user = await db.user.create({ data: { id: generateId(), handle: `u-${suffix}` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  const base = { orgId: org.id, appId: app.id, userId: user.id, agentId: agent.id };
  return { ...base, owner: await worker(base, 'Owner'), lead: await worker(base, 'Lead'), other: await worker(base, 'Other') };
}

const STATUS = {
  pending: {},
  started: { startedAt: ago(60) },
  finished: { startedAt: ago(60), finishedAt: ago(10), resultOutcome: 'done' },
  cancelled: { cancelledAt: ago(10) },
};
const task = (team: Team, status: keyof typeof STATUS, data: Record<string, unknown>) =>
  db.agentTask.create({ data: { id: generateId(), appId: team.appId, title: 'T', status, assignedAt: ago(120), createdAt: ago(130), ...STATUS[status], ...data } as never, select: { id: true } });
const event = (team: Team, type: string, taskId: string | null, data: Record<string, unknown> = {}) =>
  db.agentTeamEvent.create({ data: { id: generateId(), appId: team.appId, type, taskId, createdAt: ago(10), ...data } as never, select: { id: true } });
/** An open parent assigned to the lead, with one child the owner owns and the third worker did. */
async function family(team: Team, over: { parent?: Record<string, unknown>; parentStatus?: keyof typeof STATUS; child?: Record<string, unknown>; childStatus?: keyof typeof STATUS } = {}) {
  const parent = await task(team, over.parentStatus ?? 'started', { ownerWorkerId: team.other.id, assigneeWorkerId: team.lead.id, ...over.parent });
  const child = await task(team, over.childStatus ?? 'finished', { parentTaskId: parent.id, ownerWorkerId: team.owner.id, assigneeWorkerId: team.other.id, ...over.child });
  return { parent, child };
}
/** The child-end wakes of every worker of both teams: `worker name in its team`, event and task, in a stable order. */
async function childEnds() {
  const names = new Map([A, B].flatMap((t, i) => (['owner', 'lead', 'other'] as const).map((n) => [t[n].id, `${'AB'[i]}.${n}`] as const)));
  const due = await pendingTaskWakes(db, [...names.keys()], now);
  return [...due.values()].flat().filter((w) => w.event.startsWith('CHILD_')).map((w) => `${names.get(w.workerId)} ${w.event} ${w.eventId}`).sort();
}

beforeEach(async () => {
  await cleanDb(db);
  A = await makeTeam('a');
  B = await makeTeam('b');
});

describe('#6855 the child-end query returns the same rows', () => {
  it.each([['started', 'finished', 'CHILD_FINISHED'], ['pending', 'cancelled', 'CHILD_CANCELLED']] as const)(
    'a %s parent, a %s child: its owner and the parent\'s assignee, with every column', async (parentStatus, childStatus, code) => {
      const { child } = await family(A, { parentStatus, childStatus, child: { title: 'The child' } });
      const { handle } = await db.agentTask.findUniqueOrThrow({ where: { id: child.id }, select: { handle: true } });
      const e = await event(A, `task.${childStatus}`, child.id, { actorWorkerId: A.other.id });
      expect(await childEnds()).toEqual([`A.lead ${code} ${e.id}`, `A.owner ${code} ${e.id}`]);
      expect((await pendingTaskWakes(db, [A.owner.id], now)).get(A.owner.id)).toEqual([
        { workerId: A.owner.id, taskId: child.id, eventId: e.id, type: `task.${childStatus}`, title: 'The child', handle, at: ago(10), chainIndex: 0, event: code },
      ]);
    });

  it('only the workers asked for', async () => {
    const { child } = await family(A);
    await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect([...(await pendingTaskWakes(db, [A.lead.id], now)).keys()]).toEqual([A.lead.id]);
    expect([...(await pendingTaskWakes(db, [A.owner.id], now)).keys()]).toEqual([A.owner.id]);
  });

  it('one wake, not two, when the child\'s owner is also the parent\'s assignee', async () => {
    const { child } = await family(A, { child: { ownerWorkerId: A.lead.id } });
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect(await childEnds()).toEqual([`A.lead CHILD_FINISHED ${e.id}`]);
  });

  it('a parent reassigned after the child was made: its new assignee and the owner, not the old assignee', async () => {
    const { parent, child } = await family(A);
    await db.agentTask.update({ where: { id: parent.id }, data: { assigneeWorkerId: A.other.id, assignedAt: ago(20) } });
    const e = await event(A, 'task.finished', child.id, { actorUserId: A.userId });
    expect(await childEnds()).toEqual([`A.other CHILD_FINISHED ${e.id}`, `A.owner CHILD_FINISHED ${e.id}`]);
  });

  it('a parent with no assignee, and a child no worker owns', async () => {
    const a = await family(A, { parentStatus: 'pending', parent: { assigneeWorkerId: null, assignedAt: null } });
    const b = await family(A, { child: { ownerWorkerId: null, ownerUserId: A.userId } });
    const ea = await event(A, 'task.finished', a.child.id, { actorWorkerId: A.other.id });
    const eb = await event(A, 'task.finished', b.child.id, { actorWorkerId: A.other.id });
    expect(await childEnds()).toEqual([`A.lead CHILD_FINISHED ${eb.id}`, `A.owner CHILD_FINISHED ${ea.id}`]);
  });

  it.each(['owner', 'lead'] as const)('ended by the subject (%s): only the other one', async (who) => {
    const { child } = await family(A);
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A[who].id });
    expect(await childEnds()).toEqual([`A.${who === 'owner' ? 'lead' : 'owner'} CHILD_FINISHED ${e.id}`]);
  });

  it('acted on the parent since: not that worker; acting before, acting on the child, or a passive or app event do not count', async () => {
    const { parent, child } = await family(A);
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    const both = [`A.lead CHILD_FINISHED ${e.id}`, `A.owner CHILD_FINISHED ${e.id}`];
    await event(A, 'task.progress', parent.id, { actorWorkerId: A.lead.id, createdAt: ago(11) });
    await event(A, 'task.progress', child.id, { actorWorkerId: A.lead.id, createdAt: ago(5) });
    for (const type of [...PASSIVE_EVENT_TYPES, 'app.anything']) await event(A, type, parent.id, { actorWorkerId: A.lead.id, createdAt: ago(5) });
    expect(await childEnds()).toEqual(both);
    await event(A, 'task.progress', parent.id, { actorWorkerId: A.lead.id, createdAt: ago(10) }); // the same instant counts
    expect(await childEnds()).toEqual([`A.owner CHILD_FINISHED ${e.id}`]);
  });

  it('already delivered at position 0: not that worker; an undeliverable mark or another position does not count', async () => {
    const { child } = await family(A);
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    await db.workerDeliveryTaskEvent.createMany({ data: [
      { workerId: A.owner.id, eventId: e.id, chainIndex: 0, deliveredAt: ago(5) },
      { workerId: A.lead.id, eventId: e.id, chainIndex: 1, deliveredAt: ago(5) },
      { workerId: A.lead.id, eventId: e.id, chainIndex: 0, undeliverableAt: ago(5), undeliverableReason: 'dormant' },
    ] });
    expect(await childEnds()).toEqual([`A.lead CHILD_FINISHED ${e.id}`]);
  });

  it.each(['finished', 'cancelled'] as const)('a %s parent wakes nobody', async (parentStatus) => {
    const { child } = await family(A, { parentStatus });
    await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect(await childEnds()).toEqual([]);
  });

  it.each([
    ['uninstalled', () => db.app.update({ where: { id: A.appId }, data: { uninstalledAt: now } })],
    ['deleted', () => db.app.update({ where: { id: A.appId }, data: { deletedAt: now } })],
    ['in a deleted organization', () => db.organization.update({ where: { id: A.orgId }, data: { deletedAt: now } })],
  ] as const)('an App that is %s wakes nobody; a live one still does', async (_label, kill) => {
    const a = await family(A);
    const b = await family(B);
    await event(A, 'task.finished', a.child.id, { actorWorkerId: A.other.id });
    const e = await event(B, 'task.finished', b.child.id, { actorWorkerId: B.other.id });
    await kill();
    expect(await childEnds()).toEqual([`B.lead CHILD_FINISHED ${e.id}`, `B.owner CHILD_FINISHED ${e.id}`]);
  });

  it('#4202: another App\'s event naming the child wakes nobody, and one naming the parent suppresses no wake', async () => {
    const { parent, child } = await family(A);
    await event(B, 'task.finished', child.id, { actorWorkerId: B.other.id });
    expect(await childEnds()).toEqual([]);
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    await event(B, 'task.progress', parent.id, { actorWorkerId: A.lead.id, createdAt: ago(5) });
    expect(await childEnds()).toEqual([`A.lead CHILD_FINISHED ${e.id}`, `A.owner CHILD_FINISHED ${e.id}`]);
  });

  it('an owner that is another App\'s worker is not woken; the parent\'s assignee still is', async () => {
    const { child } = await family(A, { child: { ownerWorkerId: B.owner.id } });
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect(await childEnds()).toEqual([`A.lead CHILD_FINISHED ${e.id}`]);
  });

  it('a parent in another App: an act counts as "since" in the parent\'s App, not in the child\'s', async () => {
    const parent = await task(B, 'started', { ownerWorkerId: B.other.id, assigneeWorkerId: B.lead.id });
    const child = await task(A, 'finished', { parentTaskId: parent.id, ownerWorkerId: A.owner.id, assigneeWorkerId: A.other.id });
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    await event(A, 'task.progress', parent.id, { actorWorkerId: A.owner.id, createdAt: ago(5) });
    expect(await childEnds()).toEqual([`A.owner CHILD_FINISHED ${e.id}`]);
    await event(B, 'task.progress', parent.id, { actorWorkerId: A.owner.id, createdAt: ago(5) });
    expect(await childEnds()).toEqual([]);
  });
});

describe('#6855 the candidates read finds a dormant worker through each of its four sources', () => {
  /** Everyone was last active 100 days ago, so every candidate with a pending wake is recorded. */
  beforeEach(async () => {
    for (const t of [A, B]) {
      for (const w of [t.owner, t.lead, t.other]) {
        await db.session.create({ data: { id: generateId(), appId: t.appId, userId: t.userId, workerId: w.id, agentId: t.agentId, type: 'DEVELOPER', startedAt: new Date(now.getTime() - 100 * DAY), updatedAt: new Date(now.getTime() - 100 * DAY), endedAt: new Date(now.getTime() - 100 * DAY) } });
      }
    }
  });
  /** The rows of the candidates read itself, the first query sent: later steps would hide a duplicate or a dead worker. */
  const candidateIds = async () => {
    const results: { id: string }[][] = [];
    const recorder = new Proxy(db, { get: (target, key) => key !== '$queryRaw' ? Reflect.get(target, key)
      : async (q: never) => { const rows = await target.$queryRaw<{ id: string }[]>(q); results.push(rows); return rows; } });
    await recordUndeliverableTaskWakes(recorder as typeof db, now);
    return results[0]!.map((r) => r.id).sort();
  };
  const recorded = async () => {
    await recordUndeliverableTaskWakes(db, now);
    return (await db.workerDeliveryTaskEvent.findMany({ where: { undeliverableAt: { not: null } } })).map((r) => `${r.workerId} ${r.eventId}`).sort();
  };

  it('the assignee of an open task', async () => {
    const t = await task(A, 'pending', { ownerWorkerId: A.owner.id, assigneeWorkerId: A.lead.id });
    const e = await event(A, 'task.assigned', t.id, { subjectWorkerId: A.lead.id, actorWorkerId: A.owner.id });
    expect(await recorded()).toEqual([`${A.lead.id} ${e.id}`]);
  });

  it('the owner of an ended child under an open parent, once though two sources name it', async () => {
    const { child } = await family(A, { parent: { assigneeWorkerId: A.owner.id } });
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect(await candidateIds()).toEqual([A.owner.id]);
    expect(await recorded()).toEqual([`${A.owner.id} ${e.id}`]);
  });

  it('the owner of an ended child, when nothing else names it', async () => {
    const { child } = await family(A, { parentStatus: 'pending', parent: { assigneeWorkerId: null, assignedAt: null } });
    const e = await event(A, 'task.finished', child.id, { actorWorkerId: A.other.id });
    expect(await recorded()).toEqual([`${A.owner.id} ${e.id}`]);
  });

  it('a recipient of an undelivered rejection', async () => {
    const t = await task(A, 'cancelled', { ownerWorkerId: A.owner.id });
    const e = await event(A, 'task.rejected', t.id, { actorWorkerId: A.other.id, payload: { code: 'duplicate' } });
    await db.workerDeliveryTaskEvent.create({ data: { workerId: A.lead.id, eventId: e.id, chainIndex: 0 } });
    expect(await recorded()).toEqual([`${A.lead.id} ${e.id}`]);
  });

  it('a worker an unacknowledged alarm\'s chain names; an acknowledged one names nobody', async () => {
    const chain = [{ workerId: A.lead.id }, { userId: A.userId }];
    const alarm = (data: Record<string, unknown> = {}) => event(A, 'alarm.post-limit', null, { severity: 'alarm', subjectWorkerId: A.other.id, chain, ...data });
    const e = await alarm();
    const done = await alarm({ chain: [{ workerId: A.owner.id }] });
    for (const x of [e, done]) await db.agentTeamAlarmSchedule.create({ data: { eventId: x.id, chainIndex: 0, dueAt: ago(10), wokenAt: ago(10) } });
    await db.agentTeamEvent.update({ where: { id: done.id }, data: { acknowledgedAt: now, acknowledgedByUserId: A.userId } });
    expect(await recorded()).toEqual([`${A.lead.id} ${e.id}`]);
  });

  it('never a retired worker, nor one of a dead App', async () => {
    for (const t of [A, B]) {
      const open = await task(t, 'pending', { ownerWorkerId: t.owner.id, assigneeWorkerId: t.lead.id });
      await event(t, 'task.assigned', open.id, { subjectWorkerId: t.lead.id, actorWorkerId: t.owner.id });
    }
    await db.worker.update({ where: { id: A.lead.id }, data: { retiredAt: now, heldByUserId: null, heldAt: null } });
    await db.app.update({ where: { id: B.appId }, data: { uninstalledAt: now } });
    expect(await candidateIds()).toEqual([]);
    expect(await recorded()).toEqual([]);
  });
});
