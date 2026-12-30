/**
 * #6211 (hrn:node:hadronmemory.com:specs:cor:agt:050:10 and hrn:node:hadronmemory.com:specs:cor:agt:070:08, "A
 * worker's own lifecycle"; Holger QDU, 2026-12-07) — a worker's own lifecycle (`Worker.lifecycleOverride`): the
 * manage-App write that sets and clears it, its event, and the readers in this fixture's reach (the desired state,
 * the start's run settings and args, the matcher's launch rule). The session end and the agentless end are pinned in
 * team/lib/hostOperations/workerLifecycle6211.test.ts; the due wakes and the ticker refusal in
 * team/lib/tickers/workerLifecycle6211.test.ts.
 *
 * Cast (the #4224 fixture): org admin (manages the App), member (a participant who holds the workers, not a manager),
 * outsider. Ada is cast from a LONG_LIVED Agent; Kit and Zoe from a SHORT_LIVED one. orca1 registers Ada and Kit,
 * orca2 Zoe. The sweep is OBSERVE.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { declareAllStopLanes } from '../../../test/stopLanes.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const F = resolvers as any;

let org: { id: string; urn: string };
let admin: { id: string };
let member: { id: string };
let outsider: { id: string };
let longAgentId: string;
let shortAgentId: string;
let app: { id: string; urn: string };
let ada: { id: string };
let kit: { id: string };
let zoe: { id: string };
let orca1: { id: string };
let orca2: { id: string };
let plainKey: { id: string };
let revokedScopeKey: { id: string };

const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: app.id, appKeyId: k.id, roles: [] }) as Context;

async function refusal(p: Promise<unknown>): Promise<{ message: string; extensions: Record<string, unknown> }> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return { message: (e as GraphQLError).message, extensions: (e as GraphQLError).extensions as Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}
const code = async (p: Promise<unknown>) => (await refusal(p)).extensions.code;

type Row = {
  workerId: string; name: string; lifecycle: string; desired: string | null; reason: string;
  wouldBe: string | null; wouldBeReason: string | null; openSessionId: string | null; family: string; worktrees: string[];
};
const state = (c: Context = ctx(admin.id), hostId = 'orca1') => Q.hostDesiredState({}, { appRef: app.id, hostId }, c) as Promise<{ hostId: string; sweepMode: string; workers: Row[] }>;
const rowOf = async (w: { id: string }, hostId = 'orca1', c: Context = ctx(admin.id)): Promise<Row> => {
  const r = (await state(c, hostId)).workers.find((x) => x.workerId === w.id);
  if (!r) throw new Error('worker not in the answer');
  return r;
};
const verdict = async (w: { id: string }, hostId = 'orca1') => {
  const r = await rowOf(w, hostId);
  return [r.desired, r.reason];
};

const sweep = (mode: string, c: Context = ctx(admin.id)) => M.setAppSweepMode({}, { appRef: app.id, mode }, c);
const leaveAlone = (w: { id: string }, on: boolean, c: Context = ctx(admin.id), reason?: string) =>
  M.setWorkerLeaveAlone({}, { input: { worker: w.id, leaveAlone: on, ...(reason !== undefined ? { reason } : {}) } }, c);
const task = (assignee: { id: string }, status: 'pending' | 'started' | 'finished' | 'cancelled' = 'pending', parentTaskId?: string) =>
  db.agentTask.create({
    data: {
      appId: app.id, title: 'A task', ownerUserId: admin.id, assigneeWorkerId: assignee.id, status, assignedAt: new Date(),
      ...(status !== 'pending' ? { startedAt: new Date() } : {}),
      ...(status === 'finished' ? { finishedAt: new Date(), resultOutcome: 'succeeded' } : {}),
      ...(status === 'cancelled' ? { cancelledAt: new Date() } : {}),
      ...(parentTaskId ? { parentTaskId } : {}),
    },
    select: { id: true },
  });
const stop = (level: 'HALT' | 'PAUSE' | 'PAUSE_DISPATCH', w: { id: string }) =>
  M.setTeamStopSignal({}, { input: { appRef: app.id, level, scope: 'WORKER', worker: w.id } }, ctx(admin.id));
const events = (type: string) => db.agentTeamEvent.findMany({ where: { appId: app.id, type }, orderBy: { createdAt: 'asc' } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'ds', urn: `ds4224-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { id: generateId(), githubId: 42_240_000 + k * 1000 + (n % 1000), githubUsername: `ds-${name}-${n}`, handle: `ds-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  admin = await u(1, 'admin');
  member = await u(2, 'member');
  outsider = await u(3, 'outsider');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  longAgentId = (await M.createAgent({}, { orgRef: org.id, name: 'Coordinator' }, ctx(admin.id))).id;
  shortAgentId = (await M.createAgent({}, { orgRef: org.id, name: 'Builder', lifecycle: 'SHORT_LIVED' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const w = (agentId: string, name: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name, slug: name.toLowerCase(), heldByUserId: member.id, heldAt: new Date() }, select: { id: true } });
  ada = await w(longAgentId, 'Ada');
  kit = await w(shortAgentId, 'Kit');
  zoe = await w(shortAgentId, 'Zoe');
  const mkKey = (label: string) =>
    db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd', label }, select: { id: true } });
  orca1 = await mkKey('orca1');
  orca2 = await mkKey('orca2');
  plainKey = await mkKey('plain');
  revokedScopeKey = await mkKey('revoked-scope');
  await joinHostForKey(db, orca1.id, 'orca1');
  await M.grantAppKeyScope({}, { id: orca1.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
  await joinHostForKey(db, orca2.id, 'orca2');
  await M.grantAppKeyScope({}, { id: orca2.id, scope: 'host:operate', hostId: 'orca2' }, ctx(admin.id));
  await joinHostForKey(db, revokedScopeKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: revokedScopeKey.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
  await M.revokeAppKeyScope({}, { id: revokedScopeKey.id, scope: 'host:operate' }, ctx(admin.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 600, workers: [
    { worker: ada.id, family: 'claude', worktrees: ['hadron-server/ada'] },
    { worker: kit.id, family: 'codex', worktrees: ['hadron-server/kit', 'hadron-cli/kit'] },
  ] } }, keyCtx(orca1));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 2', pollIntervalSeconds: 600, workers: [{ worker: zoe.id, family: 'claude' }] } }, keyCtx(orca2));
  await declareAllStopLanes(db, app.id);
  await sweep('OBSERVE');
});

type Lifecycle = 'LONG_LIVED' | 'SHORT_LIVED';
/** The new write. `lifecycle: null` clears; the key is always sent. */
const setLifecycle = (w: { id: string }, lifecycle: Lifecycle | null, c: Context = ctx(admin.id), instruction?: unknown) =>
  M.setWorkerLifecycle({}, { input: { worker: w.id, lifecycle }, ...(instruction ? { instruction } : {}) }, c);
