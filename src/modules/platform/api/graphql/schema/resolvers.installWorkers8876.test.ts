/**
 * #8876 (#6382 W3, D-2026-12-11-005): an install makes a Worker. Red-first pins for the issue's acceptance (as amended for
 * Vera's Spec FIT) and plan sections 4.1 and 4.2 (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge):
 * the default nameless PLATFORM Worker, uninstall's reconcile, the reinstall's revival (UNINSTALL only, QAGK = a), the stranded
 * mark (QAGL = b), the import marker from the witnesses, WORKER_LAST_OF_INSTALL, ended grants that stay ended
 * (cor:acl:140:03), the MANUAL backfill and its CHECK, and the per-writer install lock (QAFT = b).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveAppInstallation } from '../../../lib/appInstallations.js';
import { installWorkersHooks } from '../../../lib/installWorkers.js';
import { awaitExtendedAdvisoryWaiters } from '../../../../../shared/test/advisoryWaiter.js';
import { publishAgentImport } from '../../../controller/operations/publishAgentImport.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { DB_NOW, dropTestActions, ensureTestAction, insertGrantUnguarded, raw, type World } from '../../../test/grantFixtures3668.js';
import { grantLiveSql } from '../../../lib/grants/live.js';
import { releaseMainAgent } from '../../../test/releaseMainAgent.js';

const M = resolvers.Mutation as any;
let admin: { id: string }, org: { id: string; urn: string }, app: { id: string };
const ctx = (userId = admin.id): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const agent = (name: string): Promise<{ id: string }> =>
  M.createAgent({}, { orgRef: org.id, name, personaRole: name.toLowerCase() }, ctx());
const install = (agentId: string, appId = app.id) => M.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx());
/** #9011: the main Agent is never uninstalled; these tests are about what an uninstall does to Workers, so release it first. */
const uninstall = async (agentId: string) => {
  await releaseMainAgent(db, app.id, agentId);
  return M.uninstallAgentFromApp({}, { appRef: app.id, agentRef: agentId }, ctx());
};
const cast = (agentId: string, name: string) => M.castWorker({}, { appRef: app.id, agentRef: agentId, name }, ctx());
const retire = (workerId: string) => M.retireWorker({}, { workerRef: workerId }, ctx());
const publish = (p: string, c: string) => publishAgentImport(db, { parentAgentId: p, importedAgentId: c, position: 100, actorId: admin.id } as never);
const removeImport = (parentId: string, childId: string) =>
  M.removeAgentImport({}, { parentAgentRef: parentId, importedAgentRef: childId }, ctx());
const workersOf = (agentId: string, appId = app.id) =>
  db.worker.findMany({ where: { appId, agentId }, orderBy: { createdAt: 'asc' } });
const liveOf = async (agentId: string, appId = app.id) => (await workersOf(agentId, appId)).filter((w) => !w.retiredAt);
async function importEdge(parentId: string, childId: string) {
  await db.agentOrgGrant.upsert({
    where: { orgId_agentId: { orgId: org.id, agentId: childId } },
    create: { orgId: org.id, agentId: childId, activatedAt: new Date(), revokedAt: null },
    update: { activatedAt: new Date(), revokedAt: null },
  });
  await db.agentImport.create({
    data: { parentAgentId: parentId, importedAgentId: childId, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: childId },
  });
}
const world = (agentId: string, workerId: string): World => ({
  orgUrn: org.urn, orgId: org.id, appId: app.id, app2Id: app.id, userId: admin.id, user2Id: admin.id, agentId, workerId, sessionId: '',
});
const grantLive = async (id: string) =>
  (await db.$queryRaw<Array<{ live: boolean }>>(Prisma.sql`SELECT ${grantLiveSql('g')} AS live FROM grants g WHERE g.id = ${id}`))[0].live;
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'OK'; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code ?? String(e); }
};

