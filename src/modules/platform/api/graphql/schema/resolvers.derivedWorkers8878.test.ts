/**
 * #8878 (#6382 W5, D-2026-12-11-005, QAFP = a, QAGL = b, QAHM = A, QAHO = a): a derived install is a Worker too. Red-first pins for
 * the issue's acceptance (as amended for Vera's Spec FIT and the QAHO decision) and plan sections 4.2 and 4.4
 * (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge):
 *
 * - publishing an import, installing a parent and `createApp` make each App's derived Worker (`viaImportOfAgentId` = the importer);
 * - removing the edge, or uninstalling the parent, strands it (not retired, grants kept) and the Agent stops reading installed; the
 *   import returning clears the strand, on the same Worker;
 * - an Agent soft delete retires its Workers for good (`AGENT_DELETED`); nothing revives them;
 * - an App uninstall retires nothing; a reinstall reconciles the pairs the App's witnesses changed under it;
 * - an unlicensed derived Worker is a row, `resolveAppInstallation` answers null for it, and an ordinary reader's Worker doors do not
 *   show it (4.4); the backfill script's Worker is no different;
 * - QAHO = a: removing the edge still ends the imported Agent's own grants (`AGENT_IMPORT_REMOVED`), the Workers' stay.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveAppInstallation } from '../../../lib/appInstallations.js';
import { installWorkersHooks } from '../../../lib/installWorkers.js';
import { backfillDerivedInstallWorkers } from '../../../lib/derivedInstallWorkersBackfill.js';
import { publishAgentImport } from '../../../controller/operations/publishAgentImport.js';
import { DB_NOW, dropTestActions, ensureTestAction, insertGrantUnguarded, raw, type World } from '../../../test/grantFixtures3668.js';
import { grantLiveSql } from '../../../lib/grants/live.js';
import { workerKind } from './resolvers.urnKinds.js';
import { releaseMainAgent } from '../../../test/releaseMainAgent.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let admin: { id: string }, reader: { id: string }, org: { id: string; urn: string }, app: { id: string };
const ctx = (userId = admin.id): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const agent = (name: string): Promise<{ id: string }> =>
  M.createAgent({}, { orgRef: org.id, name, personaRole: name.toLowerCase() }, ctx());
const install = (agentId: string, appId = app.id) => M.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx());
const uninstall = async (agentId: string) => {
  await releaseMainAgent(db, app.id, agentId);
  return M.uninstallAgentFromApp({}, { appRef: app.id, agentRef: agentId }, ctx());
};
const publish = (p: string, c: string) => publishAgentImport(db, { parentAgentId: p, importedAgentId: c, position: 100, actorId: admin.id } as never);
const removeImport = (parentId: string, childId: string) =>
  M.removeAgentImport({}, { parentAgentRef: parentId, importedAgentRef: childId }, ctx());
const workersOf = (agentId: string, appId = app.id) => db.worker.findMany({ where: { appId, agentId }, orderBy: { createdAt: 'asc' } });
const liveOf = async (agentId: string, appId = app.id) => (await workersOf(agentId, appId)).filter((w) => !w.retiredAt);
const read = (id: string) => db.worker.findUniqueOrThrow({ where: { id } });
async function licence(agentId: string, revoked = false) {
  const at = revoked ? new Date() : null;
  await db.agentOrgGrant.upsert({
    where: { orgId_agentId: { orgId: org.id, agentId } },
    create: { orgId: org.id, agentId, activatedAt: new Date(), revokedAt: at },
    update: { activatedAt: new Date(), revokedAt: at },
  });
}
/** An edge written straight to the table, as the seed and older data have it: no reconcile has run for it. */
async function rawEdge(parentId: string, childId: string) {
  await licence(childId);
  const position = 100 + (await db.agentImport.count({ where: { parentAgentId: parentId } }));
  await db.agentImport.create({
    data: { parentAgentId: parentId, importedAgentId: childId, position, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: childId },
  });
}
const world = (agentId: string, workerId: string): World => ({
  orgUrn: org.urn, orgId: org.id, appId: app.id, app2Id: app.id, userId: admin.id, user2Id: admin.id, agentId, workerId, sessionId: '',
});
const grantLive = async (id: string) =>
  (await db.$queryRaw<Array<{ live: boolean }>>(Prisma.sql`SELECT ${grantLiveSql('g')} AS live FROM grants g WHERE g.id = ${id}`))[0].live;
