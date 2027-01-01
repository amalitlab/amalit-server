/**
 * #8877 (#6382 W4): the backfill of the installs that predate W3. Red-first pins for the issue's acceptance (as amended for
 * Vera's Spec FIT, QAGM = b, QAHM = A): after it every row install in a live App has a non-retired Worker; a Worker of an Agent
 * uninstalled before W3 is stranded, not retired, keeps its name and grants, and its pair reads not installed; a reinstall
 * clears the mark; a second run changes nothing; the dry run writes nothing; each pair is judged under the pair lock (QAFT = b).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { Prisma } from '../../src/generated/prisma/index.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { resolvers, type Context } from '../../src/composition/api/graphql/schema/resolvers.js';
import { resolveUnfilteredAppInstallation } from '../../src/modules/platform/lib/appInstallations.js';
import { installWorkersHooks } from '../../src/modules/platform/lib/installWorkers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../src/modules/platform/lib/workerSignature.js';
import { grantLiveSql } from '../../src/modules/platform/lib/grants/live.js';
import { DB_NOW, dropTestActions, ensureTestAction, insertGrantUnguarded, raw, type World } from '../../src/modules/platform/test/grantFixtures3668.js';
import { main } from './backfill-install-workers-8877.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const TAG = 'db.backfill_install_workers_8877';
// The script builds its own client from the URL it is handed: this worker's test database by name, never anything else.
const TEST_URL = process.env.DATABASE_URL ?? '';
const isTestDatabase = (url: string) => { try { return /^\/hadron_test(_|$)/.test(new URL(url).pathname); } catch { return false; } };

const M = resolvers.Mutation as any;
let admin: { id: string }, org: { id: string; urn: string }, app: { id: string };
const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['READER'] });
const agent = (name: string): Promise<{ id: string }> =>
  M.createAgent({}, { orgRef: org.id, name, personaRole: name.toLowerCase() }, ctx());
/** A row install as it was before W3: the `app_agents` row and no Worker. */
const preW3Row = (agentId: string, appId = app.id) => db.appAgent.create({ data: { appId, agentId } });
/** A Worker cast before W3 (a host's, named), with no row behind it once its Agent was uninstalled. */
const preW3Worker = (agentId: string, name: string, data: Record<string, unknown> = {}, appId = app.id) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), ...data } });
const workersOf = (agentId: string, appId = app.id) => db.worker.findMany({ where: { appId, agentId }, orderBy: { createdAt: 'asc' } });
const liveOf = async (agentId: string, appId = app.id) => (await workersOf(agentId, appId)).filter((w) => !w.retiredAt);
/** "Installed" as W6a will read it: a non-retired Worker with no stranded mark (plan section 12). */
const installedByWorkers = async (agentId: string, appId = app.id) =>
  (await db.worker.count({ where: { appId, agentId, retiredAt: null, strandedAt: null } })) > 0;
const grantLive = async (id: string) =>
  (await db.$queryRaw<Array<{ live: boolean }>>(Prisma.sql`SELECT ${grantLiveSql('g')} AS live FROM grants g WHERE g.id = ${id}`))[0].live;
const world = (agentId: string, workerId: string): World => ({
  orgUrn: org.urn, orgId: org.id, appId: app.id, app2Id: app.id, userId: admin.id, user2Id: admin.id, agentId, workerId, sessionId: '',
});
let edgeCount = 0; // agent_imports: (parent_agent_id, position) is unique
async function importEdge(parentId: string, childId: string) {
  await db.agentOrgGrant.upsert({
    where: { orgId_agentId: { orgId: org.id, agentId: childId } },
    create: { orgId: org.id, agentId: childId, activatedAt: new Date(), revokedAt: null },
    update: { activatedAt: new Date(), revokedAt: null },
  });
  await db.agentImport.create({
    data: { parentAgentId: parentId, importedAgentId: childId, position: 100 + (edgeCount++), required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: childId },
  });
}
const run = async (argv: string[]) => {
  const lines: string[] = [];
  const code = await main(argv, { env: { DATABASE_URL: TEST_URL }, log: (l) => lines.push(l) });
  return { code, lines };
};
const zero = 'make=0 revive=0 remark=0 strand=0 strand_named=0 strand_held=0 strand_host=0 strand_live_grants=0';

/**
 * The world every case starts from: Alpha installed by row before W3 (no Worker); Beta uninstalled before W3, its named, held
 * host Worker Iris left behind holding a live grant; Gamma installed after W3 (row and default Worker); Delta installed only
 * by import through Gamma, with a cast Worker; Eps's leftover Worker in a deleted App.
 */
