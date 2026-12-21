/**
 * #7498: behavioural pins for the refusals `requireWritable` and `actorManagesApp` make (platform/.../appAccessGate.ts).
 * hrn:node:hadronmemory.com:specs:cor:acl:100:02: an impersonated credential may read but never write.
 *
 * Every test calls the resolver, `inTaskWriteTx` or the gate function DIRECTLY with `ctx.impersonation` set. Through the full
 * GraphQL path the central refusal of an impersonated mutation answers first and these pins would stay green with the line
 * under test deleted; `requireWritable` is the second layer behind that central refusal, not the rule itself, and the central
 * check keeps its own tests. Red first: delete the `if (ctx.impersonation) throw ...` line of `requireWritable`, the
 * `APP_UNINSTALLED` throw, and the matching pins fail. `actorManagesApp` is guarded three deep: its own
 * `if (ctx.impersonation) return false` (and the same line in `admitOnHolderRight`) and the `caller.impersonation` clause of
 * `planManagesApp` behind it. With the real `managesApp` the first layer cannot be seen here: the pin below goes red only when
 * all three are gone, so it guards the outcome. The first layer alone is pinned in
 * platform/api/graphql/schema/actorManagesAppImpersonation7498.test.ts (managesApp stubbed to true); `admitOnHolderRight`'s
 * line is unpinned (amalit-server#7818).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { agentTaskMutations as M, inTaskWriteTx } from './resolvers.agentTask.js';
import { actorManagesApp, loadApp, requireWritable, resolveTaskActor } from '../../../../platform/api/graphql/schema/appAccessGate.js';

let org: any, app: any, owner: any, manager: any, task: any;
const ctx = (userId: string, extra: Record<string, unknown> = {}) => ({ db, userId, roles: ['READER'], ...extra }) as any;
/** A support session scoped to the App's organization, so the impersonated user still participates and the write reaches the gate. */
const impersonating = (userId: string) => ctx(userId, {
  impersonation: { sessionId: generateId(), actorUserId: generateId(), orgId: org.id, expiresAt: new Date(Date.now() + 3_600_000) },
});
const taskRows = () => db.agentTask.count({ where: { appId: app.id } });
const READ_ONLY = { extensions: { code: 'FORBIDDEN' }, message: 'Impersonation sessions are read-only.' };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { name: 'Imp', urn: `imp-${generateId()}.test` } });
  [owner, manager] = await Promise.all(['owner', 'manager'].map((handle) => db.user.create({ data: { handle } })));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Imp', urn: `${org.urn}:imp` } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: manager.id, role: 'owner' } });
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
  it('inTaskWriteTx re-runs the refusal on the transaction client: the write never runs', async () => {
    // The actor resolves under an ordinary session, as it did before the wait; the transaction then runs impersonated.
    const actor = (await resolveTaskActor(ctx(owner.id), (await loadApp(ctx(owner.id), app.id))!))!;
    let ran = false;
    await expect(inTaskWriteTx(impersonating(owner.id), (await loadApp(ctx(owner.id), app.id))!, actor, () => new Error('concealed') as any, async () => { ran = true; }))
      .rejects.toMatchObject(READ_ONLY);
    expect(ran).toBe(false);
  });
});

describe('#7498 requireWritable', () => {
  it('refuses an impersonated context even on a live App', async () => {
    const live = (await loadApp(ctx(owner.id), app.id))!;
    expect(() => requireWritable(impersonating(owner.id), live)).toThrow(READ_ONLY.message);
  });
  it('refuses a task write on an uninstalled App with APP_UNINSTALLED and writes nothing', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const before = await taskRows();
    await expect(M.createAgentTask({}, { input: { appRef: app.id, title: 'Late' } }, ctx(owner.id))).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
    expect(await taskRows()).toBe(before);
    const uninstalled = (await loadApp(ctx(owner.id), app.id))!;
    expect(() => requireWritable(ctx(owner.id), uninstalled)).toThrow(/uninstalled/);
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
});
