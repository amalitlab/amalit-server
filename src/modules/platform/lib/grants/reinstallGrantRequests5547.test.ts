/**
 * #5547 (cor:acl:140:01; Holger 2026-11-22, item 5): `reinstallApp` is an install for the import edges that become installed by it, so it
 * writes THEIR agents' grant requests as new pending grants. Sibling of installGrantRequests4175.test.ts, end to end through the mutation.
 *
 * Pins:
 *   (A) an import edge published while the App was uninstalled: the reinstall writes the imported agent's pending grant (red on main:
 *       the door never calls the machinery);
 *   (B) an edge that predates the uninstall is never re-written: a pending grant stays the only one (the twin rule, item 4), and a
 *       pair whose earlier grant ended gets no new one either (an ended grant is no duplicate, so only the "newly installed" scope holds it);
 *   (C) a reinstall of an App that is already installed is a no-op, and a second reinstall writes nothing more;
 *   (D) the grant's holder, requester, terms and CREATE actor are the install door's (the person who reinstalled is the actor).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, getNamedType, isNonNullType } from 'graphql';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentImport, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { upsertPlatformActions } from './actions.js';
import { writeInstallGrantRequests } from './installRequests.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;

type Ag = { id: string; mem: string };
let orgId: string; let orgUrn: string; let admin: string; let appId: string;

async function agent(slug: string): Promise<Ag> {
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}-system` } });
  const a = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
  await createDbAgentOrgGrant(db, orgId, a.id);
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
const reinstall = () => M.reinstallApp(null, { ref: appId }, ctxOf(admin));
/** A parent installed by row in the App; its imported child carries one grant request. */
async function parentAndChild() {
  const parent = await agent('parent'); const child = await agent('child');
  await db.appAgent.create({ data: { appId, agentId: parent.id } });
  const entry = await withRequest(child);
  return { parent, child, entry };
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o5547', urn: `o5547-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn;
  admin = (await db.user.create({ data: { id: generateId(), handle: `adm-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'A', urn: `${orgUrn}:a`, organizationId: orgId } })).id;
});

describe('#5547 reinstallApp writes the owed grant requests of the edges it installs', () => {
  it('(A) an import edge published while the App was uninstalled: the reinstall writes the imported agent\'s pending grant', async () => {
    const { parent, child, entry } = await parentAndChild();
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    expect(await grantsOf(child.id)).toEqual([]);
    await reinstall();
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ appId, agentId: child.id, action: 'schedule.create', values: { entryNode: entry }, activatedAt: null, revokedAt: null });
    expect(await db.grantEvent.findMany({ where: { grantId: rows[0]!.id } })).toMatchObject([{ action: 'CREATE', actorUserId: admin }]);
  });

  it('(B1) an edge that predates the uninstall: its pending grant stays the only one', async () => {
    const { parent, child } = await parentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    const [before] = await grantsOf(child.id);
    expect(before).toBeDefined();
    await uninstall();
    await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual([before!.id]);
  });

  it('(B2) an edge that predates the uninstall, its earlier grant ended: the reinstall writes no new one (the pair was not newly installed)', async () => {
    const { parent, child } = await parentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    const [before] = await grantsOf(child.id);
    await db.$executeRaw`UPDATE grants SET revoked_at = clock_timestamp(), revoked_by = ${admin} WHERE id = ${before!.id}`;
    await uninstall();
    await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual([before!.id]);
  });

  it('(C) reinstalling an installed App, or reinstalling twice, writes nothing more', async () => {
    const { parent, child } = await parentAndChild();
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    await reinstall();
    const once = (await grantsOf(child.id)).map((g) => g.id);
    expect(once).toHaveLength(1);
    await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual(once);
  });

  it('(D) an agent installed by row, an edge-less App, and an unrequesting child write nothing', async () => {
    const parent = await agent('p2'); const quiet = await agent('quiet');
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    await uninstall();
    await createDbAgentImport(db, parent.id, quiet.id);
    await reinstall();
    expect(await grantsOf(parent.id)).toEqual([]);
    expect(await grantsOf(quiet.id)).toEqual([]);
  });

  it('(E) an agent row added while the App was uninstalled is not an import edge: the reinstall writes nothing for it', async () => {
    const direct = await agent('direct');
    await withRequest(direct);
    await uninstall();
    await db.appAgent.create({ data: { appId, agentId: direct.id } });
    await reinstall();
    expect(await grantsOf(direct.id)).toEqual([]);
  });

  it('(F) an agent derived before the uninstall that gains a second edge while uninstalled is not new: no re-grant once its earlier grant ended', async () => {
    const { parent, child } = await parentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    const [before] = await grantsOf(child.id);
    await db.$executeRaw`UPDATE grants SET revoked_at = clock_timestamp(), revoked_by = ${admin} WHERE id = ${before!.id}`;
    await uninstall();
    const other = await agent('other-parent');
    await db.appAgent.create({ data: { appId, agentId: other.id } });
    await createDbAgentImport(db, other.id, child.id); // a second edge, published while uninstalled
    await reinstall();
    expect((await grantsOf(child.id)).map((g) => g.id)).toEqual([before!.id]);
  });

  it('(H) an agent installed by row before the uninstall that gains an import edge while uninstalled is not new: no re-grant once its earlier grant ended', async () => {
    const parent = await agent('parent-h'); const direct = await agent('direct-h');
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    await db.appAgent.create({ data: { appId, agentId: direct.id } });
    await withRequest(direct);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [direct.id], triggeredByUserId: admin }));
    const [before] = await grantsOf(direct.id);
    await db.$executeRaw`UPDATE grants SET revoked_at = clock_timestamp(), revoked_by = ${admin} WHERE id = ${before!.id}`;
    await uninstall();
    await createDbAgentImport(db, parent.id, direct.id); // an edge published while uninstalled; the row install shadows it
    await reinstall();
    expect((await grantsOf(direct.id)).map((g) => g.id)).toEqual([before!.id]);
  });

  it('(G) reinstalling an App that was never uninstalled is a no-op that writes nothing', async () => {
    const { parent, child } = await parentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await reinstall();
    expect(await grantsOf(child.id)).toEqual([]);
  });
});

/**
 * The report half (#5547, #5525's shape): `reinstallApp` keeps returning Boolean!, and its successor `reinstallAppWithGrantReport`
 * returns the App and the install report (written / alreadyPending / skipped, each entry naming its App), filtered to Apps the caller
 * manages (cor:acl:140:05); the writes happen for any caller who passes the reinstall gate.
 */
describe('#5547 reinstallAppWithGrantReport', () => {
  const reinstallReport = (ctx: Context = ctxOf(admin)) => M.reinstallAppWithGrantReport(null, { ref: appId }, ctx);

  it('(R1) the contract: ref in, App (null when unreadable) and InstallGrantRequestsReport! out; reinstallApp stays Boolean!', () => {
    const fields = buildSchema(typeDefs).getMutationType()!.getFields();
    const door = fields.reinstallAppWithGrantReport;
    expect(door).toBeDefined();
    expect(isNonNullType(door!.type)).toBe(true);
    const payload: any = getNamedType(door!.type);
    expect(payload.name).toBe('ReinstallAppWithGrantReportPayload');
    expect(String(payload.getFields().app.type)).toBe('App');
    expect(String(payload.getFields().grantRequests.type)).toBe('InstallGrantRequestsReport!');
    expect(door!.args.map((a) => [a.name, String(a.type)])).toEqual(fields.reinstallApp!.args.map((a) => [a.name, String(a.type)]));
    expect(String(fields.reinstallApp!.type)).toBe('Boolean!');
  });

  it('(R2) the newly derived pair is reported as written, naming its App and the grant it wrote', async () => {
    const { parent, child } = await parentAndChild();
    const request = await db.node.findFirstOrThrow({ where: { memoryId: child.mem, loc: 'grant-requests:daily' }, select: { id: true } });
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    const result = await reinstallReport();
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(result.app.id).toBe(appId);
    expect(result.app.uninstalledAt ?? null).toBeNull();
    expect(result.grantRequests.alreadyPending).toEqual([]);
    expect(result.grantRequests.skipped).toEqual([]);
    expect(result.grantRequests.written).toEqual([{ appId, requestNodeId: request.id, grantId: rows[0]!.id }]);
  });

  it('(R3) a request with no registered action is reported skipped, naming its App, with the request node unchanged', async () => {
    const parent = await agent('parent-r3'); const child = await agent('child-r3');
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    const free = await node(child.mem, 'grant-requests:free', { objectType: 'grant-request', content: 'Wants something', properties: {} });
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    const result = await reinstallReport();
    expect(result.grantRequests.skipped).toEqual([{ appId, requestNodeId: free, reason: 'NO_ACTION' }]);
    expect(result.grantRequests.written).toEqual([]);
    expect(await grantsOf(child.id)).toEqual([]);
  });

  it('(R4) a pair installed before the uninstall is not reported, and a repeat reports nothing more', async () => {
    const { parent, child } = await parentAndChild();
    await createDbAgentImport(db, parent.id, child.id);
    await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [child.id], triggeredByUserId: admin }));
    await uninstall();
    const first = await reinstallReport();
    expect(first.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
    const second = await reinstallReport();
    expect(second.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(child.id)).toHaveLength(1);
  });

  it('(R5) a caller who passes the reinstall gate but does not manage the App for grants gets the write and an empty report', async () => {
    const { parent, child } = await parentAndChild();
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    const asWorker = { ...ctxOf(admin), sessionBindingRefused: true } as Context;
    const result = await reinstallReport(asWorker);
    expect(result.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(child.id)).toHaveLength(1);
  });

  it('(R6) the refusals are reinstallApp\'s: a stranger gets the one denial and nothing is written', async () => {
    const { parent, child } = await parentAndChild();
    await uninstall();
    await createDbAgentImport(db, parent.id, child.id);
    const stranger = (await db.user.create({ data: { id: generateId(), handle: `str-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
    await expect(reinstallReport(ctxOf(stranger))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await grantsOf(child.id)).toEqual([]);
  });

  it('(R7) #6717 acceptance 11: a platform admin reinstalls a person\'s App through the successor: the reinstall happens, the report is empty, the returned App projects only what its own gates give them', async () => {
    const { ApolloServer } = await import('@apollo/server');
    const owner = (await db.user.create({ data: { id: generateId(), handle: `own-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
    const pat = (await db.user.create({ data: { id: generateId(), handle: `pat-${generateId().slice(-8)}`, roles: ['ADMIN'] } })).id;
    const mine = await db.app.create({ data: { id: generateId(), name: 'Mine', urn: `own-${generateId().slice(-8)}:mine`, ownerUserId: owner } });
    const parent = await agent('parent-r7'); const child = await agent('child-r7');
    await db.appAgent.create({ data: { appId: mine.id, agentId: parent.id } });
    await withRequest(child);
    await db.app.update({ where: { id: mine.id }, data: { uninstalledAt: new Date(Date.now() - 60_000) } });
    await createDbAgentImport(db, parent.id, child.id);
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    try {
      const run = async (query: string) => {
        const r = await server.executeOperation({ query, variables: { ref: mine.id } }, { contextValue: { ...ctxOf(pat), roles: ['ADMIN'] } as Context });
        if (r.body.kind !== 'single') throw new Error('unexpected incremental result');
        return r.body.singleResult;
      };
      const fields = 'id name keys { id } members { userId } canDelete';
      const before = await run(`query($ref: ID!) { app(ref: $ref) { ${fields} } }`);
      const res = await run(`mutation($ref: ID!) { reinstallAppWithGrantReport(ref: $ref) { app { ${fields} } grantRequests { written { appId } alreadyPending { appId } skipped { appId } } } }`);
      expect(res.errors).toBeUndefined();
      const out = (res.data as any).reinstallAppWithGrantReport;
      expect(out.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
      // A person's App has no derived installs (they need an organization's App), so the reinstall owes nothing there; the pin is that the call is admitted and the report empty.
      expect(await grantsOf(child.id)).toEqual([]);
      expect((await db.app.findUniqueOrThrow({ where: { id: mine.id } })).uninstalledAt).toBeNull();
      // The App comes back only to a caller who may read it: Pat may not (Query.app answers them Forbidden), so nothing of it travels back.
      expect((before.errors ?? []).length).toBe(1);
      expect(out.app).toBeNull();
    } finally { await server.stop(); }
  });
});