beforeEach(async () => {
  await cleanDb(db);
  await ensureTestAction();
  admin = await db.user.create({ data: { handle: `iw-${generateId()}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { name: 'Install workers', urn: `iw-${generateId().toLowerCase()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
});
afterEach(() => { delete installWorkersHooks.beforeWorkerWrite; });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('an install makes a Worker; uninstall retires it; a reinstall revives it', () => {
  it('install: one non-retired Worker, nameless, run by the platform, slug = id, no import marker, nothing else made', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const live = await liveOf(a.id);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ name: null, runBy: 'PLATFORM', slug: live[0].id, viaImportOfAgentId: null, memoryId: null, retiredReason: null, strandedAt: null });
    // B2: capacity costs nothing until used: no ticker subscriptions, no channel read heads.
    expect(await db.tickerSubscription.count({ where: { workerId: live[0].id } })).toBe(0);
    expect(await db.channelReadState.count({ where: { workerId: live[0].id } })).toBe(0);
  });

  it('uninstall: no non-retired Worker; the Worker records UNINSTALL', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    await uninstall(a.id);
    expect(await liveOf(a.id)).toHaveLength(0);
    expect((await workersOf(a.id)).map((w) => w.retiredReason)).toEqual(['UNINSTALL']);
  });

  it('reinstall: the same Worker ids come back, not new ones', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const before = (await liveOf(a.id)).map((w) => w.id);
    await uninstall(a.id);
    await install(a.id);
    const after = await liveOf(a.id);
    expect(after.map((w) => w.id)).toEqual(before);
    expect(after[0]).toMatchObject({ retiredReason: null, retiredBy: null });
    expect(await db.worker.count({ where: { appId: app.id, agentId: a.id } })).toBe(1);
  });

  it('QAHH: a revived Worker whose name a live Worker took meanwhile (#8884 frees a retired name) comes back nameless, slug kept', async () => {
    const a = await agent('Alpha');
    const b = await agent('Beta');
    await install(a.id);
    await install(b.id);
    const iris = await cast(a.id, 'Iris');
    await uninstall(a.id);
    const taker = await cast(b.id, 'Iris');
    await install(a.id);
    expect(await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).toMatchObject({ retiredAt: null, retiredReason: null, name: null, slug: iris.slug });
    expect(await db.worker.findUniqueOrThrow({ where: { id: taker.id } })).toMatchObject({ retiredAt: null, name: 'Iris' });
  });

  it('QAHH: a confusable live name counts as taken too (the cast rule, workerNameComparisonKeys); a free name comes back', async () => {
    const a = await agent('Alpha');
    const b = await agent('Beta');
    await install(a.id);
    await install(b.id);
    const ai = await cast(a.id, 'AI');
    const zoe = await cast(a.id, 'Zoe');
    await uninstall(a.id);
    await cast(b.id, 'Al');
    await install(a.id);
    expect(await db.worker.findUniqueOrThrow({ where: { id: ai.id } })).toMatchObject({ retiredAt: null, name: null });
    expect(await db.worker.findUniqueOrThrow({ where: { id: zoe.id } })).toMatchObject({ retiredAt: null, name: 'Zoe' });
  });

  it('a Worker a manager retired before the uninstall stays retired after the reinstall (MANUAL is never revived)', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const iris = await cast(a.id, 'Iris');
    await retire(iris.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).retiredReason).toBe('MANUAL');
    await uninstall(a.id);
    await install(a.id);
    expect(await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).toMatchObject({ retiredReason: 'MANUAL' });
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).retiredAt).not.toBeNull();
    expect((await liveOf(a.id)).map((w) => w.name)).toEqual([null]);
  });

  it('acceptance 2: one Worker per reason plus one stranded; the reinstall revives UNINSTALL, unstrands the stranded, leaves the rest', async () => {
    const a = await agent('Alpha');
    const at = new Date();
    const mk = (slug: string, data: Record<string, unknown>) =>
      db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: a.id, name: slug, slug, ...data } });
    const manual = await mk('manual', { retiredAt: at, retiredReason: 'MANUAL' });
    const uninstalled = await mk('uninstalled', { retiredAt: at, retiredReason: 'UNINSTALL' });
    const deleted = await mk('deleted', { retiredAt: at, retiredReason: 'AGENT_DELETED' });
    const stranded = await mk('stranded', { strandedAt: at });
    await install(a.id);
    const read = async (id: string) => db.worker.findUniqueOrThrow({ where: { id } });
    expect(await read(uninstalled.id)).toMatchObject({ retiredAt: null, retiredReason: null });
    expect(await read(stranded.id)).toMatchObject({ retiredAt: null, strandedAt: null });
    expect(await read(manual.id)).toMatchObject({ retiredReason: 'MANUAL' });
    expect(await read(deleted.id)).toMatchObject({ retiredReason: 'AGENT_DELETED' });
    // Two Workers are live again, so the install makes no default one.
    expect(await db.worker.count({ where: { appId: app.id, agentId: a.id } })).toBe(4);
  });
});

