/**
 * #5902 (hrn:node:hadronmemory.com:specs:cor:agt:050:09, D-2026-12-06 R4-R6; QBS, QBT, QBU each A): an Agent's
 * "edit any task" setting (`Agent.mayEditAnyTask`, default off). When on, a worker bound to that Agent may make the
 * one-call edit (`updateAgentTask`) on a task of the App it works in, where its Agent is installed, that it may not
 * otherwise edit. Editing only (R4): assign, reassign, cancel, park, ready, priority and blockers stay refused, and
 * (gate condition, Xabat 2026-12-06) so do end conditions, start by and finish by (and finishWithChild, which also
 * decides when the task finishes). Only the worker's own Agent counts (R6). Set by whoever manages the Agent; a
 * worker-bound session never sets it (Proposed in 050:09).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const REFUSED_SETTER = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';
let org: any, app: any, otherApp: any, admin: any, owner: any, holder: any, agent: any, worker: any, ownerWorker: any, task: any;

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const asWorker = <T>(w: any, fn: () => Promise<T>, agentId: string | null = w.agentId) =>
  runAsActor({ workerId: w.id, agentId }, fn);
const edit = (input: Record<string, unknown>, w: any = worker, taskId: string = task.id) =>
  asWorker(w, () => M.updateAgentTask({}, { taskRef: taskId, input }, ctx(holder.id)));
const errorOf = async (p: Promise<unknown>): Promise<{ message: string; extensions: unknown } | 'NO_ERROR'> =>
  p.then(() => 'NO_ERROR' as const, (e: any) => ({ message: e?.message, extensions: e?.extensions }));
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: any) => e?.extensions?.code ?? String(e));
const row = (id: string = task.id) => db.agentTask.findUniqueOrThrow({ where: { id } }) as Promise<any>;
const edits = (id: string = task.id) => db.agentTeamEvent.findMany({ where: { taskId: id, type: 'task.edited' }, orderBy: { createdAt: 'asc' } });
const setFlag = (agentId: string, on: boolean) => db.agent.update({ where: { id: agentId }, data: { mayEditAnyTask: on } as any });

async function makeAgent(name: string, extra: Record<string, unknown> = {}) {
  const system = await db.memory.create({ data: { organizationId: org.id, name: `${name} system`, urn: `${org.urn}:${name}-system`, class: 'system' } });
  return db.agent.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}`, systemMemoryId: system.id, ...extra } });
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { name: 'EA', urn: `ea5902-${generateId()}.test` } });
  [admin, owner, holder] = await Promise.all(['admin', 'owner', 'holder'].map(h => db.user.create({ data: { handle: `ea5902-${h}` } })));
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'EA', urn: `${org.urn}:ea` } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'EB', urn: `${org.urn}:eb` } });
  for (const a of [app, otherApp]) {
    await db.appMember.create({ data: { appId: a.id, userId: owner.id, role: 'member' } });
    await db.appMember.create({ data: { appId: a.id, userId: holder.id, role: 'member' } });
  }
  agent = await makeAgent('pm');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Petra', slug: 'petra', heldByUserId: holder.id } });
  ownerWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Rook', slug: 'rook', heldByUserId: holder.id } });
  task = await db.agentTask.create({ data: { appId: app.id, title: 'Rook\'s task', source: 'fixed', ownerWorkerId: ownerWorker.id } });
});

describe('the setting is off by default (#5902)', () => {
  it('a new Agent reads false, and an edit by a non-owner worker is refused as on main', async () => {
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(false);
    const created = await M.createAgent({}, { orgRef: org.id, name: 'Fresh' }, ctx(admin.id));
    expect(created.mayEditAnyTask).toBe(false);
    const e = await errorOf(edit({ title: 'Fixed' }));
    expect(e).toEqual({
      message: "Only the task's owner, a worker the owner reports to, or whoever manages the App, edits it; its assignee may write only its properties and references.",
      extensions: expect.objectContaining({ code: 'TASK_NOT_OWNER' }),
    });
    expect((await row()).title).toBe('Rook\'s task');
  });
});

describe('with the setting on (#5902, S9)', () => {
  beforeEach(async () => { await setFlag(agent.id, true); });

  it('the worker edits the descriptive fields of a task it does not own; owner, assignee and status stay', async () => {
    const before = await row();
    await edit({ title: 'Fixed', description: 'Corrected', tags: ['x'], references: [{ kind: 'ISSUE', target: 'https://github.com/amalitlab/hadron-server/issues/5902' }] });
    const after = await row();
    expect(after.title).toBe('Fixed');
    expect(after.description).toBe('Corrected');
    expect(after.tags).toEqual(['x']);
    expect(after.references).toHaveLength(1);
    expect(after.ownerWorkerId).toBe(before.ownerWorkerId);
    expect(after.assigneeWorkerId).toBe(before.assigneeWorkerId);
    expect(after.status).toBe(before.status);
    expect(after.source).toBe('fixed');
  });

  it('the event names the acting worker and marks the Agent setting as the authority', async () => {
    await edit({ title: 'Fixed' });
    const [ev] = await edits();
    expect(ev!.actorWorkerId).toBe(worker.id);
    expect(ev!.actorAgentId).toBe(agent.id);
    expect(ev!.actorUserId).toBe(holder.id);
    expect(ev!.payload).toEqual({ fields: ['title'], authority: 'agent-property' });
  });

  it('an edit another rule admits carries no marker: the owner worker, and a person who manages the App', async () => {
    await edit({ title: 'By owner' }, ownerWorker);
    await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'owner' } });
    await M.updateAgentTask({}, { taskRef: task.id, input: { title: 'By manager' } }, ctx(admin.id));
    const evs = await edits();
    expect(evs).toHaveLength(2);
    for (const ev of evs) expect(ev.payload).toEqual({ fields: ['title'] });
  });

  it('a finished or cancelled task still refuses; source stays fixed', async () => {
    // #6530 BLIND F1: source is not on the allowlist, so the arm refuses it before the door's own source check.
    expect(await codeOf(edit({ source: 'other' }))).toBe('TASK_NOT_OWNER');
    expect((await row()).source).toBe('fixed');
    await db.agentTask.update({ where: { id: task.id }, data: { status: 'cancelled', cancelledAt: new Date() } });
    expect(await codeOf(edit({ title: 'Late' }))).toBe('TASK_ENDED');
    const done = await db.agentTask.create({ data: { appId: app.id, title: 'Done', ownerWorkerId: ownerWorker.id, assigneeWorkerId: ownerWorker.id, assignedAt: new Date(), status: 'finished', startedAt: new Date(), finishedAt: new Date(), resultOutcome: 'done' } });
    expect(await codeOf(edit({ title: 'Late' }, worker, done.id))).toBe('TASK_ENDED');
  });

  it('a started task is not moved by the edit', async () => {
    const started = await db.agentTask.create({ data: { appId: app.id, title: 'S', ownerWorkerId: ownerWorker.id, assigneeWorkerId: ownerWorker.id, assignedAt: new Date(), status: 'started', startedAt: new Date() } });
    await edit({ title: 'Retitled' }, worker, started.id);
    const after = await row(started.id);
    expect(after.title).toBe('Retitled');
    expect(after.status).toBe('started');
    expect(after.assigneeWorkerId).toBe(ownerWorker.id);
  });

  it('a person who is not the owner gains nothing from it', async () => {
    expect(await codeOf(M.updateAgentTask({}, { taskRef: task.id, input: { title: 'x' } }, ctx(holder.id)))).toBe('TASK_NOT_OWNER');
  });
});

describe('editing only (#5902, R4, S10)', () => {
  beforeEach(async () => { await setFlag(agent.id, true); });

  it('assign, reassign, cancel, park, make ready, priority and blockers stay refused', async () => {
    const assigned = await db.agentTask.create({ data: { appId: app.id, title: 'A', ownerWorkerId: ownerWorker.id, assigneeWorkerId: ownerWorker.id, assignedAt: new Date() } });
    const backlog = await db.agentTask.create({ data: { appId: app.id, title: 'B', ownerWorkerId: ownerWorker.id, status: 'backlog' } as any });
    const blocker = await db.agentTask.create({ data: { appId: app.id, title: 'Blocker', ownerWorkerId: worker.id } });
    const w = (fn: () => Promise<unknown>) => codeOf(asWorker(worker, fn));
    const c = ctx(holder.id);
    expect(await w(() => M.assignAgentTask({}, { taskRef: task.id, assignee: { worker: worker.id } }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.reassignAgentTask({}, { taskRef: assigned.id, assignee: { worker: worker.id } }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.cancelAgentTask({}, { taskRef: task.id }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.parkAgentTask({}, { taskRef: task.id }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.makeAgentTaskReady({}, { taskRef: backlog.id }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.setAgentTaskPriority({}, { taskRef: task.id, priority: 1 }, c))).toBe('TASK_NOT_OWNER');
    expect(await w(() => M.addAgentTaskBlocker({}, { taskRef: task.id, blockerTaskRef: blocker.id }, c))).toBe('TASK_NOT_OWNER');
    const after = await row();
    expect(after.status).toBe('pending');
    expect(after.assigneeWorkerId).toBeNull();
  });

  it.each([
    ['endConditions', { endConditions: [] }],
    ['startBy', { startBy: new Date(Date.now() + 3600_000).toISOString() }],
    ['finishBy', { finishBy: new Date(Date.now() + 7200_000).toISOString() }],
    ['finishWithChild', { finishWithChild: true }],
    ['properties (not the assignee)', { properties: { a: 1 } }],
    // #6530 BLIND F1: who may be matched, and the assignee's session lifecycle, are direction, not description.
    ['requirements', { requirements: { role: 'nobody-has-this' } }],
    ['closeSessionWhenDone', { closeSessionWhenDone: true }],
  ])('%s is refused as a fixed field is, alone or beside a title', async (_name, input) => {
    expect(await errorOf(edit(input))).toEqual(await (async () => { await setFlag(agent.id, false); const e = await errorOf(edit(input)); await setFlag(agent.id, true); return e; })());
    expect(await codeOf(edit(input))).toBe('TASK_NOT_OWNER');
    expect(await codeOf(edit({ title: 'With it', ...input }))).toBe('TASK_NOT_OWNER');
    expect((await row()).title).toBe('Rook\'s task');
    expect(await edits()).toHaveLength(0);
  });
});

describe('only the App the worker works in, with its Agent installed (#5902, R5, S11)', () => {
  beforeEach(async () => { await setFlag(agent.id, true); });

  it('a task of another App is refused exactly as with the setting off', async () => {
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: agent.id } });
    const foreign = await db.agentTask.create({ data: { appId: otherApp.id, title: 'Foreign', ownerUserId: owner.id } });
    const on = await errorOf(edit({ title: 'x' }, worker, foreign.id));
    await setFlag(agent.id, false);
    const off = await errorOf(edit({ title: 'x' }, worker, foreign.id));
    expect(on).toEqual(off);
    expect(on).not.toBe('NO_ERROR');
    expect((await row(foreign.id)).title).toBe('Foreign');
  });

  it('the Agent no longer installed in the worker\'s App authorizes nothing, even when installed elsewhere', async () => {
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: agent.id } });
    await db.appAgent.delete({ where: { appId_agentId: { appId: app.id, agentId: agent.id } } });
    expect(await codeOf(edit({ title: 'x' }))).toBe('TASK_NOT_OWNER');
    expect((await row()).title).toBe('Rook\'s task');
  });

  it('a deleted Agent authorizes nothing', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
    expect(await codeOf(edit({ title: 'x' }))).toBe('TASK_NOT_OWNER');
  });
});

describe('only the worker\'s own Agent (#5902, R6, S12)', () => {
  let derived: any, derivedWorker: any;
  beforeEach(async () => {
    derived = await makeAgent('pm-derived', { extendsAgentId: agent.id });
    await db.appAgent.create({ data: { appId: app.id, agentId: derived.id } });
    derivedWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: derived.id, name: 'Dara', slug: 'dara', heldByUserId: holder.id } });
  });

  it('on for the base Agent, off for the derived one: the derived Agent\'s worker is refused', async () => {
    await setFlag(agent.id, true);
    expect(await codeOf(edit({ title: 'x' }, derivedWorker))).toBe('TASK_NOT_OWNER');
  });

  it('on for the derived Agent, off for the base: the base Agent\'s worker is refused and the derived one\'s admitted', async () => {
    await setFlag(derived.id, true);
    expect(await codeOf(edit({ title: 'x' }))).toBe('TASK_NOT_OWNER');
    await edit({ title: 'By derived' }, derivedWorker);
    expect((await row()).title).toBe('By derived');
  });

  it('the flag is read on the worker\'s recorded Agent, not on an Agent the request names', async () => {
    await setFlag(agent.id, true);
    expect(await codeOf(asWorker(derivedWorker, () => M.updateAgentTask({}, { taskRef: task.id, input: { title: 'x' } }, ctx(holder.id)), agent.id))).toBe('TASK_NOT_OWNER');
  });
});

describe('who sets it (#5902, Ask 3)', () => {
  it('whoever manages the Agent sets it on update and on create, and it reads back', async () => {
    const updated = await M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, ctx(admin.id));
    expect(updated.mayEditAnyTask).toBe(true);
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(true);
    const off = await M.updateAgent({}, { ref: agent.id, mayEditAnyTask: false }, ctx(admin.id));
    expect(off.mayEditAnyTask).toBe(false);
    const created = await M.createAgent({}, { orgRef: org.id, name: 'With it', mayEditAnyTask: true }, ctx(admin.id));
    expect(created.mayEditAnyTask).toBe(true);
  });

  it('null and omitted leave it unchanged', async () => {
    await setFlag(agent.id, true);
    await M.updateAgent({}, { ref: agent.id, description: 'd' }, ctx(admin.id));
    await M.updateAgent({}, { ref: agent.id, mayEditAnyTask: null }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(true);
  });

  it('someone who does not manage the Agent is refused', async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'CONTRIBUTOR' } });
    expect(await codeOf(M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, ctx(holder.id)))).not.toBe('NO_ERROR');
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(false);
  });

  it('a worker-bound session is refused even when its person is the org admin, on update and on create', async () => {
    const adminWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: admin.id } });
    expect(await codeOf(asWorker(adminWorker, () => M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, ctx(admin.id))))).toBe(REFUSED_SETTER);
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(false);
    const before = await db.agent.count();
    expect(await codeOf(asWorker(adminWorker, () => M.createAgent({}, { orgRef: org.id, name: 'Sneaky', mayEditAnyTask: true }, ctx(admin.id))))).toBe(REFUSED_SETTER);
    expect(await db.agent.count()).toBe(before);
  });

  it('naming it as null is naming it: refused under a worker session and a refused binding, on update and on create (#6530 BLIND F2)', async () => {
    const adminWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: admin.id } });
    expect(await codeOf(asWorker(adminWorker, () => M.updateAgent({}, { ref: agent.id, mayEditAnyTask: null }, ctx(admin.id))))).toBe(REFUSED_SETTER);
    const before = await db.agent.count();
    expect(await codeOf(asWorker(adminWorker, () => M.createAgent({}, { orgRef: org.id, name: 'NullSneaky', mayEditAnyTask: null }, ctx(admin.id))))).toBe(REFUSED_SETTER);
    expect(await db.agent.count()).toBe(before);
    const refused = { ...ctx(admin.id), sessionBindingRefused: true } as Context;
    expect(await codeOf(M.updateAgent({}, { ref: agent.id, mayEditAnyTask: null }, refused))).toBe(REFUSED_SETTER);
    expect(await codeOf(M.createAgent({}, { orgRef: org.id, name: 'NullRefused', mayEditAnyTask: null }, refused))).toBe(REFUSED_SETTER);
  });

  it('a request that named a refused session binding is refused too', async () => {
    expect(await codeOf(M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, { ...ctx(admin.id), sessionBindingRefused: true } as Context))).toBe(REFUSED_SETTER);
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask).toBe(false);
  });

  it('a refused binding gets the one refusal before any person gate or lookup: a non-manager, and an absent Agent', async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'CONTRIBUTOR' } });
    const refused = (userId: string, ref: string) => ({ ...ctx(userId), sessionBindingRefused: true } as Context);
    expect(await codeOf(M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, refused(holder.id, agent.id)))).toBe(REFUSED_SETTER);
    expect(await codeOf(M.updateAgent({}, { ref: `${org.urn}:no-such-agent`, mayEditAnyTask: true }, refused(admin.id, '')))).toBe(REFUSED_SETTER);
    expect(await codeOf(M.createAgent({}, { orgRef: org.id, name: 'X', mayEditAnyTask: true }, refused(holder.id, '')))).toBe(REFUSED_SETTER);
  });

  it('a worker-bound session may still update other fields as before (the refusal is on this field only)', async () => {
    const adminWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: admin.id } });
    const out: any = await asWorker(adminWorker, () => M.updateAgent({}, { ref: agent.id, description: 'still allowed' }, ctx(admin.id)));
    expect(out.description).toBe('still allowed');
  });
});