const departureReason = async (id: string) =>
  (await db.$queryRaw<Array<{ r: string | null }>>(Prisma.sql`SELECT holder_departure_reason AS r FROM grants WHERE id = ${id}`))[0].r;
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'OK'; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code ?? String(e); }
};

beforeEach(async () => {
  await cleanDb(db);
  await ensureTestAction();
  admin = await db.user.create({ data: { handle: `dw-${generateId()}`, roles: ['READER'] } });
  reader = await db.user.create({ data: { handle: `dr-${generateId()}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { name: 'Derived workers', urn: `dw-${generateId().toLowerCase()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'CONTRIBUTOR' } }); // an ordinary member, not a manager
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
});
afterEach(() => { delete installWorkersHooks.beforeWorkerWrite; });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('a derived install gets a Worker (acceptance: publish, parent install, createApp)', () => {
  it('publishing an import into an installed parent: each App that installs the parent gets one derived Worker, the others none', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    const app2 = await db.app.create({ data: { organizationId: org.id, name: 'Second', urn: `${org.urn}:second` } });
    const app3 = await db.app.create({ data: { organizationId: org.id, name: 'Third', urn: `${org.urn}:third` } });
    await install(p.id);
    await install(p.id, app2.id);
    await licence(b.id);
    await publish(p.id, b.id);
    for (const a of [app, app2]) {
      const live = await liveOf(b.id, a.id);
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ name: null, runBy: 'PLATFORM', slug: live[0].id, viaImportOfAgentId: p.id, memoryId: null, retiredAt: null, strandedAt: null });
    }
    expect(await workersOf(b.id, app3.id)).toHaveLength(0);
  });

  it('publishing it again, or a second importer\'s edge, makes no second Worker', async () => {
    const [p, q, b] = [await agent('Parent'), await agent('Quill'), await agent('Beta')];
    await install(p.id);
    await install(q.id);
    await licence(b.id);
    await publish(p.id, b.id);
    await publish(q.id, b.id);
    expect(await liveOf(b.id)).toHaveLength(1);
  });

  it('installing a parent whose imports are already published makes its imports\' derived Workers', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await rawEdge(p.id, b.id);
    expect(await workersOf(b.id)).toHaveLength(0);
    await install(p.id);
    const live = await liveOf(b.id);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ name: null, runBy: 'PLATFORM', viaImportOfAgentId: p.id });
    expect(await resolveAppInstallation(db, app.id, b.id)).toMatchObject({ installationKind: 'DERIVED', importerAgentId: p.id });
  });

  it('createApp with an Agent that has imports: the new App\'s derived Worker for each', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await rawEdge(p.id, b.id);
    const created = await M.createApp({}, { orgRef: org.id, agentRef: p.id, name: 'Bundle' }, ctx());
    const live = await liveOf(b.id, created.id);
    expect(live.map((w) => [w.name, w.runBy, w.viaImportOfAgentId])).toEqual([[null, 'PLATFORM', p.id]]);
  });

  it('the row install of an Agent that is also derived keeps its one Worker, marker cleared (not a second Worker)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [derived] = await liveOf(b.id);
    await install(b.id);
    const live = await liveOf(b.id);
    expect(live.map((w) => [w.id, w.viaImportOfAgentId])).toEqual([[derived.id, null]]);
  });

  it('an optional import counts like a required one (cor:dmo:050:06, ruling 0068)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await licence(b.id);
    await db.agentImport.create({
      data: { parentAgentId: p.id, importedAgentId: b.id, position: 100, required: false, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: b.id },
    });
    await install(p.id);
    expect(await liveOf(b.id)).toHaveLength(1);
  });
});

