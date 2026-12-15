/**
 * #6367 (cor:agt:070:01, :04, :07; cor:api:120:04): `hostWorkerView(appRef, limit, offset)`, the one read of which host runs
 * which worker, joining what `hostSetup` (placements), `hostRegistrations` (registrations, liveness) and `agentTeamHosts`
 * (hosts) each hold apart. One row per worker of the App, placed on a host or listed by any registration (live, lapsed,
 * lost or removed), with the placed hosts and the registered-only hosts, each with `live` and the STORED `lostAt`.
 *
 * Red on main: the query does not exist. Each case below is one acceptance line of the issue (the number is in its name).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { parse, type FieldDefinitionNode, type ObjectTypeDefinitionNode } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureAgentTeamHost, joinHostForKey } from '../../../test/agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { sweepLostHosts } from '../../../lib/agentTasks/hosts.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let manager: { id: string };
let outsider: { id: string };
let agent: { id: string };
let app: { id: string; urn: string };
let kit: { id: string };
let ada: { id: string };
const keys = new Map<string, { id: string }>();

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id): Context => ({ db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const managerCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
const outsiderCtx = (): Context => ({ db, userId: outsider.id, roles: ['READER'] }) as Context;

const mkWorker = (name: string, extra: Record<string, unknown> = {}, appId = app.id) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name, slug: `${name.toLowerCase()}-${generateId().slice(-6)}`, ...extra }, select: { id: true } });

/** A host: joined to the App, with a key holding host:operate for it. */
async function mkHost(hostId: string) {
  const k = await mkKey(app.id, hostId);
  await joinHostForKey(db, k.id, hostId);
  await M.grantAppKeyScope({}, { id: k.id, scope: 'host:operate', hostId }, managerCtx());
  keys.set(hostId, k);
  return k;
}
const host = (hostId: string) => keys.get(hostId)!;
const register = (hostId: string, workers: { id: string }[], label = `Host ${hostId}`) =>
  M.registerHost({}, { input: { appRef: app.id, label, pollIntervalSeconds: 600, workers: workers.map((w) => ({ worker: w.id, family: 'claude', worktrees: [`wt-${hostId}`] })) } }, keyCtx(host(hostId)));
const place = (hostId: string, w: { id: string }) =>
  M.assignHostWorker({}, { input: { appRef: app.id, hostId, worker: w.id, workdir: `wt-${hostId}`, family: 'claude' } }, managerCtx());
const lapse = (hostId: string) =>
  db.hostRegistration.updateMany({ where: { appId: app.id, hostId }, data: { refreshedAt: new Date(Date.now() - 3 * 86_400_000) } });
const stored = (hostId: string) => db.hostRegistration.findFirstOrThrow({ where: { appId: app.id, hostId } });
const view = (ctx: Context, a: { limit?: number | null; offset?: number | null } = {}) => Q.hostWorkerView({}, { appRef: app.id, ...a }, ctx);
const row = (page: { items: any[] }, w: { id: string }) => page.items.find((i) => i.workerId === w.id);
/** host_key_uses is append-only (a trigger refuses a delete), so each test reads the rows after its own mark. */
const marks = new Map<string, number>();
const markUses = async () => { for (const [hostId, k] of keys) marks.set(hostId, await db.hostKeyUse.count({ where: { appKeyId: k.id } })); };
const uses = async (hostId: string) =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: host(hostId).id }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] }))
    .slice(marks.get(hostId) ?? 0).map((r) => [r.action, r.count, r.refusedCode]);

