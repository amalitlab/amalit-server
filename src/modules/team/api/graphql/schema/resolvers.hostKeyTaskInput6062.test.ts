/**
 * #6062 (cor:agt:070:07, "every call counts as a use, refused calls included"; same class as #6062): `setAgentTaskPriority`
 * and `handBackAgentTask` judge their input before `mutateTask`, where a host key's task-write refusals are recorded, so a
 * host key refused for its input left no row. Each pin: exactly one `task_write` row carrying the call's own code, no
 * count, and the task unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { TASK_HAND_BACK_TEXT_MAX } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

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
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Fin', urn: `fin6062-${n}.example` }, select: { id: true, urn: true } });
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

const PRIORITY_BAD: Array<[string, unknown]> = [['zero', 0], ['six', 6], ['a fraction', 1.5]];
const HAND_BACK_BAD: Array<[string, { code: unknown; text?: string }]> = [
  ['an unknown code', { code: 'NOPE' }],
  ['a lower-case code', { code: 'cannot_do' }],
  ['a missing code', { code: undefined }],
  ['text over the limit', { code: 'CANNOT_DO', text: 'x'.repeat(TASK_HAND_BACK_TEXT_MAX + 1) }],
];
const oneRow = async (code: string) => expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode, r.count])).toEqual([['task_write', code, null]]);
const unchanged = async () =>
  expect(await db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true, priority: true } })).toEqual({ status: 'pending', priority: 1 });

describe('#6062 a host key refused for its input leaves one task_write use row', () => {
  for (const [name, priority] of PRIORITY_BAD) {
    it(`setAgentTaskPriority: ${name}`, async () => {
      await expect(M.setAgentTaskPriority({}, { taskRef: taskId, priority }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await oneRow('BAD_USER_INPUT');
      await unchanged();
    });
  }
  for (const [name, reason] of HAND_BACK_BAD) {
    it(`handBackAgentTask: ${name}`, async () => {
      await expect(M.handBackAgentTask({}, { taskRef: taskId, reason }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await oneRow('BAD_USER_INPUT');
      await unchanged();
    });
  }

  for (const [name, reason] of HAND_BACK_BAD) {
    it(`rejectAgentTask: ${name}`, async () => {
      await expect(M.rejectAgentTask({}, { taskRef: taskId, reason }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await oneRow('BAD_USER_INPUT');
      await unchanged();
    });
  }

  it('rejectAgentTask: valid input reaches the task write and records one refusal', async () => {
    await expect(M.rejectAgentTask({}, { taskRef: taskId, reason: { code: 'CANNOT_DO' } }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['task_write', 'TASK_NOT_FOUND']]);
  });

  it('setAgentTaskPriority: a valid input is still refused once, by the task write itself (one row, not two)', async () => {
    await expect(M.setAgentTaskPriority({}, { taskRef: taskId, priority: 2 }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['task_write', 'TASK_NOT_FOUND']]);
  });

  it('handBackAgentTask: a valid input is still refused once, by the task write itself (one row, not two)', async () => {
    await expect(M.handBackAgentTask({}, { taskRef: taskId, reason: { code: 'CANNOT_DO' } }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['task_write', 'TASK_NOT_FOUND']]);
  });

  it('a key that never held host:operate records nothing, and neither does a person', async () => {
    await expect(M.setAgentTaskPriority({}, { taskRef: taskId, priority: 0 }, keyCtx(plainKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.setAgentTaskPriority({}, { taskRef: taskId, priority: 0 }, personCtx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.handBackAgentTask({}, { taskRef: taskId, reason: { code: 'NOPE' } }, keyCtx(plainKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.handBackAgentTask({}, { taskRef: taskId, reason: { code: 'NOPE' } }, personCtx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