describe('the last Worker of an installed Agent (WORKER_LAST_OF_INSTALL)', () => {
  it('retiring the last one refuses; only an uninstall retires it', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [only] = await liveOf(a.id);
    expect(await codeOf(retire(only.id))).toBe('WORKER_LAST_OF_INSTALL');
    expect(await liveOf(a.id)).toHaveLength(1);
  });

  it('deleting the last one refuses', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [only] = await liveOf(a.id);
    expect(await codeOf(M.deleteWorker({}, { workerRef: only.id, confirmNoExternalAttribution: true }, ctx()))).toBe('WORKER_LAST_OF_INSTALL');
    expect(await db.worker.count({ where: { id: only.id } })).toBe(1);
  });

  it('with a second Worker, either may be retired, but not both', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [platform] = await liveOf(a.id);
    const iris = await cast(a.id, 'Iris');
    expect(await codeOf(retire(platform.id))).toBe('OK');
    expect(await codeOf(retire(iris.id))).toBe('WORKER_LAST_OF_INSTALL');
  });

  it('retiring an already-retired Worker stays idempotent, even for an installed pair with no live Worker', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id); // derived only: W3 makes no Worker for it (W5 does)
    const gone = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: b.id, name: 'Gone', slug: 'gone', retiredAt: new Date(), retiredReason: 'MANUAL' } });
    expect(await codeOf(retire(gone.id))).toBe('OK');
  });

  it('a stranded sibling does not count as another Worker: retiring the live one refuses', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [platform] = await liveOf(a.id);
    const iris = await cast(a.id, 'Iris');
    await db.worker.update({ where: { id: iris.id }, data: { strandedAt: new Date() } });
    expect(await codeOf(retire(platform.id))).toBe('WORKER_LAST_OF_INSTALL');
  });

  it('installed is judged licence-free (#8920 SECOND F2): with the importer\'s licence revoked the row uninstall keeps the Workers, marked, and the last refuses', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    await install(b.id);
    const ids = (await liveOf(b.id)).map((w) => w.id);
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId: org.id, agentId: b.id } }, data: { revokedAt: new Date() } });
    await uninstall(b.id);
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull(); // the licensed read: not usable
    const live = await liveOf(b.id);
    expect(live.map((w) => [w.id, w.viaImportOfAgentId, w.strandedAt])).toEqual(ids.map((id) => [id, p.id, null]));
    expect(await codeOf(retire(ids[0]))).toBe('WORKER_LAST_OF_INSTALL');
  });

  it('a Worker of an Agent no longer installed may be retired (nothing to keep installed)', async () => {
    const a = await agent('Alpha');
    const left = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: a.id, name: 'Left', slug: 'left' } });
    expect(await codeOf(retire(left.id))).toBe('OK');
  });
});

describe('the import marker follows the witnesses, never how the Worker was made', () => {
  it('row and import, row uninstalled: the Workers stay, marked with the importer, and the Agent still reads installed', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    await install(b.id);
    const ids = (await liveOf(b.id)).map((w) => w.id);
    expect(ids).toHaveLength(1);
    expect((await liveOf(b.id))[0].viaImportOfAgentId).toBeNull();
    await uninstall(b.id);
    const live = await liveOf(b.id);
    expect(live.map((w) => w.id)).toEqual(ids);
    expect(live[0].viaImportOfAgentId).toBe(p.id);
    expect(await resolveAppInstallation(db, app.id, b.id)).toMatchObject({ installationKind: 'DERIVED', importerAgentId: p.id });
  });

  it('import only, then direct, then the import removed: the Workers stay, marker NULL, not stranded', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).viaImportOfAgentId).toBe(p.id);
    await install(b.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).viaImportOfAgentId).toBeNull();
    await removeImport(p.id, b.id);
    expect(await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: null });
  });

  it('casting a named Worker of an import-only Agent sets the marker; removing the import strands it (not retired, QAGL = b)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).viaImportOfAgentId).toBe(p.id);
    await removeImport(p.id, b.id);
    const after = await db.worker.findUniqueOrThrow({ where: { id: iris.id } });
    expect(after.retiredAt).toBeNull();
    expect(after.strandedAt).not.toBeNull();
    expect(after.name).toBe('Iris');
  });

  it('acceptance 1: a stranded Worker does not make its Agent read installed, and keeps the grants it holds', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    const held = await insertGrantUnguarded(world(b.id, iris.id), { user_id: null, worker_id: iris.id, activated_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
    expect(await grantLive(held)).toBe(true);
    await removeImport(p.id, b.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).strandedAt).not.toBeNull();
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
    expect(await grantLive(held)).toBe(true);
  });
});

