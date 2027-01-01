/**
 * #6211 (hrn:node:hadronmemory.com:specs:cor:agt:070:08 and hrn:node:hadronmemory.com:specs:cor:agt:050:10, "A
 * worker's own lifecycle") — the start and the matcher read the worker's EFFECTIVE lifecycle (its own when set,
 * else its Agent's):
 *  - the matcher's pass view (`launchSets`) and its re-check under the locks (`stillFreeAs`): only an unbound worker
 *    that is short-lived by its effective lifecycle is judged on what a launch would apply;
 *  - the start's run settings (`launchTaskSettings`): the task's own settings apply to such a worker only;
 *  - the start's `lifecycle` argument (`insertWorkerStart`, with a launcher profile) and the desired-running start.
 *
 * The #4291 fixture: Bo holds Kit (LONG_LIVED Agent, role coordinator) and Sam (SHORT_LIVED Agent, role builder);
 * orca1 registers both with a worktree, as claude. The host setup source is `host` unless a test says otherwise.
 */


import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { launchedAs, loadWorkerWorkStates, matchQueuedTasks } from '../../../proj/lib/agentTasks/matcher.js';
import { startDesiredWorkers } from '../../lib/desiredState/desiredStart.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { serveEveryAgent } from '../../../platform/test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../agentTeamHost.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const T = (resolvers as any).AgentTask;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: app.id, appKeyId: k.id, roles: [] }) as Context;

async function refusal(p: Promise<unknown>): Promise<{ code?: string; reason?: string; message?: string }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    return { code: g.extensions?.code as string, reason: g.extensions?.reason as string, message: g.message };
  }
  return {};
}

let org: { id: string; urn: string };
let admin: { id: string };
let bo: { id: string };
let app: { id: string };
let kit: { id: string };
let sam: { id: string };
let longAgent: string;
let shortAgent: string;
let orca1: { id: string };

type Record3 = { family: string | null; model: string | null; effort: string | null };
const setRecord = (w: { id: string }, r: Partial<Record3>) =>
  db.worker.update({ where: { id: w.id }, data: { lastUsedFamily: r.family ?? null, lastUsedModel: r.model ?? null, lastUsedEffort: (r.effort ?? null) as never } });
const recordOf = async (w: { id: string }): Promise<Record3> => {
  const r = await db.worker.findUniqueOrThrow({ where: { id: w.id } }) as any;
  return { family: r.lastUsedFamily, model: r.lastUsedModel, effort: r.lastUsedEffort };
};
const starts = (w: { id: string }) => db.hostOperation.findMany({ where: { workerId: w.id, type: 'worker.start' }, orderBy: { issuedAt: 'asc' } });
const startArgs = async (w: { id: string }) => (await starts(w)).map((o) => o.args as Record<string, string>);
const match = () => matchQueuedTasks(db, new Date(), { appId: app.id });
const assigneeOf = async (id: string) => (await db.agentTask.findUniqueOrThrow({ where: { id }, select: { assigneeWorkerId: true } })).assigneeWorkerId;

/** A queued task for a builder (Sam's role) or, with `role`, another role; `runSettings` and `requirements` as given. */
const queue = (runSettings: Record<string, unknown> | null, requirements: Record<string, unknown> = {}, role = 'builder') =>
  M.createAgentTask({}, { input: { appRef: app.id, title: 'Build', requirements: { role, ...requirements }, ...(runSettings ? { runSettings } : {}) } }, ctx(admin.id));
/** A task assigned by hand to `w`. */
const assignTo = (w: { id: string }, runSettings: Record<string, unknown> | null = null) =>
  M.createAgentTask({}, { input: { appRef: app.id, title: 'Build', assignee: { worker: w.id }, ...(runSettings ? { runSettings } : {}) } }, ctx(admin.id));

/** The host collects its operations and the holder binds with the grant, sending NO family, model or effort. */
async function bindFromStart(w: { id: string }, extra: Record<string, unknown> = {}) {
  const [op] = await starts(w);
  const got = (await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1)) as Array<{ id: string; launchGrant: string | null }>).find((o) => o.id === op!.id);
  return M.startSession({}, { input: { id: generateId(), tool: 'claude-code', launchGrant: got!.launchGrant, ...extra } }, ctx(bo.id));
}
/** Bo binds `w` by name, with no host involved. */
const bind = (w: { id: string }, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), appRef: app.id, workerRef: w.id, tool: 'claude-code', ...extra } }, ctx(bo.id));
const rosterRow = async (w: { id: string }) =>
  ((await Q.teamRoster({}, { appRef: app.id }, ctx(admin.id))).workers as any[]).find((r) => r.workerId === w.id);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'S14', urn: `s14-4291-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { id: generateId(), githubId: 42_910_000 + k * 1000 + (n % 1000), githubUsername: `s14-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  admin = await u(1, 'admin');
  bo = await u(2, 'bo');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  longAgent = (await M.createAgent({}, { orgRef: org.id, name: 'Coordinator' }, ctx(admin.id))).id;
  shortAgent = (await M.createAgent({}, { orgRef: org.id, name: 'Builder', lifecycle: 'SHORT_LIVED' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: bo.id, role: 'member' } });
  const w = (agentId: string, name: string, role: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name, slug: name.toLowerCase(), role, heldByUserId: bo.id, heldAt: new Date() }, select: { id: true } });
  kit = await w(longAgent, 'Kit', 'coordinator');
  sam = await w(shortAgent, 'Sam', 'builder');
  orca1 = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd', label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, orca1.id, 'orca1');
  await M.grantAppKeyScope({}, { id: orca1.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 600, workers: [
    { worker: kit.id, family: 'claude', worktrees: ['hadron-server/kit'] },
    { worker: sam.id, family: 'claude', worktrees: ['hadron-server/sam'] },
  ] } }, keyCtx(orca1));
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

