/**
 * #6640 (cor:agt:060:10, V21, V23, V59): a free worker with no family the task allows AVAILABLE is never asked to take it,
 * and is listed with FAMILY_UNAVAILABLE rather than as a lost race (NO_LONGER_FREE).
 *
 * The case needs an UNBOUND worker with an empty last-used record that live hosts can launch as two families: with a
 * recorded family it would run as that one only. Sam is that worker: claude on orca1, codex on orca2.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../agentTeamHost.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let app: { id: string };
let admin: { id: string };
let sam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId();
  const org = await db.organization.create({ data: { name: 'F6640', urn: `f6640-${n}.example` } });
  admin = await db.user.create({ data: { handle: `admin-${n}` } });
  const bo = await db.user.create({ data: { handle: `bo-${n}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Builder', lifecycle: 'SHORT_LIVED' }, ctx(admin.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: bo.id, role: 'member' } });
  sam = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Sam', slug: 'sam', role: 'builder', heldByUserId: bo.id, heldAt: new Date() } });
  for (const [hostId, family] of [['orca1', 'claude'], ['orca2', 'codex']] as const) {
    const key = await db.appKey.create({ data: { appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd', label: hostId } });
    await joinHostForKey(db, key.id, hostId);
    await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId }, ctx(admin.id));
    await M.registerHost({}, { input: { appRef: app.id, label: hostId, pollIntervalSeconds: 600, workers: [{ worker: sam.id, family, worktrees: [`repo/${hostId}`] }] } },
      { workerCredential: null, db, appId: app.id, appKeyId: key.id, roles: [] } as Context);
  }
});

const unavailable = (family: string) => db.modelFamilyAvailability.create({
  data: { appId: app.id, family, state: 'unavailable', reason: 'out-of-tokens', until: new Date(Date.now() + 3600_000), setAt: new Date(), setByUserId: admin.id } });
const task = (requirements: Record<string, unknown> = {}) => ({ title: 'Build', match: true, requirements: { role: 'builder', ...requirements } });
const create = (requirements?: Record<string, unknown>) => M.createAgentTask({}, { input: { appRef: app.id, ...task(requirements) } }, ctx(admin.id));
const skipped = (t: any) => (t.matchSkipped ?? []).map((c: any) => [c.name, c.reasons]);
const preview = (requirements: Record<string, unknown>) =>
  Q.previewAgentTaskMatch({}, { appRef: app.id, tasks: [{ requirements: { role: 'builder', ...requirements } }] }, ctx(admin.id));
const stopSam = () => db.teamStopSignal.create({ data: { id: generateId(), appId: app.id, level: 'pause', scope: 'worker', targetWorkerId: sam.id, setAt: new Date(), setByUserId: admin.id } });

describe('the only allowed family is unavailable and another is not', () => {
  beforeEach(() => unavailable('claude'));

  for (const [name, requirements] of [['familyIn', { familyIn: ['claude'] }], ['familyNotIn', { familyNotIn: ['codex'] }]] as const) {
    it(`${name}: nobody is free, and the worker is listed with FAMILY_UNAVAILABLE alone`, async () => {
      const t = await create(requirements);
      expect(t.assigneeWorkerId ?? null).toBeNull();
      expect(t.matchFailedReason).toBe('NOBODY_FREE');
      expect(skipped(t)).toEqual([['Sam', ['FAMILY_UNAVAILABLE']]]);
    });
  }

  it('the same worker takes a task that allows the available family, as that family', async () => {
    const t = await create({ familyIn: ['codex'] });
    expect(t.assigneeWorkerId).toBe(sam.id);
    const op = await db.hostOperation.findFirstOrThrow({ where: { workerId: sam.id, type: 'worker.start' } });
    expect(op.args).toMatchObject({ family: 'codex' });
  });

  it('a stop signal over that worker does not turn NOBODY_FREE into STOP_SIGNAL: it could not take the task', async () => {
    await stopSam();
    const t = await create({ familyIn: ['claude'] });
    expect(t.matchFailedReason).toBe('NOBODY_FREE');
    expect(skipped(t)).toEqual([['Sam', ['FAMILY_UNAVAILABLE', 'STOP_SIGNAL']]]);
  });

  // A batch answer carries no candidate list (cor:agt:060:10: the list is in the single create's answer only).
  it('a batch fails each task the same way', async () => {
    const made = await M.createAgentTasks({}, { appRef: app.id, tasks: [{ task: task({ familyIn: ['claude'] }) }, { task: task({ familyIn: ['claude'] }) }] }, ctx(admin.id));
    expect(made.map((t: any) => [t.assigneeWorkerId ?? null, t.matchFailedReason])).toEqual(Array(2).fill([null, 'NOBODY_FREE']));
  });

  it('a different-worker batch is refused with the position and NOBODY_FREE, and no list', async () => {
    const call = M.createAgentTasks({}, { appRef: app.id, distinctAssignees: true, tasks: [{ task: task({ familyIn: ['claude'] }) }] }, ctx(admin.id));
    await expect(call).rejects.toMatchObject({ extensions: { code: 'TASK_MATCH_FAILED', position: 1, reason: 'NOBODY_FREE' } });
    await call.catch((e: any) => expect(Object.keys(e.extensions).join()).not.toMatch(/skip|candidate/i));
  });

  it('the preview gives the create\'s reasons and picks nobody', async () => {
    const p = await preview({ familyIn: ['claude'] });
    expect(p.items[0].pick).toBeNull();
    expect(p.items[0].failureReason).toBe('NOBODY_FREE');
    expect(p.items[0].candidates.map((c: any) => [c.name, c.eligible, c.reasons])).toEqual([['Sam', false, ['FAMILY_UNAVAILABLE']]]);
  });
});

it('a task that allows none of the worker\'s families is judged on all of them', async () => {
  await unavailable('claude');
  await unavailable('codex');
  const t = await create({ familyIn: ['glm'] });
  expect(t.matchFailedReason).toBe('REQUIREMENTS_EXCLUDED');
  expect(skipped(t)).toEqual([['Sam', ['FAMILY_UNAVAILABLE', 'FAMILY_EXCLUDED']]]);
});