let A: { id: string }, B: { id: string }, G: { id: string }, D: { id: string }, E: { id: string };
let iris: { id: string }, grant: string, deltaWorker: { id: string }, closed: { id: string };
async function seed() {
  [A, B, G, D, E] = [await agent('Alpha'), await agent('Beta'), await agent('Gamma'), await agent('Delta'), await agent('Eps')];
  await preW3Row(A.id);
  iris = await preW3Worker(B.id, 'Iris', { heldByUserId: admin.id, heldAt: new Date() });
  grant = await insertGrantUnguarded(world(B.id, iris.id), { user_id: null, worker_id: iris.id, activated_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
  await M.installAgentIntoApp({}, { appRef: app.id, agentRef: G.id }, ctx());
  await importEdge(G.id, D.id);
  deltaWorker = await preW3Worker(D.id, 'Dara');
  closed = await db.app.create({ data: { organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone`, deletedAt: new Date() } });
  await preW3Worker(E.id, 'Eli', {}, closed.id);
}

beforeAll(() => {
  if (!isTestDatabase(TEST_URL)) throw new Error('the backfill test runs only against a hadron_test database');
});
beforeEach(async () => {
  await cleanDb(db);
  await ensureTestAction();
  admin = await db.user.create({ data: { handle: `bf-${generateId()}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { name: 'Backfill workers', urn: `bf-${generateId().toLowerCase()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await seed();
});
afterEach(() => { delete installWorkersHooks.beforeWorkerWrite; });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('#8877 backfill of the installs that predate W3', () => {
  it('the dry run counts what it would do, with the QAGM = b strand receipt, and writes nothing', async () => {
    const before = await db.worker.findMany({ orderBy: { id: 'asc' } });
    const { code, lines } = await run([]);
    expect(code).toBe(0);
    // Pairs: Alpha, Beta, Gamma (rows or live Workers in the live App), Delta (live Worker); Eps's App is deleted.
    expect(lines).toEqual([`${TAG} dry_run pairs=4 make=1 revive=0 remark=0 strand=1 strand_named=1 strand_held=1 strand_host=1`
      + ' strand_live_grants=1 derived_skipped=1 deleted_app_skipped=1']);
    expect(await db.worker.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('(a) every row install in a live App gets one non-retired default Worker; the one W3 made is not doubled', async () => {
    expect(await liveOf(A.id)).toHaveLength(0);
    const gammaBefore = (await liveOf(G.id)).map((w) => w.id);
    const { code } = await run(['--apply']);
    expect(code).toBe(0);
    const alpha = await liveOf(A.id);
    expect(alpha).toHaveLength(1);
    expect(alpha[0]).toMatchObject({ name: null, runBy: 'PLATFORM', slug: alpha[0].id, viaImportOfAgentId: null, strandedAt: null, retiredReason: null });
    expect((await liveOf(G.id)).map((w) => w.id)).toEqual(gammaBefore);
    const rows = await db.appAgent.findMany({ where: { app: { deletedAt: null } } });
    for (const r of rows) expect(await installedByWorkers(r.agentId, r.appId)).toBe(true);
  });

  it('(b) a Worker of an Agent uninstalled before W3 is stranded, not retired: name, hold and grant kept; its pair reads not installed', async () => {
    expect(await installedByWorkers(B.id)).toBe(true); // the stale answer W6a would give without (b)
    await run(['--apply']);
    const w = await db.worker.findUniqueOrThrow({ where: { id: iris.id } });
    expect(w).toMatchObject({ retiredAt: null, retiredReason: null, name: 'Iris', heldByUserId: admin.id });
    expect(w.strandedAt).not.toBeNull();
    expect(await grantLive(grant)).toBe(true); // cor:acl:140:03: stranding ends nothing
    expect(await installedByWorkers(B.id)).toBe(false);
    expect(await resolveUnfilteredAppInstallation(db, app.id, B.id)).toBeNull();
  });

  it('leaves alone what is not its own: an import-only pair (W5) and a deleted App', async () => {
    await preW3Row(B.id, closed.id); // #9127 LOCAL P3: a row install in a deleted App gets no Worker
    const [delta, eli] = [await db.worker.findUniqueOrThrow({ where: { id: deltaWorker.id } }), await liveOf(E.id, closed.id)];
    const { lines } = await run(['--apply']);
    expect(lines[1]).toBe(`${TAG} applied pairs=4 made=1 revived=0 stranded=1 derived_skipped=1 deleted_meanwhile=0`);
    expect(await db.worker.findUniqueOrThrow({ where: { id: deltaWorker.id } })).toEqual(delta);
    expect(await liveOf(E.id, closed.id)).toEqual(eli);
    expect(await workersOf(B.id, closed.id)).toHaveLength(0);
  });

  it('a second run changes nothing', async () => {
    await run(['--apply']);
    const after = await db.worker.findMany({ orderBy: { id: 'asc' } });
    const again = await run(['--apply']);
    expect(again.lines).toEqual([
      `${TAG} before pairs=3 ${zero} derived_skipped=1 deleted_app_skipped=1`,
      `${TAG} applied pairs=3 made=0 revived=0 stranded=0 derived_skipped=1 deleted_meanwhile=0`,
    ]);
    expect(await db.worker.findMany({ orderBy: { id: 'asc' } })).toEqual(after);
  });

  it('a reinstall clears the stranded mark (#8876): the same Worker, no new one', async () => {
    await run(['--apply']);
    await M.installAgentIntoApp({}, { appRef: app.id, agentRef: B.id }, ctx());
    expect((await liveOf(B.id)).map((w) => [w.id, w.strandedAt])).toEqual([[iris.id, null]]);
    expect(await installedByWorkers(B.id)).toBe(true);
  });

  it('makes each default Worker under the pair lock (QAFT = b: the backfill is a writer like any install)', async () => {
    const held: Array<{ appId: string; agentId: string; locked: boolean }> = [];
    installWorkersHooks.beforeWorkerWrite = async ({ appId, agentId }) => {
      const [{ ok }] = await db.$transaction((t) => t.$queryRaw<Array<{ ok: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`install-workers:${appId}:${agentId}`}, 0)) AS ok`);
      held.push({ appId, agentId, locked: !ok });
    };
    await run(['--apply']);
    expect(held).toEqual([{ appId: app.id, agentId: A.id, locked: true }]);
  });

  it('the read-only preflight SQL (the production count) agrees with the dry run, edge cases included', async () => {
    // Beyond the seed: a row install with only an UNINSTALL Worker (revive); a row install whose Worker carries a stale mark
    // (remark); a deleted Agent's row with a live Worker (no witness: strand); an import whose child is deleted (no witness);
    // a stranded Worker's ended grant (not counted live).
    const [r, s, x, p, c] = [await agent('Rho'), await agent('Sig'), await agent('Xi'), await agent('Pi'), await agent('Chi')];
    await preW3Row(r.id);
    await preW3Worker(r.id, 'Rhea', { retiredAt: new Date(), retiredReason: 'UNINSTALL' });
    await preW3Row(s.id);
    await preW3Worker(s.id, 'Sol', { strandedAt: new Date(), viaImportOfAgentId: p.id });
    await preW3Row(x.id);
    const xw = await preW3Worker(x.id, 'Xan', { runBy: 'PLATFORM' });
    await db.agent.update({ where: { id: x.id }, data: { deletedAt: new Date() } });
    await insertGrantUnguarded(world(x.id, xw.id), { user_id: null, worker_id: xw.id, activated_at: raw(`${DB_NOW} - interval '2 hour'`), expires_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
    await preW3Row(p.id);
    await importEdge(p.id, c.id);
    await preW3Worker(c.id, 'Cy');
    await db.agent.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
    // #9127 BLIND F4: one hop is the definition (no recursive fold), and the witness is licence-free. Pi (row) imports Tau,
    // Tau imports Ups: Ups has no witness. Pi imports Phi under a revoked licence: still a witness. A departed grant is not live.
    const [tau, ups, phi] = [await agent('Tau'), await agent('Ups'), await agent('Phi')];
    await importEdge(p.id, tau.id);
    await importEdge(tau.id, ups.id);
    const upsWorker = await preW3Worker(ups.id, 'Uma');
    await insertGrantUnguarded(world(ups.id, upsWorker.id), { user_id: null, worker_id: upsWorker.id, activated_at: raw(`${DB_NOW} - interval '1 hour'`), holder_departed_at: raw(DB_NOW) } as never);
    await importEdge(p.id, phi.id);
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId: org.id, agentId: phi.id } }, data: { revokedAt: new Date() } });
    await preW3Worker(phi.id, 'Fay');
    // #9127 SECOND P3: a no-witness pair with one stranded and one unstranded Worker strands only the second; a deleted App's
    // pair that has both a row and a Worker is counted once in deleted_app_skipped, and one with only a row is counted too (with
    // Eps's leftover Worker: 3).
    const om = await agent('Omi');
    await preW3Worker(om.id, 'Ola', { strandedAt: new Date() });
    await preW3Worker(om.id, 'Oto');
    await preW3Row(r.id, closed.id);
    await preW3Worker(r.id, 'Ria', {}, closed.id);
    await preW3Row(s.id, closed.id);
    const { lines } = await run([]);
    const fields = Object.fromEntries(lines[0].split(' ').slice(2).map((kv) => kv.split('=')).map(([k, v]) => [k, Number(v)]));
    const sql = readFileSync(new URL('./preflight/8877-install-workers-backfill.sql', import.meta.url), 'utf8');
    const [row] = await db.$queryRawUnsafe<Array<Record<string, bigint | number>>>(sql);
    expect(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]))).toEqual(fields);
    expect(fields).toMatchObject({ revive: 1, remark: 1, strand: 5, strand_live_grants: 1, derived_skipped: 2, deleted_app_skipped: 3 });
  });

  it('an uninstalled App is in scope (#9127 BLIND F2: its reinstall reads its pairs installed again); its import-only Workers are not stranded', async () => {
    const off = await db.app.create({ data: { organizationId: org.id, name: 'Off', urn: `${org.urn}:off` } });
    await preW3Row(A.id, off.id);
    const left = await preW3Worker(B.id, 'Lea', {}, off.id);
    await preW3Row(G.id, off.id);
    const imported = await preW3Worker(D.id, 'Dot', {}, off.id); // Gamma imports Delta: W5's, though the reader hides it now
    await db.app.update({ where: { id: off.id }, data: { uninstalledAt: new Date() } });
    await run(['--apply']);
    expect((await liveOf(A.id, off.id)).map((w) => [w.name, w.runBy])).toEqual([[null, 'PLATFORM']]);
    expect((await db.worker.findUniqueOrThrow({ where: { id: left.id } })).strandedAt).not.toBeNull();
    expect(await db.worker.findUniqueOrThrow({ where: { id: imported.id } })).toMatchObject({ retiredAt: null, strandedAt: null });
  });

  it('judges the import-only skip under the install lock (#9127 BLIND F3): a row replaced by an import meanwhile makes no Worker', async () => {
    // Alpha's only row in its own App; Gamma installed there too. Hold that App row FOR UPDATE on another connection, and while
    // the backfill waits, replace Alpha's row by an import edge from Gamma. Read without the lock, the witness would still be the
    // row, and the reconcile would then make a derived Worker (W5's).
    const solo = await db.app.create({ data: { organizationId: org.id, name: 'Solo', urn: `${org.urn}:solo` } });
    await preW3Row(A.id, solo.id);
    await M.installAgentIntoApp({}, { appRef: solo.id, agentRef: G.id }, ctx());
    expect(A.id < G.id).toBe(true); // Alpha is the App's first pair, so the backfill reaches it while the hold is on
    await db.agentOrgGrant.upsert({
      where: { orgId_agentId: { orgId: org.id, agentId: A.id } },
      create: { orgId: org.id, agentId: A.id, activatedAt: new Date() }, update: {},
    });
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM apps WHERE id = $1 FOR UPDATE', [solo.id]);
      const running = run(['--apply']);
      await new Promise((r) => setTimeout(r, 1500));
      await other.query('DELETE FROM app_agents WHERE app_id = $1 AND agent_id = $2', [solo.id, A.id]);
      await other.query(`INSERT INTO agent_imports (parent_agent_id, imported_agent_id, position, required, agent_org_grant_org_id,
        agent_org_grant_agent_id, created_at) VALUES ($1, $2, 900, true, $3, $2, now())`, [G.id, A.id, org.id]);
      await other.query('COMMIT');
      expect((await running).code).toBe(0);
    } finally {
      await other.end();
    }
    expect(await liveOf(A.id, solo.id)).toHaveLength(0);
  });

  it('re-checks the App under the install lock (#9127 SECOND P3): an App deleted while the backfill waits gets no Worker', async () => {
    const doomed = await db.app.create({ data: { organizationId: org.id, name: 'Doomed', urn: `${org.urn}:doomed` } });
    await preW3Row(A.id, doomed.id);
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    let result: { code: number; lines: string[] };
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM apps WHERE id = $1 FOR UPDATE', [doomed.id]);
      const running = run(['--apply']);
      await new Promise((r) => setTimeout(r, 1500));
      await other.query('UPDATE apps SET deleted_at = now() WHERE id = $1', [doomed.id]);
      await other.query('COMMIT');
      result = await running;
    } finally {
      await other.end();
    }
    expect(result.code).toBe(0);
    expect(result.lines[1]).toMatch(/ deleted_meanwhile=1$/);
    expect(await workersOf(A.id, doomed.id)).toHaveLength(0);
  });

  it('refuses unknown arguments and a missing URL', async () => {
    expect((await run(['--force'])).code).toBe(2);
    expect(await main([], { env: {}, log: () => {} })).toBe(2);
  });
});