describe('ended grants stay ended (acceptance 4, cor:acl:140:03)', () => {
  it('a Worker holding a grant is retired by the uninstall and the grant ends; once revived it holds none of them', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [w] = await liveOf(a.id);
    const held = await insertGrantUnguarded(world(a.id, w.id), { user_id: null, worker_id: w.id, activated_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
    expect(await grantLive(held)).toBe(true);
    await uninstall(a.id);
    expect(await grantLive(held)).toBe(false);
    await install(a.id);
    expect((await liveOf(a.id)).map((x) => x.id)).toEqual([w.id]);
    expect(await grantLive(held)).toBe(false);
  });
});

describe('retired_reason: the backfill, the old image\'s retire, and the CHECK (acceptance 5)', () => {
  it('a retire that writes retired_at alone (the previous image, a pre-migration row) reads MANUAL and is not revived', async () => {
    const a = await agent('Alpha');
    const old = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: a.id, name: 'Old', slug: 'old' } });
    await db.$executeRaw`UPDATE workers SET retired_at = now() WHERE id = ${old.id}`;
    expect((await db.worker.findUniqueOrThrow({ where: { id: old.id } })).retiredReason).toBe('MANUAL');
    await install(a.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: old.id } })).retiredAt).not.toBeNull();
  });

  it('the CHECK refuses a reason without retired_at, and a cleared reason on a retired row', async () => {
    const a = await agent('Alpha');
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: a.id, name: 'W', slug: 'w' } });
    await expect(db.$executeRaw`UPDATE workers SET retired_reason = 'UNINSTALL' WHERE id = ${w.id}`).rejects.toThrow(/chk_workers_retired_reason/);
    await db.$executeRaw`UPDATE workers SET retired_at = now(), retired_reason = 'UNINSTALL' WHERE id = ${w.id}`;
    await expect(db.$executeRaw`UPDATE workers SET retired_reason = NULL WHERE id = ${w.id}`).rejects.toThrow(/chk_workers_retired_reason/);
  });

  it('the migration applies worker-retirement-invariants.sql verbatim, and post-push applies it', () => {
    const file = (p: string) => readFileSync(new URL(`../../../../../../prisma/${p}`, import.meta.url), 'utf8');
    expect(file('migrations/20261227130000_worker_retired_reason_8876/migration.sql').endsWith(file('worker-retirement-invariants.sql'))).toBe(true);
    expect(file('post-push.sql')).toContain('\\ir worker-retirement-invariants.sql');
  });
});