const ownOf = async (w: { id: string }) => (await db.worker.findUniqueOrThrow({ where: { id: w.id }, select: { lifecycleOverride: true } })).lifecycleOverride;
const hostOps = () => db.hostOperation.count({ where: { appId: app.id } });
const endRequests = () => db.taskSessionEndRequest.count();
const lifecycleEvents = () => events('worker.lifecycle-changed');

describe('#6211 setWorkerLifecycle: the write', () => {
  it('a manager sets Ada (LONG_LIVED Agent) SHORT_LIVED: the answer gives her own and effective lifecycle, and one worker.lifecycle-changed event names the old and new value', async () => {
    const answer = await setLifecycle(ada, 'SHORT_LIVED');
    expect(answer).toEqual({ workerId: ada.id, lifecycleOverride: 'SHORT_LIVED', lifecycle: 'SHORT_LIVED', agentLifecycle: 'LONG_LIVED' });
    expect(await ownOf(ada)).toBe('SHORT_LIVED');
    const [e, ...rest] = await lifecycleEvents();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ subjectWorkerId: ada.id, actorUserId: admin.id, payload: { from: null, to: 'SHORT_LIVED' } });
  });

  it('setting the value it already has writes and records nothing; a change and a clear each record one event; clearing an unset worker records nothing', async () => {
    await setLifecycle(kit, 'LONG_LIVED');
    expect(await setLifecycle(kit, 'LONG_LIVED')).toEqual({ workerId: kit.id, lifecycleOverride: 'LONG_LIVED', lifecycle: 'LONG_LIVED', agentLifecycle: 'SHORT_LIVED' });
    await setLifecycle(kit, 'SHORT_LIVED');
    expect(await setLifecycle(kit, null)).toEqual({ workerId: kit.id, lifecycleOverride: null, lifecycle: 'SHORT_LIVED', agentLifecycle: 'SHORT_LIVED' });
    await setLifecycle(kit, null);
    await setLifecycle(zoe, null);
    expect((await lifecycleEvents()).map((e) => [e.subjectWorkerId, e.payload])).toEqual([
      [kit.id, { from: null, to: 'LONG_LIVED' }],
      [kit.id, { from: 'LONG_LIVED', to: 'SHORT_LIVED' }],
      [kit.id, { from: 'SHORT_LIVED', to: null }],
    ]);
    expect(await ownOf(kit)).toBeNull();
  });

  it('the payload names the values only, never a reason text, and the event names no task', async () => {
    await setLifecycle(ada, 'SHORT_LIVED');
    const [e] = await lifecycleEvents();
    expect(Object.keys(e!.payload as object).sort()).toEqual(['from', 'to']);
    expect(e!.taskId).toBeNull();
  });

  it('neither a set nor a clear ends a session, stops a process or issues a host operation', async () => {
    const ops = await hostOps();
    await setLifecycle(ada, 'SHORT_LIVED');
    await setLifecycle(kit, 'LONG_LIVED');
    await setLifecycle(ada, null);
    await setLifecycle(kit, null);
    expect(await hostOps()).toBe(ops);
    expect(await endRequests()).toBe(0);
  });

  it('lifecycle is required: omitted is BAD_USER_INPUT and writes nothing; a value outside the enum is BAD_USER_INPUT', async () => {
    expect(await code(M.setWorkerLifecycle({}, { input: { worker: ada.id } }, ctx(admin.id)))).toBe('BAD_USER_INPUT');
    expect(await code(setLifecycle(ada, 'FOREVER' as Lifecycle))).toBe('BAD_USER_INPUT');
    expect(await ownOf(ada)).toBeNull();
    expect(await lifecycleEvents()).toEqual([]);
  });
});

