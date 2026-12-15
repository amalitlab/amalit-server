import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
/**
 * #3672 — any worker of a task's App may finish a task assigned to a PERSON by quoting that person's words: a carried
 * finish (hrn:node:hadronmemory.com:specs:cor:agt:050:08 r7 exception, ruling 0241; the lifecycle move in
 * hrn:node:hadronmemory.com:specs:cor:agt:050:02 r38). Gate: CHECKED comment 7663635288 (T2), acceptance 1-4, 6, 7 and
 * 5 on GraphQL; no MCP task tools.
 *
 * - Acceptance 1/2/7: a worker that is neither assignee nor owner finishes a STARTED person's task with
 *   `result.carriedWords`; the task keeps the words and the carrying worker beside `result*` (resultCarriedWords,
 *   resultCarriedByWorkerId), GraphQL `AgentTaskResult.carriedWords` / `carriedBy` read them, and the finish event names
 *   the carrier. The owner, when a worker, carries too (S4).
 * - Acceptance 4: a PENDING person's task is started and finished in one act, two events, each naming the carrier (R107:
 *   no direct pending-to-finished move). A blocked pending task is refused TASK_BLOCKED, as starting it is. A refusal
 *   after the start (an unmet end condition) leaves the task pending: the start is not kept.
 * - Acceptance 3/6, refusals as on main, each leaving the task unchanged: a task assigned to a worker, a task with no
 *   assignee, a person who is not the assignee (a human owner included), missing or blank words (TASK_NOT_ASSIGNEE); a
 *   worker of another App (TASK_NOT_FOUND, its concealment on main: it cannot read the task).
 * - Acceptance 7: an ordinary finish, the person's own included (S5), records no carrier; `carriedWords` from the
 *   assignee is refused as input; the two columns are set only on a finished task, together, and never change after.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const F = resolvers as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code as string;
  }
  return expect.fail('expected a refusal') as never;
}

const WORDS = 'Yes, ship it. — Pat, in Rook\'s terminal';

let teamAgent: { id: string };
let app: { id: string };
let otherApp: { id: string };
let mia: { id: string };
let pat: { id: string };
let anne: { id: string };
let rook: { id: string };
let otto: { id: string };
let zed: { id: string };

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId: teamAgent.id }, fn);
type Result = { outcome: string; summary?: string; carriedWords?: string | null };
const finish = (taskRef: string, result: Result, c = ctx(mia.id)) => M.finishAgentTask({}, { taskRef, result }, c);
const carry = (w: { id: string }, taskRef: string, result: Result = { outcome: 'succeeded', carriedWords: WORDS }) =>
  asWorker(w, () => finish(taskRef, result));
const events = (taskId: string) => db.agentTeamEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id } });
async function snapshot(id: string) {
  const { updatedAt: _u, ...r } = await row(id);
  return { r, ev: (await events(id)).map((e) => e.id) };
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Carry', urn: `cf-${n}.example` } });
  const admin = await db.user.create({ data: { githubId: 3_672_000 + n, githubUsername: `cf-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 3_673_000 + n, githubUsername: `cf-mia-${n}`, roles: ['READER'] } });
  pat = await db.user.create({ data: { githubId: 3_674_000 + n, githubUsername: `cf-pat-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `cf-${n}.example:team` }, select: { id: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `cf-${n}.example:other` }, select: { id: true } });
  for (const a of [app, otherApp]) await db.appMember.create({ data: { appId: a.id, userId: mia.id, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
  const worker = (name: string, appId = app.id) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: teamAgent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  anne = await worker('Anne');
  rook = await worker('Rook');
  otto = await worker('Otto');
  zed = await worker('Zed', otherApp.id);
});

/** A task assigned to Pat, a person; owned by Mia (a person) unless `owner` names a worker. Started unless `start: false`. */
async function patTask(opts: { start?: boolean; owner?: { id: string }; endConditions?: string[]; blockedBy?: string[] } = {}) {
  const input = {
    appRef: app.id, title: 'Ship the release?', assignee: { user: pat.id },
    ...(opts.blockedBy ? { blockedBy: opts.blockedBy } : {}),
  };
  const create = () => M.createAgentTask({}, { input }, ctx(mia.id));
  const t = (opts.owner ? await asWorker(opts.owner, create) : await create()) as { id: string };
  if (opts.endConditions) {
    const edit = () => M.updateAgentTask({}, { taskRef: t.id, input: { endConditions: opts.endConditions } }, ctx(mia.id));
    if (opts.owner) await asWorker(opts.owner, edit); else await edit();
  }
  if (opts.start !== false) await M.startAgentTask({}, { taskRef: t.id }, ctx(pat.id));
  return t;
}