describe('a deleted App\'s URN: an unused install Worker does not hold it (cor:agt:020:02 reserves names, not capacity)', () => {
  const createAt = (agentId: string, name: string, urn: string) => M.createApp({}, { orgRef: org.id, agentRef: agentId, name, urn }, ctx());
  it('reclaimed when its only Worker is the never-used nameless one; refused once that Worker has been used or named', async () => {
    const a = await agent('Alpha');
    const first = await createAt(a.id, 'Gone', 'gone');
    expect((await liveOf(a.id, first.id)).map((w) => w.name)).toEqual([null]);
    await db.app.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    expect((await createAt(a.id, 'Gone', 'gone')).urn).toBe(first.urn);

    const second = await createAt(a.id, 'Kept', 'kept');
    const [used] = await liveOf(a.id, second.id);
    const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:kept-w`, name: 'w', class: 'knowledge' } });
    await db.worker.update({ where: { id: used.id }, data: { memoryId: memory.id } }); // its first bind made its working memory
    await db.app.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
    expect(await codeOf(createAt(a.id, 'Kept', 'kept'))).toBe('WORKER_NAMES_RESERVED');

    // #8920 E003 P2: named but never bound (no memory) holds the URN too: the guard is "no name AND no memory", not either.
    const third = await createAt(a.id, 'Named', 'named');
    const [named] = await liveOf(a.id, third.id);
    await db.worker.update({ where: { id: named.id }, data: { name: 'Iris', slug: 'iris' } });
    await db.app.update({ where: { id: third.id }, data: { deletedAt: new Date() } });
    expect(await codeOf(createAt(a.id, 'Named', 'named'))).toBe('WORKER_NAMES_RESERVED');
  });
});

describe('every writer makes or revives a Worker under the pair lock (QAFT = b, acceptance 7)', () => {
  // Read from another connection, at the moment the reconcile writes: the pair's advisory lock must be taken.
  const held: Array<{ appId: string; agentId: string; locked: boolean }> = [];
  const watch = () => {
    held.length = 0;
    installWorkersHooks.beforeWorkerWrite = async ({ appId, agentId }) => {
      const [{ ok }] = await db.$transaction((t) => t.$queryRaw<Array<{ ok: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`install-workers:${appId}:${agentId}`}, 0)) AS ok`);
      held.push({ appId, agentId, locked: !ok });
    };
  };

  it('installAgentIntoApp (a first install)', async () => {
    const a = await agent('Alpha');
    watch();
    await install(a.id);
    expect(held).toEqual([{ appId: app.id, agentId: a.id, locked: true }]);
  });

  it('installAgentIntoApp (a reinstall, which revives)', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    await uninstall(a.id);
    watch();
    await install(a.id);
    expect(held).toEqual([{ appId: app.id, agentId: a.id, locked: true }]);
    expect(await liveOf(a.id)).toHaveLength(1);
  });

  it('createApp\'s cascaded dependency App (its row install of the required import)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await importEdge(p.id, b.id);
    watch();
    const created = await M.createApp({}, { orgRef: org.id, agentRef: p.id, name: 'Bundle' }, ctx());
    const dep = await db.appAgent.findFirstOrThrow({ where: { agentId: b.id, appId: { not: created.id } } });
    expect(held).toEqual(expect.arrayContaining([{ appId: created.id, agentId: p.id, locked: true }, { appId: dep.appId, agentId: b.id, locked: true }]));
    expect((await liveOf(b.id, dep.appId)).map((w) => [w.name, w.runBy])).toEqual([[null, 'PLATFORM']]);
  });

  it('createApp (its row install)', async () => {
    const a = await agent('Alpha');
    watch();
    const created = await M.createApp({}, { orgRef: org.id, agentRef: a.id, name: 'Fresh' }, ctx());
    expect(held).toEqual([{ appId: created.id, agentId: a.id, locked: true }]);
    expect((await liveOf(a.id, created.id)).map((w) => w.name)).toEqual([null]);
  });
});

describe('a parent\'s install, uninstall and import publication keep its imported agents\' Workers true (#8920 E003 P1, P2)', () => {
  const read = (id: string) => db.worker.findUniqueOrThrow({ where: { id } });

  it('uninstalling the only importer strands the import-only agent\'s Worker (not retired); reinstalling it clears the strand', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    await uninstall(p.id);
    expect(await read(iris.id)).toMatchObject({ retiredAt: null, retiredReason: null, viaImportOfAgentId: p.id });
    expect((await read(iris.id)).strandedAt).not.toBeNull();
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
    await install(p.id);
    expect(await read(iris.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: p.id });
  });

  it('uninstalling one of two importers moves the marker to the other, and strands nothing', async () => {
    const [p, q, b] = [await agent('Parent'), await agent('Quill'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    expect((await read(iris.id)).viaImportOfAgentId).toBe(p.id);
    await install(q.id);
    await importEdge(q.id, b.id);
    await uninstall(p.id);
    expect(await read(iris.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: q.id });
  });

  it('uninstalling a parent leaves a row-installed imported agent\'s Workers as they are (marker NULL)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    await install(b.id);
    const before = await liveOf(b.id);
    await uninstall(p.id);
    expect((await liveOf(b.id)).map((w) => [w.id, w.strandedAt, w.viaImportOfAgentId])).toEqual(before.map((w) => [w.id, null, null]));
  });

  it('re-publishing a removed import clears the strand and sets the marker', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    const iris = await cast(b.id, 'Iris');
    await removeImport(p.id, b.id);
    expect((await read(iris.id)).strandedAt).not.toBeNull();
    await publish(p.id, b.id);
    expect(await read(iris.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: p.id });
    // Its only Worker counts again: retiring it refuses as for any installed pair.
    expect(await codeOf(retire(iris.id))).toBe('WORKER_LAST_OF_INSTALL');
  });
});