describe('removing the edge strands it, and the edge returning clears it (QAGL = b, QAHM = A)', () => {
  it('remove: the same Worker, not retired, stranded; the Agent no longer reads installed. Add it back: not stranded, reads installed again', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [w] = await liveOf(b.id);
    expect(await resolveAppInstallation(db, app.id, b.id)).toMatchObject({ installationKind: 'DERIVED' });
    await removeImport(p.id, b.id);
    expect(await read(w.id)).toMatchObject({ retiredAt: null, retiredReason: null, name: null });
    expect((await read(w.id)).strandedAt).not.toBeNull();
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
    await publish(p.id, b.id);
    expect(await read(w.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: p.id });
    expect(await resolveAppInstallation(db, app.id, b.id)).toMatchObject({ installationKind: 'DERIVED' });
    expect(await workersOf(b.id)).toHaveLength(1);
  });

  it('uninstalling the parent strands the derived Worker; installing it again clears the strand on the same Worker', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [w] = await liveOf(b.id);
    await uninstall(p.id);
    expect(await read(w.id)).toMatchObject({ retiredAt: null, retiredReason: null });
    expect((await read(w.id)).strandedAt).not.toBeNull();
    await install(p.id);
    expect(await read(w.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: p.id });
    expect(await workersOf(b.id)).toHaveLength(1);
  });

  it('with a second importer left, removing one edge strands nothing and moves the marker', async () => {
    const [p, q, b] = [await agent('Parent'), await agent('Quill'), await agent('Beta')];
    await install(p.id);
    await install(q.id);
    await licence(b.id);
    await publish(p.id, b.id);
    await publish(q.id, b.id);
    const [w] = await liveOf(b.id);
    const importer = w.viaImportOfAgentId!;
    const other = importer === p.id ? q.id : p.id;
    await removeImport(importer, b.id);
    expect(await read(w.id)).toMatchObject({ retiredAt: null, strandedAt: null, viaImportOfAgentId: other });
  });

  it('QAHO = a: the imported Agent\'s own grants end with AGENT_IMPORT_REMOVED; the stranded Worker keeps the grants it holds', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [w] = await liveOf(b.id);
    const ago = raw(`${DB_NOW} - interval '1 hour'`);
    const agentGrant = await insertGrantUnguarded(world(b.id, w.id), { user_id: null, agent_id: b.id, activated_at: ago } as never);
    const workerGrant = await insertGrantUnguarded(world(b.id, w.id), { user_id: null, worker_id: w.id, activated_at: ago } as never);
    expect([await grantLive(agentGrant), await grantLive(workerGrant)]).toEqual([true, true]);
    await removeImport(p.id, b.id);
    expect(await grantLive(agentGrant)).toBe(false);
    expect(await departureReason(agentGrant)).toBe('AGENT_IMPORT_REMOVED');
    expect(await grantLive(workerGrant)).toBe(true);
    expect((await read(w.id)).strandedAt).not.toBeNull();
  });
});

describe('an Agent soft delete retires its Workers for good (AGENT_DELETED)', () => {
  it('a stranded derived Worker and a Worker in an uninstalled App are retired by the delete, their grants end, and no later act revives them', async () => {
    const [p, b, c] = [await agent('Parent'), await agent('Beta'), await agent('Gamma')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [stranded] = await liveOf(b.id);
    await removeImport(p.id, b.id);
    await install(c.id);
    const [rowWorker] = await liveOf(c.id);
    const held = await insertGrantUnguarded(world(b.id, stranded.id), { user_id: null, worker_id: stranded.id, activated_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
    await M.uninstallApp({}, { ref: app.id }, ctx());
    expect(await codeOf(M.deleteAgent({}, { ref: b.id }, ctx()))).toBe('OK');
    expect(await codeOf(M.deleteAgent({}, { ref: c.id }, ctx()))).toBe('OK');
    for (const id of [stranded.id, rowWorker.id]) {
      expect(await read(id)).toMatchObject({ retiredReason: 'AGENT_DELETED', strandedAt: null });
      expect((await read(id)).retiredAt).not.toBeNull();
    }
    expect(await grantLive(held)).toBe(false);
    await M.reinstallApp({}, { ref: app.id }, ctx());
    for (const id of [stranded.id, rowWorker.id]) expect(await read(id)).toMatchObject({ retiredReason: 'AGENT_DELETED' });
    expect(await db.worker.count({ where: { appId: app.id, agentId: { in: [b.id, c.id] }, retiredAt: null } })).toBe(0);
  });

  it('the delete leaves other Agents\' Workers alone', async () => {
    const [a, b] = [await agent('Alpha'), await agent('Beta')];
    await install(a.id);
    const [keep] = await liveOf(a.id);
    expect(await codeOf(M.deleteAgent({}, { ref: b.id }, ctx()))).toBe('OK');
    expect(await read(keep.id)).toMatchObject({ retiredAt: null });
  });
});

describe('deleteAgent takes the App rows before the Agent row (security review of #9144)', () => {
  it('while another transaction holds the App row, the delete has not yet locked the Agent row (the order a reinstall takes)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    await removeImport(p.id, b.id); // stranded: the Agent is installed nowhere, so the delete is allowed and its Worker is live
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let deleted: Promise<string> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR NO KEY UPDATE`;
      deleted = codeOf(M.deleteAgent({}, { ref: b.id }, ctx()));
      await new Promise((r) => setTimeout(r, 500));
      // A delete that had taken the Agent row first would hold it FOR SHARE here, and this NOWAIT lock would fail.
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${b.id} FOR NO KEY UPDATE NOWAIT`;
      release();
    });
    await gate;
    expect(await deleted).toBe('OK');
    expect(await db.worker.count({ where: { agentId: b.id, retiredAt: null } })).toBe(0);
  });
});

