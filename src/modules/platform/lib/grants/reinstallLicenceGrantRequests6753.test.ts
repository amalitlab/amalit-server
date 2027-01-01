/**
 * #6753 (cor:acl:140:01, cor:dmo:050:06 / :07 / :21; the spec FIT on the issue): `reinstallApp` owes the grant requests of an agent that
 * became installed WHILE the App was uninstalled by a LICENCE, not only by an import edge. An imported agent counts as installed from the
 * LATEST of its import, its importer's install and its licence (several importers: the earliest result); it is owed when that time is
 * after the uninstall. The licence time counts only for an agent of ANOTHER organization (an own-organization agent needs no licence row,
 * `orgAgentLicenseUsable`). Sibling of reinstallGrantRequests5547.test.ts, end to end through `reinstallAppWithGrantReport`.
 *
 * Red on main for the stated reason (the licence time is not read: a DERIVED row is owed only when its edges' time is after the uninstall):
 *   (1) edge older than the uninstall, licence granted during it: written once, reported; (5) the pending twin of that case; (6) the repeat.
 * Passing on main by design, they guard the fix's own conditions and are proven by mutants (see the PR):
 *   (2) edge and licence both older; (3) own-organization agent licensed during the uninstall; (4) licensed and revoked during it;
 *   (7) the import is the later of the two times.
 * Added after the fix (#7520), so it passes on main: (8) the licence row is older than the uninstall and activated during it; it is the
 * only case that fails when the licence start stops reading `activatedAt`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentImport, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { upsertPlatformActions } from './actions.js';
import { writeInstallGrantRequests } from './installRequests.js';

const M = resolvers.Mutation as any;
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;
/** The uninstall stamp is the application clock, the licence row's time the database's: keep every step in its own millisecond. */
const tick = () => new Promise((r) => setTimeout(r, 8));

type Ag = { id: string; mem: string };
let orgId: string; let orgUrn: string; let otherOrgId: string; let otherUrn: string; let admin: string; let appId: string;