describe('acceptance 1, 2 and 7: a worker carries a person\'s words to finish a started task', () => {
  it('finishes it, keeps the words and the carrying worker beside the result, and the event names the carrier', async () => {
    const t = await patTask();
    const before = (await events(t.id)).length;
    const out = await carry(rook, t.id);
    expect(out).toMatchObject({ status: 'finished', resultOutcome: 'succeeded', resultCarriedWords: WORDS, resultCarriedByWorkerId: rook.id });
    const fresh = (await events(t.id)).slice(before);
    const fin = fresh.filter((e) => e.type === 'task.finished');
    expect(fin).toHaveLength(1);
    expect(fin[0].actorWorkerId).toBe(rook.id);
    expect(fin[0].payload).toMatchObject({ outcome: 'succeeded', carriedByWorkerId: rook.id });
    // The words are text: they live on the task, never in the event stream (cor:agt:050:11).
    expect(JSON.stringify(fresh.map((e) => e.payload))).not.toContain('ship it');
    // GraphQL reads both, under the task's own read gate.
    const view = await F.AgentTask.result(await row(t.id), {}, ctx(mia.id));
    expect(view).toMatchObject({ outcome: 'succeeded', carriedWords: WORDS });
    expect(await view.carriedBy).toMatchObject({ kind: 'WORKER', id: rook.id, name: 'Rook' });
  });

  it('a worker owner carries too (S4)', async () => {
    const t = await patTask({ owner: otto });
    const out = await carry(otto, t.id);
    expect(out).toMatchObject({ status: 'finished', resultCarriedWords: WORDS, resultCarriedByWorkerId: otto.id });
  });

  it('the words are kept as given, not trimmed', async () => {
    const t = await patTask();
    const words = '  "Approve it."  ';
    const out = await carry(rook, t.id, { outcome: 'succeeded', carriedWords: words });
    expect(out.resultCarriedWords).toBe(words);
  });
});

