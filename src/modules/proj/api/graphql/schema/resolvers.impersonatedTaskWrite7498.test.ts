/**
 * #7498: behavioural pins for the refusals `requireWritable` and `actorManagesApp` make (platform/.../appAccessGate.ts).
 * hrn:node:hadronmemory.com:specs:cor:acl:100:02: an impersonated credential may read but never write.
 *
 * Every test calls the resolver, `inTaskWriteTx` or the gate function DIRECTLY with `ctx.impersonation` set. Through the full
 * GraphQL path the central refusal of an impersonated mutation answers first and these pins would stay green with the line
 * under test deleted; `requireWritable` is the second layer behind that central refusal, not the rule itself, and the central
 * check keeps its own tests. Red first: delete the `if (ctx.impersonation) throw ...` line of `requireWritable`, the
 * `APP_UNINSTALLED` throw, and the matching pins fail. `actorManagesApp` is guarded three deep: its own
 * `if (ctx.impersonation) return false`, the same line in `admitOnHolderRight`, and the `caller.impersonation` clause of
 * `planManagesApp` behind them. With the real `managesApp` the first two cannot be seen here: the `actorManagesApp` pin below
 * goes red only when all three are gone, so it guards the outcome. Each layer has its own pin: the third below
 * (`managesApp` itself), the first two in platform/api/graphql/schema/actorManagesAppImpersonation7498.test.ts, where the
 * layer behind them is stubbed to answer true (#7818).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { agentTaskMutations as M, inTaskWriteTx } from './resolvers.agentTask.js';
import { managesApp } from '../../../../platform/lib/auth/appManagement.js';
import { actorManagesApp, loadApp, requireWritable, resolveTaskActor } from '../../../../platform/api/graphql/schema/appAccessGate.js';

// `owner` is a plain member of the App who owns the task; `manager` is the App's owner-role member (who manages it).
let org: any, app: any, owner: any, manager: any, support: any, task: any;
const ctx = (userId: string, extra: Record<string, unknown> = {}) => ({ db, userId, roles: ['READER'], ...extra }) as any;
/** A support session scoped to the App's organization, so the impersonated user still participates and the write reaches the gate. */
const impersonating = (userId: string) => ctx(userId, {
  impersonation: { sessionId: generateId(), actorUserId: support.id, orgId: org.id, expiresAt: new Date(Date.now() + 3_600_000) },
});
const taskRows = () => db.agentTask.count({ where: { appId: app.id } });
const FORBIDDEN = { extensions: { code: 'FORBIDDEN' } };
const READ_ONLY = { ...FORBIDDEN, message: 'Impersonation sessions are read-only.' };
/** What a synchronous gate throws, so a test can match its code and message. */
const thrownBy = (fn: () => void): unknown => { try { fn(); } catch (e) { return e; } return undefined; };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { name: 'Imp', urn: `imp-${generateId()}.test` } });
  [owner, manager, support] = await Promise.all(['owner', 'manager', 'support'].map((handle) => db.user.create({ data: { handle } })));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Imp', urn: `${org.urn}:imp` } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'member' } });
  // hadron-internal#125: an owner of an org App is a live member of it
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'CONTRIBUTOR' } });
  await db.appMember.create({ data: { appId: app.id, userId: manager.id, role: 'owner' } });
  // A write itself; if it ever failed, every test here would fail on it, so the first one to read is this line's error.
  task = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Own', assignee: { user: owner.id } } }, ctx(owner.id));
});