describe('App uninstall and reinstall (cor:dmo:050:21)', () => {
  it('retires no Worker: row-installed and derived Workers are the same non-retired rows after the reinstall', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const before = [...(await liveOf(p.id)), ...(await liveOf(b.id))].map((w) => w.id).sort();
    expect(before).toHaveLength(2);
    await M.uninstallApp({}, { ref: app.id }, ctx());
    const during = await db.worker.findMany({ where: { appId: app.id } });
    expect(during.every((w) => w.retiredAt === null)).toBe(true);
    await M.reinstallApp({}, { ref: app.id }, ctx());
    const after = [...(await liveOf(p.id)), ...(await liveOf(b.id))];
    expect(after.map((w) => w.id).sort()).toEqual(before);
    expect(after.every((w) => w.strandedAt === null && w.retiredReason === null)).toBe(true);
    expect(await resolveAppInstallation(db, app.id, b.id)).toMatchObject({ installationKind: 'DERIVED' });
  });

  it('an edge published while the App was uninstalled: the reinstall makes the derived Worker', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await M.uninstallApp({}, { ref: app.id }, ctx());
    await licence(b.id);
    await publish(p.id, b.id);
    expect(await workersOf(b.id)).toHaveLength(0);
    await M.reinstallApp({}, { ref: app.id }, ctx());
    expect((await liveOf(b.id)).map((w) => [w.name, w.runBy, w.viaImportOfAgentId])).toEqual([[null, 'PLATFORM', p.id]]);
  });

  it('an edge removed while the App was uninstalled: the reinstall strands the derived Worker, not retires it', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [w] = await liveOf(b.id);
    await M.uninstallApp({}, { ref: app.id }, ctx());
    await removeImport(p.id, b.id);
    await M.reinstallApp({}, { ref: app.id }, ctx());
    expect(await read(w.id)).toMatchObject({ retiredAt: null, retiredReason: null });
    expect((await read(w.id)).strandedAt).not.toBeNull();
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
  });
});