describe('acceptance 4: a pending person\'s task is started and finished in one act', () => {
  it('records both moves, each naming the carrier; never a direct pending-to-finished move', async () => {
    const t = await patTask({ start: false });
    const before = (await events(t.id)).length;
    const out = await carry(rook, t.id);
    expect(out).toMatchObject({ status: 'finished', resultCarriedByWorkerId: rook.id });
    expect(out.startedAt).toBeInstanceOf(Date);
    const fresh = (await events(t.id)).slice(before).filter((e) => e.type === 'task.started' || e.type === 'task.finished');
    expect(fresh.map((e) => e.type)).toEqual(['task.started', 'task.finished']);
    for (const e of fresh) {
      expect(e.actorWorkerId).toBe(rook.id);
      expect(e.payload).toMatchObject({ carriedByWorkerId: rook.id });
    }
  });

  it('a blocked pending task is refused TASK_BLOCKED, as starting it is, and nothing changes', async () => {
    const blocker = await M.createAgentTask({}, { input: { appRef: app.id, title: 'First', assignee: { worker: anne.id } } }, ctx(mia.id));
    const t = await patTask({ start: false, blockedBy: [blocker.id] });
    expect((await row(t.id)).blocked).toBe(true);
    const was = await snapshot(t.id);
    expect(await codeOf(carry(rook, t.id))).toBe('TASK_BLOCKED');
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('a refusal after the start (an unmet end condition) keeps nothing: the task stays pending', async () => {
    const t = await patTask({ start: false, endConditions: ['PR_FROZEN'] });
    const was = await snapshot(t.id);
    expect(await codeOf(carry(rook, t.id))).toBe('TASK_END_CONDITION_UNMET');
    expect(await snapshot(t.id)).toEqual(was);
  });
});

describe('acceptance 3 and 6: refusals stay as on main, and nothing changes', () => {
  it('a task assigned to a worker: another worker is refused TASK_NOT_ASSIGNEE even with words', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Fix it', assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
    const was = await snapshot(t.id);
    expect(await codeOf(carry(rook, t.id))).toBe('TASK_NOT_ASSIGNEE');
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('a task with no assignee: refused TASK_NOT_ASSIGNEE', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Queued' } }, ctx(mia.id));
    const was = await snapshot(t.id);
    expect(await codeOf(carry(rook, t.id))).toBe('TASK_NOT_ASSIGNEE');
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('only a worker carries: a person other than the assignee, the human owner included, is refused', async () => {
    const t = await patTask();
    const was = await snapshot(t.id);
    expect(await codeOf(finish(t.id, { outcome: 'succeeded', carriedWords: WORDS }, ctx(mia.id)))).toBe('TASK_NOT_ASSIGNEE');
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('missing or blank words: refused TASK_NOT_ASSIGNEE', async () => {
    const t = await patTask();
    const was = await snapshot(t.id);
    for (const result of [{ outcome: 'succeeded' }, { outcome: 'succeeded', carriedWords: null }, { outcome: 'succeeded', carriedWords: '' }, { outcome: 'succeeded', carriedWords: ' \n\t ' }]) {
      expect(await codeOf(carry(rook, t.id, result))).toBe('TASK_NOT_ASSIGNEE');
    }
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('a worker of another App: refused as on main (it cannot read the task)', async () => {
    const t = await patTask();
    const was = await snapshot(t.id);
    expect(await codeOf(carry(zed, t.id))).toBe('TASK_NOT_FOUND');
    expect(await snapshot(t.id)).toEqual(was);
  });
});

describe('acceptance 7: an ordinary finish records no carrier, and the record never changes', () => {
  it('the person finishes their own task: no carrier (S5)', async () => {
    const t = await patTask();
    const out = await finish(t.id, { outcome: 'succeeded' }, ctx(pat.id));
    expect(out).toMatchObject({ status: 'finished', resultCarriedWords: null, resultCarriedByWorkerId: null });
    const view = await F.AgentTask.result(await row(t.id), {}, ctx(mia.id));
    expect(view.carriedWords ?? null).toBeNull();
    expect((await view.carriedBy) ?? null).toBeNull();
    const fin = (await events(t.id)).filter((e) => e.type === 'task.finished');
    expect(fin[0].payload).not.toHaveProperty('carriedByWorkerId');
  });

  it('the assignee giving carriedWords is refused as input, and nothing changes', async () => {
    const t = await patTask();
    const was = await snapshot(t.id);
    expect(await codeOf(finish(t.id, { outcome: 'succeeded', carriedWords: WORDS }, ctx(pat.id)))).toBe('BAD_USER_INPUT');
    expect(await snapshot(t.id)).toEqual(was);
  });

  it('the database keeps both together, only on a finished task, and immutable after the finish', async () => {
    const open = await patTask();
    await expect(db.$executeRaw`UPDATE agent_tasks SET result_carried_words = 'x', result_carried_by_worker_id = ${rook.id} WHERE id = ${open.id}`).rejects.toThrow();
    const t = await patTask();
    await carry(rook, t.id);
    await expect(db.$executeRaw`UPDATE agent_tasks SET result_carried_words = 'changed' WHERE id = ${t.id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE agent_tasks SET result_carried_by_worker_id = ${otto.id} WHERE id = ${t.id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE agent_tasks SET result_carried_by_worker_id = NULL WHERE id = ${t.id}`).rejects.toThrow();
    expect(await row(t.id)).toMatchObject({ resultCarriedWords: WORDS, resultCarriedByWorkerId: rook.id });
  });
});