async function agent(slug: string, owner: { id: string; urn: string }): Promise<Ag> {
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: owner.id, name: slug, urn: `${owner.urn}:${slug}-system` } });
  const a = await db.agent.create({ data: { id: generateId(), organizationId: owner.id, name: slug, urn: `${owner.urn}:${slug}`, visibility: 'PUBLIC', systemMemoryId: mem.id } });
  return { id: a.id, mem: mem.id };
}
const node = async (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x', ...extra } })).id;
async function withRequest(a: Ag, loc = 'daily'): Promise<string> {
  const entry = await node(a.mem, `processes:${loc}`);
  await node(a.mem, `grant-requests:${loc}`, {
    objectType: 'grant-request', content: `Needs to schedule ${loc}`, properties: { action: 'schedule.create', values: { entryNode: entry } },
  });
  return entry;
}
const grantsOf = (agentId: string) => db.grant.findMany({ where: { agentId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const uninstall = () => M.uninstallApp(null, { ref: appId }, ctxOf(admin));
const reinstall = () => M.reinstallAppWithGrantReport(null, { ref: appId }, ctxOf(admin));

/**
 * A parent of the OTHER organization, installed by row in the App; its imported child (also of the other organization, so a foreign
 * agent to the App's organization) carries one grant request. The edge's own licence is the other organization's (the FK), so the App's
 * organization has NO licence to the child until a test grants one.
 */
async function foreignParentAndChild() {
  const parent = await agent('parent', { id: otherOrgId, urn: otherUrn }); const child = await agent('child', { id: otherOrgId, urn: otherUrn });
  await createDbAgentOrgGrant(db, otherOrgId, child.id);
  await db.appAgent.create({ data: { appId, agentId: parent.id } });
  const entry = await withRequest(child);
  return { parent, child, entry };
}
const licence = (agentId: string) => createDbAgentOrgGrant(db, orgId, agentId);

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o6753', urn: `o6753-${sfx}.example` } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'p6753', urn: `p6753-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn; otherOrgId = other.id; otherUrn = other.urn;
  admin = (await db.user.create({ data: { id: generateId(), handle: `adm-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'A', urn: `${orgUrn}:a`, organizationId: orgId } })).id;
});

describe('#6753 reinstallApp writes the owed grant requests of an agent licensed while the App was uninstalled', () => {
  it('(1) the edge is older than the uninstall and the licence is granted during it: the reinstall writes each request once, pending, and reports it', async () => {
    const { parent, child, entry } = await foreignParentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await tick(); await uninstall(); await tick();
    await licence(child.id);
    expect(await grantsOf(child.id)).toEqual([]);
    const result = await reinstall();
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ appId, agentId: child.id, action: 'schedule.create', values: { entryNode: entry }, activatedAt: null, revokedAt: null });
    expect(await db.grantEvent.findMany({ where: { grantId: rows[0]!.id } })).toMatchObject([{ action: 'CREATE', actorUserId: admin }]);
    const request = await db.node.findFirstOrThrow({ where: { memoryId: child.mem, loc: 'grant-requests:daily' }, select: { id: true } });
    expect(result.grantRequests.written).toEqual([{ appId, requestNodeId: request.id, grantId: rows[0]!.id }]);
    expect(result.grantRequests.alreadyPending).toEqual([]);
    expect(result.grantRequests.skipped).toEqual([]);
  });

  it('(2) the edge and the licence are both older than the uninstall: nothing is written or reported, also when the earlier grant was revoked', async () => {
    const { parent, child } = await foreignParentAndChild();
    await licence(child.id); await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    const [before] = await grantsOf(child.id);
    expect(before).toBeDefined();
    await db.$executeRaw`UPDATE grants SET revoked_at = clock_timestamp(), revoked_by = ${admin} WHERE id = ${before!.id}`;
    await tick(); await uninstall(); await tick();
    const result = await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual([before!.id]);
    expect(result.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(3) an agent of the App\'s own organization that gets a licence row during the uninstall is not new: nothing is written', async () => {
    const parent = await agent('own-parent', { id: orgId, urn: orgUrn }); const child = await agent('own-child', { id: orgId, urn: orgUrn });
    await createDbAgentOrgGrant(db, orgId, child.id); // the edge's FK needs the row: so make the row's time the thing under test
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    await withRequest(child);
    await createDbAgentImport(db, parent.id, child.id);
    await tick(); await uninstall(); await tick();
    // The row is replaced during the uninstall: an own-organization agent is usable without one, so a newer row must not read as a new install.
    await db.$executeRaw`UPDATE agent_org_grants SET created_at = clock_timestamp() WHERE org_id = ${orgId} AND agent_id = ${child.id}`;
    const result = await reinstall();
    expect(await grantsOf(child.id)).toEqual([]);
    expect(result.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(4) a licence granted and revoked again during the uninstall: nothing is written', async () => {
    const { parent, child } = await foreignParentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await tick(); await uninstall(); await tick();
    await createDbAgentOrgGrant(db, orgId, child.id, { revokedAt: new Date() });
    const result = await reinstall();
    expect(await grantsOf(child.id)).toEqual([]);
    expect(result.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(5) a matching pending grant already exists: alreadyPending, and no second row', async () => {
    const { parent, child } = await foreignParentAndChild();
    await licence(child.id); await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    const [pending] = await grantsOf(child.id);
    expect(pending).toBeDefined();
    await tick(); await uninstall(); await tick();
    // The App's licence is replaced during the uninstall (a new row, a new start): the agent reads as newly installed by it.
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId, agentId: child.id } }, data: { createdAt: new Date() } });
    const result = await reinstall();
    expect(result.grantRequests.written).toEqual([]);
    expect(result.grantRequests.alreadyPending).toHaveLength(1);
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual([pending!.id]);
  });

  it('(6) a second reinstall writes nothing more', async () => {
    const { parent, child } = await foreignParentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await tick(); await uninstall(); await tick();
    await licence(child.id);
    await reinstall();
    const once = (await grantsOf(child.id)).map((g) => g.id);
    expect(once).toHaveLength(1);
    const again = await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual(once);
    expect(again.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(7) the licence is older than the uninstall and the edge is published during it: the later time, the edge\'s, makes it owed', async () => {
    const { parent, child } = await foreignParentAndChild();
    await licence(child.id);
    await tick(); await uninstall(); await tick();
    await createDbAgentImport(db, parent.id, child.id);
    const result = await reinstall();
    expect(await grantsOf(child.id)).toHaveLength(1);
    expect(result.grantRequests.written).toHaveLength(1);
  });

  it('(8) the licence row is older than the uninstall and activated during it: the activation is the start, so the request is written once', async () => {
    const { parent, child } = await foreignParentAndChild();
    await createDbAgentOrgGrant(db, orgId, child.id, { activatedAt: null });
    await createDbAgentImport(db, parent.id, child.id);
    await tick(); await uninstall(); await tick();
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId, agentId: child.id } }, data: { activatedAt: new Date() } });
    const result = await reinstall();
    expect(await grantsOf(child.id)).toHaveLength(1);
    expect(result.grantRequests.written).toHaveLength(1);
    expect(result.grantRequests.alreadyPending).toEqual([]);
    expect(result.grantRequests.skipped).toEqual([]);
  });
});