describe('the pair lock serializes every act on a pair\'s Workers (#8920 E003 P2)', () => {
  // Hold the pair's advisory lock on another connection; the act must wait for it, then finish once it is released.
  async function waitsOnPairLock(appId: string, agentId: string, act: () => Promise<unknown>) {
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`install-workers:${appId}:${agentId}`]);
      let done = false;
      const running = act().then((v) => { done = true; return v; }, (e) => { done = true; throw e; });
      // #9112: the wait read from pg_locks (the act's backend queued on this key), not inferred from a 750 ms window.
      const waited = await awaitExtendedAdvisoryWaiters(db, `install-workers:${appId}:${agentId}`, 1, () => done);
      await other.query('COMMIT');
      await running;
      return waited;
    } finally {
      await other.end();
    }
  }

  it('castWorker', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    expect(await waitsOnPairLock(app.id, a.id, () => cast(a.id, 'Iris'))).toBe(true);
  });

  it('retireWorker and deleteWorker', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [w1, w2] = [await cast(a.id, 'Iris'), await cast(a.id, 'Juno')];
    expect(await waitsOnPairLock(app.id, a.id, () => retire(w1.id))).toBe(true);
    expect(await waitsOnPairLock(app.id, a.id, () => M.deleteWorker({}, { workerRef: w2.id, confirmNoExternalAttribution: true }, ctx()))).toBe(true);
  });

  it('uninstallAgentFromApp, for the agent and for the agent it imports', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    expect(await waitsOnPairLock(app.id, b.id, () => uninstall(p.id))).toBe(true);
    await install(p.id);
    expect(await waitsOnPairLock(app.id, p.id, () => uninstall(p.id))).toBe(true);
  });

  it('removeAgentImport and publishAgentImport', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await importEdge(p.id, b.id);
    expect(await waitsOnPairLock(app.id, b.id, () => removeImport(p.id, b.id))).toBe(true);
    expect(await waitsOnPairLock(app.id, b.id, () => publish(p.id, b.id))).toBe(true);
  });

  it('two retires of a pair\'s last two Workers, at once: exactly one is refused', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [platform] = await liveOf(a.id);
    const iris = await cast(a.id, 'Iris');
    const codes = await Promise.all([codeOf(retire(platform.id)), codeOf(retire(iris.id))]);
    expect(codes.sort()).toEqual(['OK', 'WORKER_LAST_OF_INSTALL']);
    expect(await liveOf(a.id)).toHaveLength(1);
  });

  it('a retire and a delete of a pair\'s last two Workers, queued on the pair lock: the delete, its snapshot now stale, is refused', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [platform] = await liveOf(a.id);
    const iris = await cast(a.id, 'Iris');
    // Both start (and the SERIALIZABLE delete takes its snapshot) while another connection holds the pair lock; the retire queues
    // first, so it commits first and the delete then judges from a snapshot that still shows the retired Worker live.
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`install-workers:${app.id}:${a.id}`]);
      const retired = codeOf(retire(platform.id));
      await new Promise((r) => setTimeout(r, 500));
      const deleted = codeOf(M.deleteWorker({}, { workerRef: iris.id, confirmNoExternalAttribution: true }, ctx()));
      await new Promise((r) => setTimeout(r, 500));
      await other.query('COMMIT');
      expect([await retired, await deleted]).toEqual(['OK', 'WORKER_CHANGED_CONCURRENTLY']);
    } finally {
      await other.end();
    }
    expect((await liveOf(a.id)).map((w) => w.id)).toEqual([iris.id]);
  });
});