describe('an unlicensed derived Worker is a row that an ordinary reader does not see (plan 4.4, QAFP = a)', () => {
  async function unlicensedDerived() {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    await licence(b.id, true);
    const [w] = await liveOf(b.id);
    return { p, b, w };
  }

  it('the row exists, resolveAppInstallation answers null, and the App\'s staff list, the by-id read and the by-name read do not show it', async () => {
    const { b, w } = await unlicensedDerived();
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
    const asReader = ctx(reader.id);
    const listed = await Q.workers({}, { appRef: app.id }, asReader);
    expect(listed.items.map((x: { id: string }) => x.id)).not.toContain(w.id);
    expect(listed.total).toBe(listed.items.length);
    expect(await codeOf(Q.worker({}, { ref: w.id }, asReader))).toBe('WORKER_NOT_FOUND');
    // the same absence for an ordinary reader as for a Worker that never existed: no oracle for the other tenant's Agent
    expect(await codeOf(Q.worker({}, { ref: generateId() }, asReader))).toBe('WORKER_NOT_FOUND');
  });

  it('it stays hidden after its edge is removed (stranded, still nameless): the staff list, the by-id read and resolveUrn (#9144 review)', async () => {
    const { p, b, w } = await unlicensedDerived();
    await removeImport(p.id, b.id);
    expect((await read(w.id)).strandedAt).not.toBeNull();
    const asReader = ctx(reader.id);
    expect((await Q.workers({}, { appRef: app.id, includeRetired: true }, asReader)).items.map((x: { id: string }) => x.id)).not.toContain(w.id);
    expect(await codeOf(Q.worker({}, { ref: w.id }, asReader))).toBe('WORKER_NOT_FOUND');
    expect(await workerKind.resolveForCaller(asReader, { baseUrn: w.id } as never)).toBeNull();
  });

  it('resolveUrn\'s worker arm answers null for it and resolves a licensed one', async () => {
    const { w } = await unlicensedDerived();
    expect(await workerKind.resolveForCaller(ctx(reader.id), { baseUrn: w.id } as never)).toBeNull();
    const [p2, b2] = [await agent('Parent2'), await agent('Beta2')];
    await install(p2.id);
    await licence(b2.id);
    await publish(p2.id, b2.id);
    const [w2] = await liveOf(b2.id);
    expect(await workerKind.resolveForCaller(ctx(reader.id), { baseUrn: w2.id } as never)).toMatchObject({ kind: 'worker', id: w2.id });
  });

  it('the team reads do not show it: teamRoster, teamHealth, teamComposition, teamWorkerLoad (BLIND, #9144)', async () => {
    const { w } = await unlicensedDerived();
    const asReader = ctx(reader.id);
    for (const q of ['teamRoster', 'teamHealth', 'teamComposition'])
      expect(JSON.stringify(await Q[q]({}, { appRef: app.id }, asReader))).not.toContain(w.id);
    expect(await codeOf(Q.teamWorkerLoad({}, { appRef: app.id, workerRef: w.id }, asReader))).toBe('WORKER_NOT_FOUND');
  });

  it('the account-use read treats it as absent (BLIND door, #9144)', async () => {
    {
      const { w } = await unlicensedDerived();
      const [p2, b2] = [await agent('Parent2'), await agent('Beta2')];
      await install(p2.id);
      await licence(b2.id);
      await publish(p2.id, b2.id);
      const [licensed] = await liveOf(b2.id);
      const use = (workerRef: string) => codeOf(Q.accountUseByWorker({}, { appRef: app.id, from: new Date(Date.now() - 3600_000), to: new Date(), workerRef }, ctx()));
      expect(await use(w.id)).toBe(await use(generateId()));
      expect(await use(w.id)).toBe('BAD_USER_INPUT');
      expect(await use(licensed.id)).not.toBe('BAD_USER_INPUT');
    }
  });

  it('a licensed one is shown, and so is a stranded named Worker the App\'s own people cast (not an unlicensed derived install)', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    await publish(p.id, b.id);
    const [w] = await liveOf(b.id);
    const asReader = ctx(reader.id);
    expect((await Q.workers({}, { appRef: app.id }, asReader)).items.map((x: { id: string }) => x.id)).toContain(w.id);
    expect((await Q.worker({}, { ref: w.id }, asReader)).id).toBe(w.id);
    await removeImport(p.id, b.id);
    // stranded and still nameless: the platform's own, hidden (Leander, #9144); once the App's people name it, it is theirs and shown
    expect((await Q.workers({}, { appRef: app.id }, asReader)).items.map((x: { id: string }) => x.id)).not.toContain(w.id);
    await db.worker.update({ where: { id: w.id }, data: { name: 'Cast', slug: 'cast' } });
    expect((await Q.workers({}, { appRef: app.id }, asReader)).items.map((x: { id: string }) => x.id)).toContain(w.id);
  });

  it('the backfill script makes a Worker for an unlicensed derived install, and an ordinary reader does not see it', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await rawEdge(p.id, b.id);
    await licence(b.id, true);
    expect(await workersOf(b.id)).toHaveLength(0);
    const report = await backfillDerivedInstallWorkers(db, { dryRun: false });
    expect(report.made).toEqual([{ appId: app.id, agentId: b.id }]);
    const [w] = await liveOf(b.id);
    expect(w).toMatchObject({ name: null, runBy: 'PLATFORM', viaImportOfAgentId: p.id });
    expect(await resolveAppInstallation(db, app.id, b.id)).toBeNull();
    const listed = await Q.workers({}, { appRef: app.id }, ctx(reader.id));
    expect(listed.items.map((x: { id: string }) => x.id)).not.toContain(w.id);
  });
});