beforeEach(async () => {
  await cleanDb(db);
  keys.clear();
  marks.clear();
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'View', urn: `view6367-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 63 * 1_000_000 + n, githubUsername: `v6367-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  outsider = await db.user.create({ data: { githubId: 64 * 1_000_000 + n, githubUsername: `v6367-out-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, managerCtx());
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  kit = await mkWorker('Kit');
  ada = await mkWorker('Ada');
  await mkHost('orca1');
  await mkHost('orca2');
  await markUses();
});

describe('#6367 acceptance 1: a worker placed on one live host', () => {
  it('is one row: the placed host with its workdir, family, live: true and lostAt: null', async () => {
    await register('orca1', [kit]);
    await place('orca1', kit);
    const page = await view(managerCtx());
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    const r = row(page, kit);
    expect(r).toMatchObject({ workerId: kit.id, workerName: 'Kit', placedHostsTotal: 1, placedHostsTruncated: false, registeredOnlyTotal: 0, registeredOnlyTruncated: false, registeredOnly: [] });
    expect(r.placedHosts).toHaveLength(1);
    expect(r.placedHosts[0]).toMatchObject({ hostId: 'orca1', label: 'Host orca1', workdir: 'wt-orca1', family: 'claude', live: true, lostAt: null });
    expect(r.placedHosts[0].refreshedAt).toEqual((await stored('orca1')).refreshedAt);
  });

  it('placed on a host that never registered: live false, refreshedAt null, lostAt null', async () => {
    await place('orca2', kit);
    const r = row(await view(managerCtx()), kit);
    expect(r.placedHosts[0]).toMatchObject({ hostId: 'orca2', workdir: 'wt-orca2', live: false, refreshedAt: null, lostAt: null });
  });
});

describe('#6367 acceptance 2: lapse, the sweep, a refresh and removal', () => {
  it('a lapsed host reads live: false with lostAt null until the sweep stamps it; the stamp is returned as stored; a refresh clears it', async () => {
    await register('orca1', [kit]);
    await place('orca1', kit);
    await lapse('orca1');
    expect(row(await view(managerCtx()), kit).placedHosts[0]).toMatchObject({ live: false, lostAt: null });

    expect(await sweepLostHosts(db, new Date())).toBe(1);
    const stamp = (await stored('orca1')).lostAt;
    expect(stamp).toBeInstanceOf(Date);
    const swept = row(await view(managerCtx()), kit).placedHosts[0];
    expect(swept.live).toBe(false);
    expect(swept.lostAt).toEqual(stamp);

    await register('orca1', [kit]);
    expect(row(await view(managerCtx()), kit).placedHosts[0]).toMatchObject({ live: true, lostAt: null });
  });

  it('a removed host has no placement left and reads, as registeredOnly, live: false with its removal stamp', async () => {
    await register('orca1', [kit]);
    await place('orca1', kit);
    await register('orca2', [kit]);
    await place('orca2', kit);
    expect(await M.removeAgentTeamHost({}, { input: { appRef: app.id, hostId: 'orca2', force: true } }, managerCtx())).toBe(true);
    const stamp = (await stored('orca2')).lostAt;
    expect(stamp).toBeInstanceOf(Date);
    const r = row(await view(managerCtx()), kit);
    expect(r.placedHosts.map((h: { hostId: string }) => h.hostId)).toEqual(['orca1']);
    expect(r.registeredOnly).toHaveLength(1);
    expect(r.registeredOnly[0]).toMatchObject({ hostId: 'orca2', live: false });
    expect(r.registeredOnly[0].lostAt).toEqual(stamp);
  });

  it('under HOST, a lapsed host with no placement still shows, as registeredOnly, so a lost host is visible', async () => {
    await register('orca2', [ada]);
    await lapse('orca2');
    await sweepLostHosts(db, new Date());
    const stamp = (await stored('orca2')).lostAt;
    const r = row(await view(managerCtx()), ada);
    expect(r.placedHosts).toEqual([]);
    expect(r.registeredOnly).toHaveLength(1);
    expect(r.registeredOnly[0]).toMatchObject({ hostId: 'orca2', label: 'Host orca2', family: 'claude', live: false });
    expect(r.registeredOnly[0].lostAt).toEqual(stamp);
  });
});

describe('#6367 acceptance 3 and 4: two placements, and a host that lists a worker nobody placed', () => {
  it('a worker placed on two hosts is one row with two placed hosts, each with its own liveness, in hostId order', async () => {
    await register('orca1', [kit]);
    await register('orca2', [kit]);
    await place('orca2', kit);
    await place('orca1', kit);
    await lapse('orca2');
    const page = await view(managerCtx());
    expect(page.items.filter((i: { workerId: string }) => i.workerId === kit.id)).toHaveLength(1);
    expect(row(page, kit).placedHosts.map((h: any) => [h.hostId, h.live])).toEqual([['orca1', true], ['orca2', false]]);
    expect(row(page, kit)).toMatchObject({ placedHostsTotal: 2, registeredOnlyTotal: 0 });
  });

  it('a host listing a worker that was never placed there appears as registeredOnly, live', async () => {
    await register('orca1', [kit]);
    await place('orca1', kit);
    await register('orca2', [kit]);
    const r = row(await view(managerCtx()), kit);
    expect(r.placedHosts.map((h: { hostId: string }) => h.hostId)).toEqual(['orca1']);
    expect(r.registeredOnly.map((h: any) => [h.hostId, h.live, h.lostAt])).toEqual([['orca2', true, null]]);
    expect(r).toMatchObject({ placedHostsTotal: 1, registeredOnlyTotal: 1 });
  });

  it('a worker neither placed nor listed has no row', async () => {
    await register('orca1', [kit]);
    expect(row(await view(managerCtx()), ada)).toBeUndefined();
  });
});

describe('#6367 acceptance 5: retired and foreign workers', () => {
  it('a retired worker is absent, placed or listed; a worker of another App never appears', async () => {
    const gone = await mkWorker('Gone');
    await register('orca1', [kit, gone]);
    await place('orca1', gone);
    await db.worker.update({ where: { id: gone.id }, data: { retiredAt: new Date() } });

    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    const foreign = await mkWorker('Foreign', {}, other.id);
    const otherKey = await mkKey(other.id, 'otherhost');
    await ensureAgentTeamHost(db, other.id, 'otherhost');
    await M.grantAppKeyScope({}, { id: otherKey.id, scope: 'host:operate', hostId: 'otherhost' }, managerCtx());
    await M.registerHost({}, { input: { appRef: other.id, label: 'Other host', pollIntervalSeconds: 600, workers: [{ worker: foreign.id, family: 'claude', worktrees: ['wt'] }] } }, keyCtx(otherKey, other.id));

    const page = await view(managerCtx());
    expect(page.items.map((i: { workerId: string }) => i.workerId)).toEqual([kit.id]);
    expect(page.total).toBe(1);
  });
});

describe('#6367 acceptance 6: paging and the bound on the two host lists', () => {
  it('the total is exact; limit 0 is the count only; 201 is served as 200; the order is workerId; offset pages', async () => {
    const ws = await Promise.all(['A', 'B', 'C'].map((n) => mkWorker(`W${n}`)));
    for (const w of ws) await place('orca1', w);
    const ids = ws.map((w) => w.id).sort();
    const all = await view(managerCtx());
    expect(all.total).toBe(3);
    expect(all.hasMore).toBe(false);
    expect(all.items.map((i: { workerId: string }) => i.workerId)).toEqual(ids);
    const none = await view(managerCtx(), { limit: 0 });
    expect(none).toMatchObject({ items: [], total: 3, hasMore: true });
    const second = await view(managerCtx(), { limit: 1, offset: 1 });
    expect(second.items.map((i: { workerId: string }) => i.workerId)).toEqual([ids[1]]);
    expect(second).toMatchObject({ total: 3, hasMore: true });

    const many = Array.from({ length: 198 }, (_, i) => ({ id: generateId(), appId: app.id, agentId: agent.id, name: `M${i}`, slug: `m${i}-${generateId().slice(-6)}`, ...WORKER_SIGNATURE_DEFAULTS }));
    await db.worker.createMany({ data: many });
    await db.hostWorkerAssignment.createMany({ data: many.map((w) => ({ id: generateId(), appId: app.id, hostId: 'orca1', workerId: w.id, workdir: 'wt', family: 'claude', createdByUserId: manager.id })) });
    const big = await view(managerCtx(), { limit: 201 });
    expect(big.items).toHaveLength(200);
    expect(big.total).toBe(201);
    expect(big.hasMore).toBe(true);
  });

  it('a worker with 51 placed hosts returns 50, in hostId order, with the real total and truncated: true', async () => {
    const hostIds = Array.from({ length: 51 }, (_, i) => `h${String(i + 1).padStart(2, '0')}`);
    await db.hostWorkerAssignment.createMany({ data: hostIds.map((hostId) => ({ id: generateId(), appId: app.id, hostId, workerId: kit.id, workdir: 'wt', family: 'claude', createdByUserId: manager.id })) });
    const r = row(await view(managerCtx()), kit);
    expect(r.placedHosts).toHaveLength(50);
    expect(r.placedHosts.map((h: { hostId: string }) => h.hostId)).toEqual(hostIds.slice(0, 50));
    expect(r).toMatchObject({ placedHostsTotal: 51, placedHostsTruncated: true, registeredOnlyTotal: 0, registeredOnlyTruncated: false });
  });

  it('a worker listed by 51 hosts with no placement returns 50 registeredOnly, the real total and truncated: true', async () => {
    const hostIds = Array.from({ length: 51 }, (_, i) => `r${String(i + 1).padStart(2, '0')}`);
    const regs = hostIds.map((hostId) => ({ id: generateId(), appId: app.id, hostId, label: hostId, pollIntervalSeconds: 600, refreshedAt: new Date() }));
    await db.hostRegistration.createMany({ data: regs });
    await db.hostRegistrationWorker.createMany({ data: regs.map((r) => ({ registrationId: r.id, workerId: kit.id, family: 'claude', worktrees: ['wt'] })) });
    const r = row(await view(managerCtx()), kit);
    expect(r.registeredOnly).toHaveLength(50);
    expect(r.registeredOnly.map((h: { hostId: string }) => h.hostId)).toEqual(hostIds.slice(0, 50));
    expect(r).toMatchObject({ registeredOnlyTotal: 51, registeredOnlyTruncated: true, placedHostsTotal: 0, placedHostsTruncated: false });
  });

  it('exactly 50 is not truncated', async () => {
    const hostIds = Array.from({ length: 50 }, (_, i) => `h${String(i + 1).padStart(2, '0')}`);
    await db.hostWorkerAssignment.createMany({ data: hostIds.map((hostId) => ({ id: generateId(), appId: app.id, hostId, workerId: kit.id, workdir: 'wt', family: 'claude', createdByUserId: manager.id })) });
    expect(row(await view(managerCtx()), kit)).toMatchObject({ placedHostsTotal: 50, placedHostsTruncated: false });
  });
});

describe('#6367 acceptance 7: who reads, what a host key sees, and what is recorded', () => {
  beforeEach(async () => {
    await register('orca1', [kit]);
    await register('orca2', [kit, ada]);
    await place('orca1', kit);
    await place('orca2', kit);
    await place('orca2', ada);
    await markUses();
  });

  it('a caller who may not read the App is refused exactly as hostRegistrations refuses them', async () => {
    const refusedRegistrations = await Q.hostRegistrations({}, { appRef: app.id }, outsiderCtx()).then(() => null, (e: any) => e);
    expect(refusedRegistrations?.extensions?.code).toBeTruthy();
    await expect(view(outsiderCtx())).rejects.toMatchObject({ message: refusedRegistrations.message, extensions: { code: refusedRegistrations.extensions.code } });
  });

  it('the App\'s own key that never held host:operate reads every host, and nothing is recorded for it as a host key', async () => {
    const plain = await mkKey(app.id, 'plain');
    const page = await view(keyCtx(plain));
    expect(page.total).toBe(2);
    expect(row(page, kit).placedHosts.map((h: { hostId: string }) => h.hostId)).toEqual(['orca1', 'orca2']);
    expect(await db.hostKeyUse.count({ where: { appKeyId: plain.id } })).toBe(0);
  });

  it('a host key sees only its own host: the rows naming it, and a worker\'s other hosts are not shown', async () => {
    const page = await view(keyCtx(host('orca1')));
    expect(page.total).toBe(1);
    expect(page.items.map((i: { workerId: string }) => i.workerId)).toEqual([kit.id]);
    const r = row(page, kit);
    expect(r.placedHosts.map((h: { hostId: string }) => h.hostId)).toEqual(['orca1']);
    expect(r).toMatchObject({ placedHostsTotal: 1, registeredOnly: [], registeredOnlyTotal: 0 });
    expect(JSON.stringify(page)).not.toContain('orca2');
    expect(JSON.stringify(page)).not.toContain(ada.id);
  });

  it('a host key does not see another host\'s registered-only listing of a worker', async () => {
    await db.hostWorkerAssignment.deleteMany({ where: { appId: app.id, hostId: 'orca2', workerId: kit.id } });
    const r = row(await view(keyCtx(host('orca1'))), kit);
    expect(r.registeredOnly).toEqual([]);
    expect(row(await view(keyCtx(host('orca2'))), kit).registeredOnly.map((h: { hostId: string }) => h.hostId)).toEqual(['orca2']);
  });

  it('the read takes no host argument: the field is (appRef, limit, offset)', () => {
    const doc = parse(typeDefs as string);
    const query = doc.definitions.find((d): d is ObjectTypeDefinitionNode => d.kind === 'ObjectTypeDefinition' && d.name.value === 'Query')!;
    const field = query.fields!.find((f: FieldDefinitionNode) => f.name.value === 'hostWorkerView');
    expect(field?.arguments?.map((a) => a.name.value)).toEqual(['appRef', 'limit', 'offset']);
  });

  it('a host key whose host:operate was revoked is refused FORBIDDEN, and the refused read is recorded once with that code', async () => {
    await M.revokeAppKeyScope({}, { id: host('orca1').id, scope: 'host:operate' }, managerCtx());
    await markUses();
    await expect(view(keyCtx(host('orca1')))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    const recorded = await uses('orca1');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]![0]).toBe('read');
    expect(recorded[0]![2]).toBe('FORBIDDEN');
  });

  it('an admitted host-key read is recorded once, with count the worker rows returned', async () => {
    const page = await view(keyCtx(host('orca2')));
    expect(page.items).toHaveLength(2);
    expect(await uses('orca2')).toEqual([['read', 2, null]]);
    await markUses();
    await view(keyCtx(host('orca2')), { limit: 1 });
    expect(await uses('orca2')).toEqual([['read', 1, null]]);
  });

  it('a person\'s read records no host-key use, and no read writes anything', async () => {
    const snapshot = async () => [
      await db.hostRegistration.findMany({ orderBy: { hostId: 'asc' } }),
      await db.hostWorkerAssignment.count(),
      await db.hostOperation.count(),
      await db.agentTeamEvent.count(),
      await db.hostKeyUse.count(),
    ];
    const before = await snapshot();
    await view(managerCtx());
    await view(keyCtx(await mkKey(app.id, 'plain2')));
    expect(await snapshot()).toEqual(before);
  });

  it('placement refusals and HOST_WORKER_NOT_ASSIGNED under SERVER are unchanged', async () => {
    await M.setHostSetupSource({}, { appRef: app.id, source: 'SERVER' }, managerCtx());
    const out = await M.registerHost({}, { input: { appRef: app.id, label: 'Host orca1', pollIntervalSeconds: 600, workers: [
      { worker: kit.id, family: 'claude', worktrees: ['wt-orca1'] },
      { worker: ada.id, family: 'claude', worktrees: ['wt-orca1'] },
    ] } }, keyCtx(host('orca1')));
    expect(out.refusedWorkers.map((r: { code: string }) => r.code)).toEqual(['HOST_WORKER_NOT_ASSIGNED']);
    await expect(place('nowhere', kit)).rejects.toMatchObject({ extensions: { code: 'HOST_NOT_FOUND' } });
  });
});