describe('#6211 setWorkerLifecycle: who may (the leave-alone gate, actorManagesApp)', () => {
  it('a participant who does not manage the App: WORKER_LIFECYCLE_NOT_PERMITTED, the same shape as leave-alone\'s refusal (the code alone), nothing written', async () => {
    const mine = await refusal(setLifecycle(ada, 'SHORT_LIVED', ctx(member.id)));
    const theirs = await refusal(leaveAlone(ada, true, ctx(member.id)));
    expect(mine.extensions).toEqual({ code: 'WORKER_LIFECYCLE_NOT_PERMITTED' });
    expect(theirs.extensions).toEqual({ code: 'WORKER_LEAVE_ALONE_NOT_PERMITTED' });
    expect(await ownOf(ada)).toBeNull();
    expect(await lifecycleEvents()).toEqual([]);
  });

  it('a caller who is not a participant, and an unknown worker: WORKER_NOT_FOUND, byte-identical to leave-alone\'s answer', async () => {
    const mine = await refusal(setLifecycle(ada, 'SHORT_LIVED', ctx(outsider.id)));
    const theirs = await refusal(leaveAlone(ada, true, ctx(outsider.id)));
    expect(mine).toEqual(theirs);
    expect(mine.extensions.code).toBe('WORKER_NOT_FOUND');
    const unknown = { id: generateId() };
    expect(await refusal(setLifecycle(unknown, 'SHORT_LIVED'))).toEqual(await refusal(leaveAlone(unknown, true)));
    expect(await ownOf(ada)).toBeNull();
  });

  it('a worker of another App, named by id: WORKER_NOT_FOUND, byte-identical to leave-alone\'s answer', async () => {
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    const stranger = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: otherApp.id, agentId: longAgentId, name: 'Stranger', slug: 'stranger', heldByUserId: member.id, heldAt: new Date() },
      select: { id: true },
    });
    const asNamed = (f: (c: Context) => Promise<unknown>) => refusal(f(ctx(admin.id)));
    const mine = await asNamed((c) => M.setWorkerLifecycle({}, { input: { worker: stranger.id, appRef: app.id, lifecycle: 'SHORT_LIVED' } }, c));
    const theirs = await asNamed((c) => M.setWorkerLeaveAlone({}, { input: { worker: stranger.id, appRef: app.id, leaveAlone: true } }, c));
    expect(mine).toEqual(theirs);
    expect(await ownOf(stranger)).toBeNull();
  });

  it('an App key (even the host\'s own) is not a manager: refused, nothing written', async () => {
    expect(await code(setLifecycle(ada, 'SHORT_LIVED', keyCtx(orca1)))).toBeDefined();
    expect(await ownOf(ada)).toBeNull();
  });

  it('a retired worker: WORKER_RETIRED, judged after the permission refusal', async () => {
    await db.worker.update({ where: { id: ada.id }, data: { retiredAt: new Date() } });
    expect(await code(setLifecycle(ada, 'SHORT_LIVED', ctx(member.id)))).toBe('WORKER_LIFECYCLE_NOT_PERMITTED');
    expect(await code(setLifecycle(ada, 'SHORT_LIVED'))).toBe('WORKER_RETIRED');
    expect(await ownOf(ada)).toBeNull();
  });
});

