/**
 * #6591 (cor:agt:070:07, "every call counts as a use, refused calls included"; same class as #6062): `setAgentTaskWaiting`
 * judged its `reason` and `until` before `mutateTask`, where a host key's task-write refusals are recorded, so a host key
 * refused for that input left no row. Each pin: exactly one `task_write` use row carrying the call's own code, no count,
 * no trace of the supplied reason text, and the task unchanged.
 *
 * An unparseable `until` is refused by the `DateTime` scalar before any resolver runs, so over the wire it never reaches
 * this check; the resolver's own check (a direct call) is the one pinned here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const MARK = 'SECRETREASONTEXT';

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
  org = await db.organization.create({ data: { name: 'Fin', urn: `fin6591-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 61 * 1_000_000 + n, githubUsername: `fin-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  hostKey = await mkKey(app.id, 'orca1');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, personCtx());
  taskId = (await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, personCtx())).id;
  await db.hostKeyUse.deleteMany({});
});

const BAD_INPUT: Array<[string, { reason: string; until?: string }]> = [
  ['a blank reason', { reason: '  ' }],
  ['an empty reason', { reason: '' }],
  ['a reason over the limit', { reason: `${MARK} ${'x'.repeat(5000)}` }],
  ['a reason with a NUL', { reason: `${MARK}\u0000` }],
  ['a reason with a lone surrogate', { reason: `${MARK}\ud800` }],
  ['an unparseable until (a direct call)', { reason: MARK, until: 'not a time' }],
];
const oneRow = async (code: string) => expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode, r.count])).toEqual([['task_write', code, null]]);
const unchanged = async () =>
  expect(await db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true, waitingReason: true, waitingUntil: true } })).toEqual({
    status: 'pending', waitingReason: null, waitingUntil: null,
  });

describe('#6591 a host key refused for its waiting input leaves one task_write use row', () => {
  for (const [name, args] of BAD_INPUT) {
    it(`setAgentTaskWaiting: ${name}`, async () => {
      await expect(M.setAgentTaskWaiting({}, { taskRef: taskId, ...args }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await oneRow('BAD_USER_INPUT');
      await unchanged();
    });
  }

  it('the use row holds none of the supplied reason text', async () => {
    await expect(M.setAgentTaskWaiting({}, { taskRef: taskId, reason: `${MARK}\u0000` }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    const rows = await uses(hostKey.id);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(MARK);
  });

  it('a valid input is still refused once, by the task write itself (one row, not two)', async () => {
    const err = await M.setAgentTaskWaiting({}, { taskRef: taskId, reason: 'waiting on a merge gate' }, keyCtx(hostKey)).then(
      () => null,
      (e: any) => e,
    );
    expect(err).not.toBeNull();
    const code = err.extensions?.code as string;
    expect(code).not.toBe('BAD_USER_INPUT');
    await oneRow(code);
  });

  it('a key that never held host:operate records nothing, and neither does a person', async () => {
    await expect(M.setAgentTaskWaiting({}, { taskRef: taskId, reason: '  ' }, keyCtx(plainKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.setAgentTaskWaiting({}, { taskRef: taskId, reason: '  ' }, personCtx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