describe('a reinstall\'s revived names are judged one App at a time (#9112 item 1, QAHH)', () => {
  const namesKey = () => `install-workers-revive-names:${app.id}`;
  // The App keeps a main Agent, so its installs take the App anchor shared and meet at the names lock. With no main Agent they take
  // it exclusive (#8875) and queue before reaching it: the race this lock is for needs an App that has one.
  beforeEach(async () => { await install((await agent('Main')).id); });
  /** Hold the App's revive-names lock on another connection while `run` starts the acts, then release it. */
  async function holdingNamesLock<T>(run: (other: Client) => Promise<T>): Promise<T> {
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [namesKey()]);
      return await run(other);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
  }
  /** An Agent of the App whose only named Worker, `name`, an uninstall retired (UNINSTALL); the name is free again (#8884). */
  async function uninstalledWith(agentName: string, name: string) {
    const a = await agent(agentName);
    await install(a.id);
    const w = await cast(a.id, name);
    await uninstall(a.id);
    return { agent: a, worker: w };
  }

  it('two reinstalls in one App that revive one name: both wait on the lock, both succeed, the name is kept once', async () => {
    const one = await uninstalledWith('Alpha', 'Iris');
    const two = await uninstalledWith('Beta', 'Iris');
    const { queued, codes } = await holdingNamesLock(async (other) => {
      let done = 0;
      const acts = [codeOf(install(one.agent.id)), codeOf(install(two.agent.id))].map((p) => p.finally(() => { done++; }));
      // Removing the lock (the mutant) leaves no waiter here: both judge the name against what neither has committed yet.
      const queued = await awaitExtendedAdvisoryWaiters(db, namesKey(), 2, () => done > 0);
      await other.query('COMMIT');
      return { queued, codes: await Promise.all(acts) };
    });
    expect(queued).toBe(true);
    expect(codes).toEqual(['OK', 'OK']);
    const revived = await db.worker.findMany({ where: { id: { in: [one.worker.id, two.worker.id] } } });
    expect(revived.every((w) => w.retiredAt === null)).toBe(true);
    expect(revived.map((w) => w.name).sort()).toEqual(['Iris', null]);
  }, 20_000);

  it('a reinstall racing a cast of that name: the cast queues behind the reinstall and is refused; the revive keeps it', async () => {
    const one = await uninstalledWith('Alpha', 'Iris');
    const b = await agent('Beta');
    await install(b.id);
    const codes = await holdingNamesLock(async (other) => {
      let reinstalled = false;
      const reinstall = codeOf(install(one.agent.id)).finally(() => { reinstalled = true; });
      // The reinstall now holds the App row FOR SHARE and waits on the names lock.
      expect(await awaitExtendedAdvisoryWaiters(db, namesKey(), 1, () => reinstalled)).toBe(true);
      let castDone = false;
      const casting = codeOf(cast(b.id, 'Iris')).finally(() => { castDone = true; });
      // Until the cast queues or ends. Two guards hold it back, either one enough: its exclusive App anchor (against the install's
      // shared one) and lockWorkerNames' FOR NO KEY UPDATE (against the install's FOR SHARE on the App row).
      const deadline = Date.now() + 5_000;
      for (;;) {
        // Waiters besides the reinstall's one on the names lock: the cast, on the anchor or on the App row.
        const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE NOT l.granted AND a.datname = current_database()
              AND (l.locktype IN ('tuple', 'transactionid') OR (l.locktype = 'advisory' AND l.objsubid = 2))`;
        if (n > 0 || castDone || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await other.query('COMMIT');
      return [await reinstall, await casting];
    });
    // With both guards removed the cast commits Iris first and the revived Worker comes back nameless (['OK', 'OK']).
    expect(codes).toEqual(['OK', 'WORKER_NAME_TAKEN']);
    expect(await db.worker.findUniqueOrThrow({ where: { id: one.worker.id } })).toMatchObject({ retiredAt: null, name: 'Iris' });
    expect((await liveOf(b.id)).map((w) => w.name)).toEqual([null]);
  }, 20_000);
});

describe('two revived Workers of one pair with one name: the first in id order keeps it (#9112 item 2)', () => {
  it('the second comes back nameless, slug kept, and the revive commits (no 23505)', async () => {
    // No writer makes this today (a reinstall revives one pair; a cast and a rename refuse a name a live Worker holds), so the rows
    // are written directly: the keep-first branch of revivedNamesTaken stays as the guard for rows that predate those rules.
    const a = await agent('Alpha');
    await install(a.id);
    await uninstall(a.id);
    const make = (id: string) => db.worker.create({
      data: {
        ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: a.id, name: 'Iris', slug: `iris-${id.toLowerCase()}`, runBy: 'PLATFORM',
        retiredAt: new Date(), retiredReason: 'UNINSTALL', createdBy: admin.id,
      },
    });
    const [first, second] = [generateId(), generateId()].sort();
    await make(second);
    await make(first);
    expect(await codeOf(install(a.id))).toBe('OK');
    expect(await db.worker.findUniqueOrThrow({ where: { id: first } })).toMatchObject({ retiredAt: null, name: 'Iris' });
    expect(await db.worker.findUniqueOrThrow({ where: { id: second } })).toMatchObject({ retiredAt: null, name: null, slug: `iris-${second.toLowerCase()}` });
  });
});