describe('#6211 Worker.lifecycleOverride (working state, masked like leaveAlone)', () => {
  it('reads the worker\'s own lifecycle for a caller who may see its internals, and null for one who may not', async () => {
    await setLifecycle(ada, 'SHORT_LIVED');
    const row = await db.worker.findUniqueOrThrow({ where: { id: ada.id } });
    expect(await F.Worker.lifecycleOverride(row, {}, ctx(admin.id))).toBe('SHORT_LIVED');
    expect(await F.Worker.lifecycleOverride(row, {}, ctx(outsider.id))).toBeNull();
    expect(await F.Worker.leaveAlone(row, {}, ctx(outsider.id)), 'the same mask as leaveAlone').toBeNull();
  });
});

describe('#6211 hostDesiredState: the effective lifecycle', () => {
  it('Kit (SHORT_LIVED Agent) long-lived by its own lifecycle: RUNNING, LONG_LIVED, with no task and with one; the row says LONG_LIVED', async () => {
    await setLifecycle(kit, 'LONG_LIVED');
    expect(await verdict(kit)).toEqual(['RUNNING', 'LONG_LIVED']);
    expect((await rowOf(kit)).lifecycle).toBe('LONG_LIVED');
    await task(kit, 'started');
    expect(await verdict(kit)).toEqual(['RUNNING', 'LONG_LIVED']);
  });

  it('Ada (LONG_LIVED Agent) short-lived by her own lifecycle: STOPPED, NO_OPEN_TASK with no task; RUNNING, HOLDS_TASK with one; the row says SHORT_LIVED', async () => {
    await setLifecycle(ada, 'SHORT_LIVED');
    expect(await verdict(ada)).toEqual(['STOPPED', 'NO_OPEN_TASK']);
    expect((await rowOf(ada)).lifecycle).toBe('SHORT_LIVED');
    await task(ada, 'pending');
    expect(await verdict(ada)).toEqual(['RUNNING', 'HOLDS_TASK']);
  });

  it('with no own lifecycle both Agent values are unchanged', async () => {
    expect(await verdict(ada)).toEqual(['RUNNING', 'LONG_LIVED']);
    expect(await verdict(kit)).toEqual(['STOPPED', 'NO_OPEN_TASK']);
  });

  it('clearing reverts: set then clear gives the verdict of a worker that never had one', async () => {
    const before = await rowOf(kit);
    await setLifecycle(kit, 'LONG_LIVED');
    await setLifecycle(kit, null);
    expect(await rowOf(kit)).toEqual(before);
  });

  it('the own lifecycle never beats retired, halt, pause, team pause, resetting, leave-alone or sweep OFF', async () => {
    await setLifecycle(kit, 'LONG_LIVED');
    await stop('PAUSE', kit);
    expect(await verdict(kit)).toEqual(['STOPPED', 'PAUSED']);
    await stop('HALT', kit);
    expect(await verdict(kit)).toEqual(['STOPPED', 'HALTED']);
    await leaveAlone(kit, true);
    expect(await rowOf(kit)).toMatchObject({ desired: null, reason: 'LEAVE_ALONE', wouldBe: 'STOPPED', wouldBeReason: 'HALTED' });
    await M.setTeamPause({}, { appRef: app.id, paused: true }, ctx(admin.id));
    await sweep('OFF');
    expect(await rowOf(kit)).toMatchObject({ desired: null, reason: 'SWEEP_OFF' });
    // Retired wins over everything below the sweep and the marker.
    await sweep('OBSERVE');
    await leaveAlone(kit, false);
    await db.worker.update({ where: { id: kit.id }, data: { retiredAt: new Date() } });
    expect(await verdict(kit)).toEqual(['STOPPED', 'RETIRED']);
  });

});
