/**
 * #7032 (cor:agt:070:07, "every call counts as a use, refused calls included"): `cloneAgentTask` judged its source before
 * any recorded door, so a host key's refused clone left no row. A key is never admitted to a task write (the actor needs a
 * user), so every host-key clone ends at the source's not-found answer; each pin: exactly one `task_write` row carrying
 * that code, no count, nothing created, and the answer to the caller unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomInt } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

/** The three doors this file calls, typed by what the pins read (the resolver map itself is untyped). */
type Door = (parent: unknown, args: Record<string, unknown>, ctx: Context) => Promise<{ id: string }>;
const M = resolvers.Mutation as unknown as Record<'cloneAgentTask' | 'createAgentTask' | 'grantAppKeyScope', Door>;

let org: { id: string; urn: string };
let app: { id: string };
let manager: { id: string };
let hostKey: { id: string };
let plainKey: { id: string };
let taskId: string;

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const personCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId } });

beforeEach(async () => {
  await cleanDb(db);
  const n = randomInt(1, 1_000_000);
  org = await db.organization.create({ data: { name: 'Fin', urn: `fin7032-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 59 * 1_000_000 + n, githubUsername: `fin-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  hostKey = await mkKey(app.id, 'orca1');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, personCtx());
  taskId = (await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, personCtx())).id;
  await db.hostKeyUse.deleteMany({});
});

const oneRow = async (code: string) => expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode, r.count])).toEqual([['task_write', code, null]]);
const taskCount = () => db.agentTask.count({ where: { appId: app.id } });

describe('#7032 a host key refused on cloneAgentTask leaves one task_write use row', () => {
  it('a task of its own App: refused TASK_NOT_FOUND, one row, nothing created', async () => {
    const before = await taskCount();
    await expect(M.cloneAgentTask({}, { taskRef: taskId }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    await oneRow('TASK_NOT_FOUND');
    expect(await taskCount()).toBe(before);
  });

  // The refusal comes from the source's gate, before `input` is read: no override reaches a gate of its own, so these
  // inputs end at the same TASK_NOT_FOUND and the same single row as a call with none (pinned so a change that reads
  // the input first, and refuses with another code, shows here).
  it.each([
    ['a title', { title: 'Copy' }],
    ['end conditions', { endConditions: ['PR_MERGED'] }],
    ['a parent', { parentTaskRef: generateId() }],
  ])('an input naming %s: the same refusal, one row, nothing created', async (_name, input) => {
    const before = await taskCount();
    await expect(M.cloneAgentTask({}, { taskRef: taskId, input }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    await oneRow('TASK_NOT_FOUND');
    expect(await taskCount()).toBe(before);
  });

  it('an unknown task: the same answer, one row', async () => {
    await expect(M.cloneAgentTask({}, { taskRef: generateId() }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    await oneRow('TASK_NOT_FOUND');
  });

  it("a task of another App: the same answer, one row, on the calling key's own ledger", async () => {
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    const foreign = (await M.createAgentTask({}, { input: { appRef: other.id, title: 'F', closeSessionWhenDone: false } }, personCtx())).id;
    await expect(M.cloneAgentTask({}, { taskRef: foreign }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    await oneRow('TASK_NOT_FOUND');
  });

  it('the reserved AT0 project: refused as not found, one row', async () => {
    const at0 = await db.agentTask.findFirstOrThrow({ where: { appId: app.id, handle: 'AT0' }, select: { id: true } });
    await expect(M.cloneAgentTask({}, { taskRef: at0.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    await oneRow('TASK_NOT_FOUND');
  });

  it('a key that never held host:operate: the same answer, nothing recorded', async () => {
    await expect(M.cloneAgentTask({}, { taskRef: taskId }, keyCtx(plainKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('a person clones the task: a task is created, nothing is recorded', async () => {
    const before = await taskCount();
    const clone = await M.cloneAgentTask({}, { taskRef: taskId }, personCtx());
    expect(clone.id).not.toBe(taskId);
    expect(await taskCount()).toBe(before + 1);
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
