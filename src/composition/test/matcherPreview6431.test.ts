/**
 * #6431 (cor:agt:060:10, "A preview of the match, writing nothing", Proposed): `previewAgentTaskMatch` answers who a match
 * on request would pick, and why every other candidate is out, and writes nothing. The pins compare it with the REAL
 * create on the same roster: the preview runs first, the create right after, with nothing changing between.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { Prisma } from '../../generated/prisma/index.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { runAsActor } from '../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { lockWorkersForAssignment } from '../../modules/platform/lib/agentTasks/workerLock.js';
import { lockTaskGraph } from '../../modules/proj/lib/agentTasks/blockers.js';
import { TEAM_READ_TX_TIMEOUT_MS } from '../../modules/proj/lib/agentTasks/teamReadBudget.js';
import { registerHost } from '../../modules/team/lib/agentTasks/hosts.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const M = resolvers.Mutation as any, Q = resolvers.Query as any;
let org: any, app: any, owner: any, member: any, agent: any, ctx: any, memberCtx: any;

beforeEach(async () => {
  await cleanDb(db);
  process.env.DISABLE_TASK_MATCHER = 'true'; // a match on request still runs; only the automatic triggers are off
  const n = generateId();
  owner = await db.user.create({ data: { handle: `mp-${n}` } });
  member = await db.user.create({ data: { handle: `mp-member-${n}` } });
  org = await db.organization.create({ data: { name: 'Preview', urn: `mp-${n}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  ctx = { db, userId: owner.id, roles: ['READER'] };
  memberCtx = { db, userId: member.id, roles: ['READER'] };
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team' }, ctx);
  app = await db.app.create({ data: { organizationId: org.id, name: 'Match', urn: `${org.urn}:app` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
});
afterEach(() => { delete process.env.DISABLE_TASK_MATCHER; });

type WorkerOpts = { family?: string; model?: string; session?: boolean; reportsTo?: string; appId?: string };
async function worker(name: string, role = 'reviewer', o: WorkerOpts = {}) {
  const appId = o.appId ?? app.id;
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name, slug: name.toLowerCase(), role, heldByUserId: owner.id, reportsToWorkerId: o.reportsTo ?? null } });
  if (o.session !== false) {
    await db.session.create({ data: { id: generateId(), appId, workerId: w.id, agentId: agent.id, role, family: o.family ?? 'claude',
      llmModel: o.model ?? 'claude-sonnet-5-5', startedAt: new Date(), updatedAt: new Date() } });
  }
  return w;
}
const lastAssigned = (w: any, daysAgo: number) => db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.assigned', subjectWorkerId: w.id,
  createdAt: new Date(Date.now() - daysAgo * 86_400_000), payload: { assignee: { workerId: w.id } } } });
const hold = (w: any, extra: any = {}) => db.agentTask.create({ data: { appId: app.id, title: 'Held', ownerUserId: owner.id, assigneeWorkerId: w.id, assignedAt: new Date(), ...extra } });
const stop = (w: any, level = 'pause') => db.teamStopSignal.create({ data: { id: generateId(), appId: app.id, level, scope: 'worker', targetWorkerId: w.id, setAt: new Date(), setByUserId: owner.id } });
const asWorker = (w: any, f: () => Promise<any>): Promise<any> => runAsActor({ workerId: w.id, agentId: agent.id }, f);

const preview = (tasks: any[], distinctAssignees?: boolean | null, c: any = ctx, appRef: string = app.id) =>
  Q.previewAgentTaskMatch({}, { appRef, tasks, distinctAssignees }, c);
const one = async (task: any = {}, c: any = ctx) => (await preview([task], undefined, c)).items[0];
const create = (task: any = {}, c: any = ctx) => M.createAgentTask({}, { input: { appRef: app.id, title: 'Match', match: true, ...task } }, c);
const batch = (tasks: any[], distinctAssignees?: boolean | null, c: any = ctx) => M.createAgentTasks({}, { appRef: app.id, distinctAssignees, tasks: tasks.map(
  ({ blockedByPositions, ...t }) => ({ task: { title: 'Seat', ...(t.assignee ? {} : { match: true }), ...t }, ...(blockedByPositions ? { blockedByPositions } : {}) })) }, c);
const why = (item: any) => Object.fromEntries(item.candidates.map((c: any) => [c.name, c.eligible ? 'ELIGIBLE' : c.reasons]));
const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e: any) { return { message: e.message, extensions: e.extensions }; }
  throw new Error('expected a refusal');
};

/** Row counts of EVERY table, so a write to a table nobody thought of still shows. */
async function everyTable(): Promise<Record<string, number>> {
  const tables = await db.$queryRaw<{ t: string }[]>`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`;
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`))[0]!.n);
  return out;
}

describe('#6431 the pick is the real create\'s', () => {
  it('names the worker, its family and that no host start is needed; a create right after picks the same worker', async () => {
    const a = await worker('Alpha'), b = await worker('Beta');
    await lastAssigned(a, 1); await lastAssigned(b, 5);
    const item = await one({ requirements: { role: 'reviewer' } });
    expect(item).toMatchObject({ position: 1, named: false, failureReason: null });
    expect(item.pick).toEqual({ workerId: b.id, name: 'Beta', family: 'claude', live: true, needsHostStart: false });
    expect((await create({ requirements: { role: 'reviewer' } })).assigneeWorkerId).toBe(b.id);
  });

  it('the cheapest sufficient tier goes before the least recently assigned, as on a create', async () => {
    const dear = await worker('Dear', 'reviewer', { model: 'claude-opus-5-5' }), mid = await worker('Mid');
    await lastAssigned(dear, 9); await lastAssigned(mid, 1);
    expect((await one()).pick.workerId).toBe(mid.id);
    expect((await create()).assigneeWorkerId).toBe(mid.id);
  });

  it('an unbound worker a host can launch is picked as needing a host start, and no start is issued', async () => {
    const u = await worker('Unbound', 'reviewer', { session: false });
    await registerHost(db, { appId: app.id, hostId: 'h1', label: 'h1', pollIntervalSeconds: 60, workers: [{ workerId: u.id, family: 'codex', worktrees: ['r/w'] }] }, new Date());
    expect((await one()).pick).toEqual({ workerId: u.id, name: 'Unbound', family: 'codex', live: false, needsHostStart: true });
    expect(await db.hostOperation.count()).toBe(0);
  });

  it('the task\'s own run settings and its session end are judged as the create judges them', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { openTaskLimit: 2, lifecycle: 'SHORT_LIVED' } });
    const u = await worker('Unbound', 'reviewer', { session: false });
    await registerHost(db, { appId: app.id, hostId: 'h1', label: 'h1', pollIntervalSeconds: 60, workers: [{ workerId: u.id, family: 'claude', worktrees: ['r/w'] }] }, new Date());
    expect((await one({ requirements: { familyIn: ['codex'] }, runSettings: { family: 'codex' } })).pick).toMatchObject({ workerId: u.id, family: 'codex' });
    await hold(u);
    expect((await one({})).pick?.workerId).toBe(u.id);
    expect(await one({ closeSessionWhenDone: true })).toMatchObject({ pick: null, failureReason: 'NOBODY_FREE' });
  });
});

describe('#6642 a worker free only as a family the task does not allow', () => {
  /** Unbound workers the App's hosts can launch as each of their `families`, with no family recorded: a recorded one would leave it only that one. */
  async function launchable(workers: { name: string; families: string[]; daysAgo: number }[]) {
    const made = [];
    for (const { name, daysAgo } of workers) { const w = await worker(name, 'reviewer', { session: false }); await lastAssigned(w, daysAgo); made.push(w); }
    for (const family of new Set(workers.flatMap((w) => w.families))) { // a host launches a worker as one family, so one host per family
      await registerHost(db, { appId: app.id, hostId: `h-${family}`, label: family, pollIntervalSeconds: 60,
        workers: made.filter((_w, i) => workers[i]!.families.includes(family)).map((w) => ({ workerId: w.id, family, worktrees: ['r/w'] })) }, new Date());
    }
    return made;
  }
  const claudeUnavailable = () => db.modelFamilyAvailability.create({ data: { appId: app.id, family: 'claude', state: 'unavailable', reason: 'other', setAt: new Date() } });

  it.each([
    ['a single create', (t: any) => preview([t]), async (t: any) => [await create(t)]],
    ['a batch', (t: any) => preview([t]), (t: any) => batch([t])],
    ['a distinct batch', (t: any) => preview([t], true), (t: any) => batch([t], true)],
  ] as const)('is passed over for the next worker, by the preview and by %s', async (_how, ask, make) => {
    const [x, y] = await launchable([{ name: 'Xavier', families: ['claude', 'codex'], daysAgo: 9 }, { name: 'Yara', families: ['glm'], daysAgo: 1 }]);
    await claudeUnavailable();
    // The control: Xavier is ranked first, and is free as codex.
    expect((await one()).pick).toMatchObject({ workerId: x!.id, family: 'codex' });
    const task = { requirements: { familyIn: ['claude', 'glm'] } };
    const p = await ask(task);
    expect(p.refusal).toBeNull();
    expect(p.items[0].pick).toEqual({ workerId: y!.id, name: 'Yara', family: 'glm', live: false, needsHostStart: true });
    expect((await make(task)).map((t: any) => t.assigneeWorkerId)).toEqual([y!.id]);
  });

  it('is nobody\'s pick when no other worker is left: both answer NOBODY_FREE', async () => {
    const [x] = await launchable([{ name: 'Xavier', families: ['claude', 'codex'], daysAgo: 9 }]);
    await claudeUnavailable();
    const task = { requirements: { familyIn: ['claude'] } };
    const p = await preview([task]), distinct = await preview([task], true);
    // The whole answers as they are today, the preview's list and the single create's included, which differ. #6640 (open)
    // makes both say FAMILY_UNAVAILABLE; its change updates the two `reasons` below.
    const item = { position: 1, named: false, pick: null, failureReason: 'NOBODY_FREE',
      candidates: [{ workerId: x!.id, name: 'Xavier', eligible: false, reasons: [], takenByPosition: null }] };
    expect([p.items, p.refusal]).toEqual([[item], null]);
    expect([distinct.items, distinct.refusal]).toEqual([[item], { position: 1, reason: 'NOBODY_FREE' }]);
    expect((await refusal(batch([task], true))).extensions).toMatchObject({ code: 'TASK_MATCH_FAILED', position: 1, reason: 'NOBODY_FREE' });
    const single = await create(task), [inBatch] = await batch([task]);
    expect([single.assigneeWorkerId, single.matchFailedReason, single.matchSkipped]).toEqual([null, 'NOBODY_FREE', [{ workerId: x!.id, name: 'Xavier', reasons: ['NO_LONGER_FREE'] }]]);
    expect([inBatch.assigneeWorkerId, inBatch.matchFailedReason, inBatch.matchSkipped ?? null]).toEqual([null, 'NOBODY_FREE', null]); // a batch answers no list
  });
});

describe('#6431 every other candidate, and why', () => {
  it('lists the asked role\'s workers, retired ones included, with every reason in enum order; a free loser is eligible', async () => {
    const pick = await worker('Pick'); await lastAssigned(pick, 9);
    const loser = await worker('Loser'); await lastAssigned(loser, 1);
    const both = await worker('Both'); await hold(both); await stop(both);
    const gone = await worker('Gone'); await db.worker.update({ where: { id: gone.id }, data: { retiredAt: new Date() } });
    await worker('Engineer', 'engineer');
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await worker('Elsewhere', 'reviewer', { appId: other.id });
    const item = await one({ requirements: { role: 'reviewer' } });
    expect(item.pick.workerId).toBe(pick.id);
    expect(why(item)).toEqual({ Both: ['HOLDS_TASK', 'STOP_SIGNAL'], Gone: ['RETIRED'], Loser: 'ELIGIBLE' });
    expect(item.candidates.find((c: any) => c.name === 'Loser')).toEqual({ workerId: loser.id, name: 'Loser', eligible: true, reasons: [], takenByPosition: null });
  });

  it('a failed preview gives the reason and the list a failed create gives', async () => {
    const lead = await worker('Lead', 'lead'), outside = await worker('OutsideLead', 'lead');
    await worker('Boss', 'boss', { reportsTo: outside.id });
    const r1 = await worker('R1'), r2 = await worker('R2', 'reviewer', { family: 'codex', model: 'gpt-6.1-sol' });
    await hold(r1); await stop(r2);
    const s = await worker('S', 'stopped'); await stop(s);
    const cases: [any, string][] = [
      [{ role: 'nobody' }, 'NO_ROLE'],
      [{ role: 'reviewer', familyIn: ['glm'] }, 'REQUIREMENTS_EXCLUDED'],
      [{ role: 'reviewer', familyNotIn: ['codex'] }, 'NOBODY_FREE'],
      [{ role: 'stopped' }, 'STOP_SIGNAL'],
      [{ role: 'boss', team: lead.id }, 'TEAM_POOL_EMPTY'],
    ];
    for (const [requirements, reason] of cases) {
      const item = await one({ requirements });
      expect([item.pick, item.failureReason]).toEqual([null, reason]);
      const real = await create({ requirements });
      expect(real.matchFailedReason).toBe(reason);
      expect(item.candidates.map(({ workerId, name, reasons }: any) => ({ workerId, name, reasons }))).toEqual(real.matchSkipped);
    }
  });

  it('a creator under a stop signal gets STOP_SIGNAL, as its create does', async () => {
    const w = await worker('Creator', 'lead'); await worker('Free'); await stop(w);
    const item = await asWorker(w, () => one({ requirements: { role: 'reviewer' } }));
    expect([item.pick, item.failureReason]).toEqual([null, 'STOP_SIGNAL']);
    expect(why(item)).toEqual({ Free: 'ELIGIBLE' });
    expect((await asWorker(w, () => create({ requirements: { role: 'reviewer' } }))).matchFailedReason).toBe('STOP_SIGNAL');
  });
});

describe('#6431 a batch', () => {
  it('distinctAssignees: each pick and each named worker is taken, by position, and the real batch agrees', async () => {
    const a = await worker('Alpha'), b = await worker('Beta'), c = await worker('Gamma');
    const tasks = [{}, { assignee: { worker: a.id } }, {}];
    const p = await preview(tasks, true);
    expect(p.refusal).toBeNull();
    expect(p.items.map((i: any) => [i.position, i.named, i.pick?.workerId ?? null])).toEqual([[1, false, b.id], [2, true, null], [3, false, c.id]]);
    expect(p.items[2].candidates).toEqual([
      { workerId: a.id, name: 'Alpha', eligible: false, reasons: ['TAKEN_IN_BATCH'], takenByPosition: 2 },
      { workerId: b.id, name: 'Beta', eligible: false, reasons: ['TAKEN_IN_BATCH'], takenByPosition: 1 },
    ]);
    expect((await batch(tasks, true)).map((t: any) => t.assigneeWorkerId)).toEqual([b.id, a.id, c.id]);
  });

  it('a distinct batch that would be refused says where and why, and still answers every item', async () => {
    const a = await worker('Alpha'), e = await worker('Eng', 'engineer');
    const tasks = [{ requirements: { role: 'reviewer' } }, { requirements: { role: 'reviewer' } }, { requirements: { role: 'engineer' } }, { requirements: { role: 'none' } }];
    const p = await preview(tasks, true);
    expect(p.refusal).toEqual({ position: 2, reason: 'NOBODY_FREE' });
    expect(p.items.map((i: any) => [i.pick?.workerId ?? null, i.failureReason])).toEqual([[a.id, null], [null, 'NOBODY_FREE'], [e.id, null], [null, 'NO_ROLE']]);
    expect((await refusal(batch(tasks, true))).extensions).toMatchObject({ code: 'TASK_MATCH_FAILED', ...p.refusal });
  });

  it('without distinctAssignees an earlier item\'s task counts against its worker, and the real batch agrees', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { openTaskLimit: 2 } });
    const a = await worker('Alpha'), b = await worker('Beta');
    await lastAssigned(a, 9); await lastAssigned(b, 5);
    const tasks = [{}, {}, {}, { assignee: { worker: b.id } }, {}];
    const p = await preview(tasks);
    const real = await batch(tasks);
    expect(p.items.map((i: any) => (i.named ? b.id : i.pick?.workerId ?? null))).toEqual(real.map((t: any) => t.assigneeWorkerId));
    expect(real.map((t: any) => t.assigneeWorkerId)).toEqual([a.id, b.id, a.id, b.id, null]);
    expect(p.items[4].failureReason).toBe('NOBODY_FREE');
    expect(why(p.items[4])).toEqual({ Alpha: ['HOLDS_TASK'], Beta: ['HOLDS_TASK'] });
    expect(p.refusal).toBeNull(); // an ordinary batch marks the failed task; the call itself is not refused
  });

  it('an earlier item that ends its worker\'s session leaves that worker no room', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { openTaskLimit: 2 } });
    const a = await worker('Alpha');
    const tasks = [{ closeSessionWhenDone: true }, {}];
    const p = await preview(tasks);
    expect(p.items.map((i: any) => i.pick?.workerId ?? null)).toEqual([a.id, null]);
    expect((await batch(tasks)).map((t: any) => t.assigneeWorkerId)).toEqual([a.id, null]);
  });
});

describe('#6431 the create\'s gates and refusals', () => {
  it('a caller the create refuses gets the same refusal, with nothing about the roster', async () => {
    await worker('Secret');
    const outsider = await db.user.create({ data: { handle: `out-${generateId()}` } });
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd' } });
    const callers: any[] = [
      { db, userId: outsider.id, roles: ['READER'] }, { db, roles: [] }, { db, appId: app.id, appKeyId: key.id, roles: [] },
      { ...ctx, impersonation: { id: 'i' } }, { ...ctx, sessionBindingRefused: true },
    ];
    for (const c of callers) expect(await refusal(preview([{}], undefined, c))).toEqual(await refusal(batch([{}], undefined, c)));
    const missing = await refusal(preview([{}], undefined, ctx, generateId()));
    expect(await refusal(preview([{}], undefined, callers[0]))).toEqual(missing);
    expect(JSON.stringify(missing)).not.toContain('Secret');
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await refusal(preview([{}]))).toEqual(await refusal(batch([{}])));
  });

  it('an input the create refuses is refused alike, at the same position', async () => {
    const free = await worker('Free'), halted = await worker('Halted'); await stop(halted, 'halt');
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    const foreign = await worker('Foreign', 'reviewer', { appId: other.id });
    const open = await M.createAgentTask({}, { input: { appRef: app.id, title: 'open' } }, ctx);
    const parent = await M.createAgentTask({}, { input: { appRef: app.id, title: 'parent', assignee: { worker: free.id } } }, ctx);
    const ended = await M.createAgentTask({}, { input: { appRef: app.id, title: 'ended', assignee: { user: owner.id } } }, ctx);
    await M.startAgentTask({}, { taskRef: ended.id }, ctx); await M.finishAgentTask({}, { taskRef: ended.id, result: { outcome: 'succeeded' } }, ctx);
    const lists: any[][] = [
      [{ requirements: { roles: [] } }], [{ requirements: { team: foreign.id } }], [{ requirements: { minTier: 'huge' } }], [{ requirements: { maxTier: 'high' } }],
      [{ requirements: { excludeWorkers: [foreign.id] } }], [{ requirements: { modelGroupIn: ['nope'] } }], [{ priority: 9 }],
      [{ runSettings: { family: 'codex' }, requirements: { familyNotIn: ['codex'] } }],
      [{ blockedBy: [open.id] }], [{ blockedBy: [generateId()] }], [{}, { blockedByPositions: [1] }], [{ blockedByPositions: [2] }, {}], [{ blockedByPositions: [1] }], [{ blockedByPositions: [7] }],
      [{ assignee: { worker: free.id }, blockedByPositions: [2] }, { assignee: { worker: free.id }, blockedByPositions: [1] }],
      [{ parentTaskRef: parent.id }], [{ parentTaskRef: ended.id }], [{ parentTaskRef: generateId() }],
      [{}, { assignee: { worker: foreign.id } }], [{ assignee: { worker: halted.id } }], [{ owner: { worker: foreign.id } }],
      [{ priority: 9 }, { requirements: { roles: [] } }],
    ];
    const strip = (r: any) => { const { taskId: _t, ...ext } = r.extensions; return { message: r.message, ext }; };
    for (const tasks of lists) {
      expect(strip(await refusal(preview(tasks))), JSON.stringify(tasks)).toEqual(strip(await refusal(batch(tasks))));
    }
    const twice = [{ assignee: { worker: free.id } }, { assignee: { worker: free.id } }];
    expect(await refusal(preview(twice, true))).toEqual(await refusal(batch(twice, true)));
    expect(await refusal(preview([]))).toEqual(await refusal(batch([])));
    const many = Array.from({ length: 26 }, () => ({}));
    expect(await refusal(preview(many))).toEqual(await refusal(batch(many)));
    // A blocker that has ended blocks nothing: neither the create nor the preview refuses it.
    expect(await one({ blockedBy: [ended.id] })).toMatchObject({ position: 1, named: false });
  });

  it('#6642 the first item refused decides, whichever step of the create refuses it', async () => {
    await worker('Free');
    const halted = await worker('Halted'); await stop(halted, 'halt');
    // The create prepares every item first (`priority`), and checks the others as it writes each one.
    const items = { preparing: { priority: 9 }, requirements: { requirements: { roles: [] } }, assignee: { assignee: { worker: halted.id } } };
    const kinds = Object.keys(items) as (keyof typeof items)[];
    const alone = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, await refusal(batch([items[k]]))])));
    expect(new Set(kinds.map((k) => alone[k].message)).size).toBe(3);
    for (const first of kinds) for (const later of kinds.filter((k) => k !== first)) for (const before of [[], [{}]]) {
      const tasks = [...before, items[first], items[later]], how = `${before.length} free, ${first}, ${later}`;
      const got = await refusal(preview(tasks));
      expect(got, how).toEqual(await refusal(batch(tasks)));
      expect(got, how).toEqual({ message: alone[first].message, extensions: { ...alone[first].extensions, position: before.length + 1 } });
    }
  });

  it('a worker resetting its context and a parent at the depth limit are refused alike', async () => {
    const shedding = await worker('Shedding', 'reviewer', { session: false }); // a live session would end the reset
    const ago = new Date(Date.now() - 600_000);
    await db.workerAvailability.create({ data: { workerId: shedding.id, state: 'unavailable', reason: 'resetting', setAt: ago, setBy: 'context-reset', contextResetId: generateId(), clearsOnActivityAfter: ago } });
    let deep: any;
    for (let depth = 1; depth <= 15; depth++) { // a root task is already two levels deep (AT0.1), so this reaches 16
      deep = await M.createAgentTask({}, { input: { ...(depth === 1 ? { appRef: app.id } : { parentTaskRef: deep.id }), title: `level ${depth}`, assignee: { user: owner.id } } }, ctx);
    }
    for (const [task, code] of [[{ assignee: { worker: shedding.id } }, 'WORKER_RESETTING'], [{ parentTaskRef: deep.id }, 'TASK_TOO_DEEP']] as const) {
      const got = await refusal(preview([task]));
      expect(got.extensions.code).toBe(code);
      expect(got).toEqual(await refusal(batch([task])));
    }
  }, 15_000);

  it('priority and blockers need the assigner authority, as on a create', async () => {
    const w = await worker('Worker');
    const named = { owner: { worker: w.id } };
    for (const t of [{ ...named, priority: 1 }, { ...named, blockedByPositions: [] }, { ...named, blockedBy: [] }]) {
      const got = await preview([t], undefined, memberCtx).then(() => 'ok', (e: any) => e.extensions.code);
      expect(got, JSON.stringify(t)).toBe(await batch([t], undefined, memberCtx).then(() => 'ok', (e: any) => e.extensions.code));
    }
    expect((await refusal(preview([{ ...named, priority: 1 }], undefined, memberCtx))).extensions.code).toBe('TASK_NOT_OWNER');
  });
});

describe('#6431 it writes nothing and waits for nobody', () => {
  it('every table keeps its row count and every task its state, picked, failed or refused', async () => {
    const a = await worker('Alpha'); await worker('Beta'); await hold(a);
    const before = [await everyTable(), await db.agentTask.findMany({ orderBy: { id: 'asc' } }), await db.worker.findMany({ orderBy: { id: 'asc' } })];
    const p = await preview([{}, {}, { requirements: { role: 'none' } }], true);
    expect(p.takenAt).toBeInstanceOf(Date);
    await refusal(preview([{ priority: 9 }]));
    expect([await everyTable(), await db.agentTask.findMany({ orderBy: { id: 'asc' } }), await db.worker.findMany({ orderBy: { id: 'asc' } })]).toEqual(before);
  });

  /** `db` whose one interactive transaction is `run`, so a pin can look inside it or fail it. */
  const through = (run: (fn: any, opts: any) => Promise<unknown>) => ({ ...ctx, db: new Proxy(db, { get: (t: any, k) => (k === '$transaction' ? run : t[k]) }) });

  it('runs in one snapshot the database itself keeps read-only', async () => {
    const w = await worker('Alpha');
    let seen: any;
    const c = through((fn, opts) => db.$transaction(async (tx) => {
      const r = await fn(tx);
      [seen] = await tx.$queryRaw<any[]>`SELECT current_setting('transaction_read_only') AS ro, current_setting('transaction_isolation') AS iso`;
      return r;
    }, opts));
    expect((await one({}, c)).pick.workerId).toBe(w.id);
    expect(seen).toEqual({ ro: 'on', iso: 'repeatable read' });
  });

  it('#6642 each statement is bounded by the team-read budget, in the preview\'s own transaction', async () => {
    await worker('Alpha');
    let bound: number | undefined;
    const c = through((fn, opts) => db.$transaction(async (tx) => {
      const r = await fn(tx);
      [{ bound }] = await tx.$queryRaw<any[]>`SELECT setting::int AS bound FROM pg_settings WHERE name = 'statement_timeout'`; // in ms
      return r;
    }, opts));
    await one({}, c);
    expect(bound).toBe(TEAM_READ_TX_TIMEOUT_MS);
  });

  it('a store too busy to answer is TEAM_READ_BUSY, and any other failure is left as it is', async () => {
    const failing = (e: Error) => through(async () => { throw e; });
    const busy = new Prisma.PrismaClientKnownRequestError('Unable to start a transaction in the given time.', { code: 'P2028', clientVersion: 'x' });
    expect((await refusal(preview([{}], undefined, failing(busy)))).extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true });
    await expect(preview([{}], undefined, failing(new Error('other')))).rejects.toThrow('other');
  });

  it('answers while another transaction holds the task graph and the picked worker\'s assignment lock', async () => {
    const w = await worker('Alpha');
    let held!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { held = r; }), free = new Promise<void>((r) => { release = r; });
    const holding = db.$transaction(async (tx) => {
      await lockTaskGraph(tx, app.id); await lockWorkersForAssignment(tx, [w.id]);
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${w.id} FOR UPDATE`;
      held(); await free;
    }, { timeout: 20_000 });
    try {
      await entered;
      const late = new Promise((r) => setTimeout(() => r('waited'), 4_000));
      expect(await Promise.race([one().then((i) => i.pick?.workerId), late])).toBe(w.id);
    } finally { release(); await holding; }
  }, 25_000);
});

it('#6431 through the SDL: the query, its snapshot time and the enum', async () => {
  const a = await worker('Alpha'); await worker('Beta');
  const api = new ApolloServer({ typeDefs, resolvers });
  try {
    const r = await api.executeOperation({ query: `query($a: ID!, $t: [PreviewAgentTaskMatchItemInput!]!) { previewAgentTaskMatch(appRef: $a, tasks: $t, distinctAssignees: true) {
      takenAt refusal { position reason } items { position named failureReason pick { workerId name family live needsHostStart } candidates { workerId name eligible reasons takenByPosition } } } }`,
      variables: { a: app.id, t: [{ requirements: { role: 'reviewer' } }, {}] } }, { contextValue: ctx });
    if (r.body.kind !== 'single') throw new Error('single');
    expect(r.body.singleResult.errors).toBeUndefined();
    const p = (r.body.singleResult.data as any).previewAgentTaskMatch;
    expect(Number.isNaN(Date.parse(p.takenAt))).toBe(false);
    expect(p.items[1].candidates).toEqual([{ workerId: a.id, name: 'Alpha', eligible: false, reasons: ['TAKEN_IN_BATCH'], takenByPosition: 1 }]);
  } finally { await api.stop(); }
});