describe('#7498 an impersonated session writes no task', () => {
  it('createAgentTask refuses FORBIDDEN and writes no row', async () => {
    const before = await taskRows();
    await expect(M.createAgentTask({}, { input: { appRef: app.id, title: 'Impersonated' } }, impersonating(owner.id))).rejects.toMatchObject(READ_ONLY);
    expect(await taskRows()).toBe(before);
  });
  it('startAgentTask refuses FORBIDDEN and leaves the task pending', async () => {
    await expect(M.startAgentTask({}, { taskRef: task.id }, impersonating(owner.id))).rejects.toMatchObject(READ_ONLY);
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: 'pending', startedAt: null });
  });
  // EVERY mutation of the resolver map, with one argument bag that carries what any of them reads. The gate refuses before a
  // mutation judges its arguments' content, but each reads its own names, so the bag carries every shape (and `reason` is a
  // string for the waiting mark, an object for reject and hand-back); a new mutation is pinned by being in the map, and
  // one whose gate comes after its argument checks fails here on that, which is the signal to give it a row of its own.
  const names = Object.keys(M) as (keyof typeof M)[];
  it('the map has the mutations the table expects to find', () => {
    expect(names.length).toBeGreaterThan(20);
    expect(names).toEqual(expect.arrayContaining(['createAgentTask', 'startAgentTask', 'updateAgentTask', 'cancelAgentTask', 'recordAppAction']));
  });
  it.each(names)('%s refuses FORBIDDEN and changes no task', async (name) => {
    const args = { appRef: app.id, taskRef: task.id, blockerTaskRef: task.id, code: 'x', priority: 1, until: null, instruction: null, input: { appRef: app.id, title: 'T' }, tasks: [{ title: 'T' }], reason: { code: 'REFUSED', text: 'x' }, result: { outcome: 'succeeded' }, weight: 1,
      ...(name === 'setAgentTaskWaiting' ? { reason: 'waiting on a gate' } : {}) };
    const snapshot = async () => JSON.stringify(await db.agentTask.findMany({ where: { appId: app.id }, orderBy: { id: 'asc' } }), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    const before = await snapshot();
    await expect((M[name] as any)({}, args, impersonating(owner.id))).rejects.toMatchObject(FORBIDDEN);
    expect(await snapshot()).toBe(before);
  });
  it('inTaskWriteTx re-runs the refusal on the transaction client: the write never runs', async () => {
    // The actor resolves under an ordinary session, as it did before the wait; the transaction then runs impersonated.
    const actor = (await resolveTaskActor(ctx(owner.id), (await loadApp(ctx(owner.id), app.id))!))!;
    let ran = false;
    // The refusal a caller who may not see the App gets: never reached here, the impersonation refusal comes first.
    const concealed = (() => new Error('concealed')) as any;
    const before = await taskRows();
    await expect(inTaskWriteTx(impersonating(owner.id), (await loadApp(ctx(owner.id), app.id))!, actor, concealed, async () => { ran = true; }))
      .rejects.toMatchObject(READ_ONLY);
    expect(ran).toBe(false);
    expect(await taskRows()).toBe(before);
  });
});

describe('#7498 requireWritable', () => {
  it('refuses an impersonated context even on a live App, with the code and the message', async () => {
    const live = (await loadApp(ctx(owner.id), app.id))!;
    expect(thrownBy(() => requireWritable(impersonating(owner.id), live))).toMatchObject(READ_ONLY);
  });
  it('refuses a task write on an uninstalled App with APP_UNINSTALLED and writes nothing', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const before = await taskRows();
    await expect(M.createAgentTask({}, { input: { appRef: app.id, title: 'Late' } }, ctx(owner.id))).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
    expect(await taskRows()).toBe(before);
  });
  it('requireWritable throws APP_UNINSTALLED on the direct call', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const uninstalled = (await loadApp(ctx(owner.id), app.id))!;
    expect(thrownBy(() => requireWritable(ctx(owner.id), uninstalled))).toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
  });
  it('allowUninstalled lets the direct call through', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const uninstalled = (await loadApp(ctx(owner.id), app.id))!;
    expect(() => requireWritable(ctx(owner.id), uninstalled, { allowUninstalled: true })).not.toThrow();
  });
});

describe('#7498 actorManagesApp', () => {
  it('is false for an impersonated caller who would manage the App, true for the same manager unimpersonated', async () => {
    const live = (await loadApp(ctx(manager.id), app.id))!;
    const actor = { kind: 'user', userId: manager.id } as any;
    expect(await actorManagesApp(ctx(manager.id), live, actor, 'manage')).toBe(true);
    expect(await actorManagesApp(impersonating(manager.id), live, actor, 'manage')).toBe(false);
  });
  it('managesApp, the third layer, is false for an impersonated manager on its own', async () => {
    const live = (await loadApp(ctx(manager.id), app.id))!;
    expect(await managesApp(ctx(manager.id), live, 'manage')).toBe(true);
    expect(await managesApp(impersonating(manager.id), live, 'manage')).toBe(false);
  });
});