type Lifecycle = 'LONG_LIVED' | 'SHORT_LIVED';
const setOwn = (w: { id: string }, lifecycleOverride: Lifecycle | null) => db.worker.update({ where: { id: w.id }, data: { lifecycleOverride } });

describe('the matcher judges an unbound worker by its effective lifecycle', () => {
  it('the pass view: Kit (LONG_LIVED Agent) short-lived by its own lifecycle is one a launch sets up; Sam (SHORT_LIVED Agent) long-lived by its own is not', async () => {
    await setOwn(kit, 'SHORT_LIVED');
    await setOwn(sam, 'LONG_LIVED');
    const states = await loadWorkerWorkStates(db, app.id, new Date(), { bySession: true });
    const [k, s] = [states.find((w) => w.id === kit.id)!, states.find((w) => w.id === sam.id)!];
    expect({ kit: k.launchSets, sam: s.launchSets }).toEqual({ kit: true, sam: false });
  });

  it('Kit, short-lived by its own lifecycle, record codex, familyIn [claude]: matched when the task overrides the family to claude, and started as claude', async () => {
    await setOwn(kit, 'SHORT_LIVED');
    await setRecord(kit, { family: 'codex', model: 'gpt-6.1', effort: null });
    const t = await queue({ family: 'claude' }, { familyIn: ['claude'] }, 'coordinator');
    await match();
    expect(await assigneeOf(t.id), 'the override was not read: Kit was judged on its record as a long-lived worker').toBe(kit.id);
    expect((await startArgs(kit))[0]).toMatchObject({ family: 'claude', taskId: t.id });
  });

  it('Sam, long-lived by its own lifecycle, record codex: judged on its record whatever the task overrides, so not matched to familyIn [claude]', async () => {
    await setOwn(sam, 'LONG_LIVED');
    await setRecord(sam, { family: 'codex', model: 'gpt-6.1', effort: null });
    const t = await queue({ family: 'claude' }, { familyIn: ['claude'] });
    await match();
    expect(await assigneeOf(t.id), 'the Agent\'s SHORT_LIVED decided although Sam is long-lived by its own lifecycle').toBeNull();
  });
});

describe('the start\'s run settings follow the effective lifecycle', () => {
  it('a task assigned by hand to Kit, short-lived by its own lifecycle: the start carries the task\'s model, not Kit\'s record', async () => {
    await setOwn(kit, 'SHORT_LIVED');
    await setRecord(kit, { family: 'codex', model: 'gpt-6.1', effort: 'LOW' });
    const t = await assignTo(kit, { model: 'claude-opus-5-5', effort: 'HIGH' });
    const [args] = await startArgs(kit);
    expect(args).toMatchObject({ family: 'claude', model: 'claude-opus-5-5', effort: 'HIGH', taskId: t.id });
  });

  it('a task assigned by hand to Sam, long-lived by its own lifecycle: the start carries Sam\'s record, not the task\'s settings', async () => {
    await setOwn(sam, 'LONG_LIVED');
    await setRecord(sam, { family: 'codex', model: 'gpt-6.1', effort: 'LOW' });
    const t = await assignTo(sam, { model: 'claude-opus-5-5', effort: 'HIGH' });
    const [args] = await startArgs(sam);
    expect(args, 'the task\'s settings were applied to a worker long-lived by its own lifecycle').toMatchObject({ family: 'codex', model: 'gpt-6.1', effort: 'LOW', taskId: t.id });
  });
});

describe('the start\'s lifecycle argument and the desired-running start (server host setup, a launcher profile)', () => {
  beforeEach(async () => {
    await M.assignHostWorker({}, { input: { appRef: app.id, hostId: 'orca1', worker: 'Kit', workdir: 'hadron-server/kit', family: 'claude', accountProfile: 'worker' } }, ctx(admin.id));
    await M.assignHostWorker({}, { input: { appRef: app.id, hostId: 'orca1', worker: 'Sam', workdir: 'hadron-server/sam', family: 'claude', accountProfile: 'worker' } }, ctx(admin.id));
    await M.setHostSetupSource({}, { appRef: app.id, source: 'server' }, ctx(admin.id));
    await M.setAppSweepMode({}, { appRef: app.id, mode: 'APPLY' }, ctx(admin.id));
  });

  it('Sam (SHORT_LIVED Agent) long-lived by its own lifecycle is started with no task, and its start says LONG_LIVED; Kit short-lived by its own is not started', async () => {
    await setOwn(sam, 'LONG_LIVED');
    await setOwn(kit, 'SHORT_LIVED');
    await startDesiredWorkers(db, new Date());
    const [samArgs] = await startArgs(sam);
    expect(samArgs, 'Sam was not started: its own LONG_LIVED was not read').toMatchObject({ lifecycle: 'LONG_LIVED', accountProfile: 'worker' });
    expect(await starts(kit)).toEqual([]);
  });

  it('a task assigned to Kit, short-lived by its own lifecycle: its start says SHORT_LIVED', async () => {
    await setOwn(kit, 'SHORT_LIVED');
    const t = await assignTo(kit);
    const [args] = await startArgs(kit);
    expect(args).toMatchObject({ lifecycle: 'SHORT_LIVED', taskId: t.id });
  });

  it('control: no own lifecycle, the start says the Agent\'s', async () => {
    await startDesiredWorkers(db, new Date());
    expect((await startArgs(kit))[0]).toMatchObject({ lifecycle: 'LONG_LIVED' });
    expect(await starts(sam)).toEqual([]);
  });
});