describe('the backfill script (dry run, then apply)', () => {
  it('a dry run reports and writes nothing; the apply makes the Worker; a second run changes nothing', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await rawEdge(p.id, b.id);
    const dry = await backfillDerivedInstallWorkers(db, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, made: [{ appId: app.id, agentId: b.id }] });
    expect(await workersOf(b.id)).toHaveLength(0);
    const applied = await backfillDerivedInstallWorkers(db, { dryRun: false });
    expect(applied.made).toEqual([{ appId: app.id, agentId: b.id }]);
    expect(await liveOf(b.id)).toHaveLength(1);
    const again = await backfillDerivedInstallWorkers(db, { dryRun: false });
    expect(again.made).toEqual([]);
    expect(await workersOf(b.id)).toHaveLength(1);
  });

  it('it leaves alone a pair that has a non-retired Worker (a row install, a stranded one) and an uninstalled App\'s pairs', async () => {
    const [p, b, c] = [await agent('Parent'), await agent('Beta'), await agent('Gamma')];
    const app2 = await db.app.create({ data: { organizationId: org.id, name: 'Idle', urn: `${org.urn}:idle` } });
    await install(p.id);
    await install(b.id);
    await install(p.id, app2.id);
    await db.app.update({ where: { id: app2.id }, data: { uninstalledAt: new Date() } });
    await rawEdge(p.id, b.id);
    await rawEdge(p.id, c.id);
    const report = await backfillDerivedInstallWorkers(db, { dryRun: false });
    expect(report.made).toEqual([{ appId: app.id, agentId: c.id }]);
    expect(await workersOf(c.id, app2.id)).toHaveLength(0);
    expect((await liveOf(b.id)).map((w) => w.viaImportOfAgentId)).toEqual([null]);
  });
});

describe('every writer makes a derived Worker under the pair lock (QAFT = b)', () => {
  const held: Array<{ appId: string; agentId: string; locked: boolean }> = [];
  const watch = () => {
    held.length = 0;
    installWorkersHooks.beforeWorkerWrite = async ({ appId, agentId }) => {
      const [{ ok }] = await db.$transaction((t) => t.$queryRaw<Array<{ ok: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`install-workers:${appId}:${agentId}`}, 0)) AS ok`);
      held.push({ appId, agentId, locked: !ok });
    };
  };

  it('publishAgentImport', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await licence(b.id);
    watch();
    await publish(p.id, b.id);
    expect(held).toEqual([{ appId: app.id, agentId: b.id, locked: true }]);
  });

  it('a parent\'s install', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await rawEdge(p.id, b.id);
    watch();
    await install(p.id);
    expect(held).toEqual(expect.arrayContaining([{ appId: app.id, agentId: b.id, locked: true }]));
  });

  it('createApp\'s derived Workers', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await rawEdge(p.id, b.id);
    watch();
    const created = await M.createApp({}, { orgRef: org.id, agentRef: p.id, name: 'Bundle' }, ctx());
    expect(held).toEqual(expect.arrayContaining([{ appId: created.id, agentId: b.id, locked: true }]));
  });

  it('the App reinstall', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await M.uninstallApp({}, { ref: app.id }, ctx());
    await rawEdge(p.id, b.id);
    watch();
    await M.reinstallApp({}, { ref: app.id }, ctx());
    expect(held).toEqual([{ appId: app.id, agentId: b.id, locked: true }]);
  });

  it('the backfill script', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await install(p.id);
    await rawEdge(p.id, b.id);
    watch();
    await backfillDerivedInstallWorkers(db, { dryRun: false });
    expect(held).toEqual([{ appId: app.id, agentId: b.id, locked: true }]);
  });
});
