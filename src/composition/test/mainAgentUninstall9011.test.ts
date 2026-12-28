/**
 * #9011 (epic #6382; QAHN, Holger 2026-12-26 23:21Z: "you can't uninstall the main agent from an app"; QAIP = a, 2026-12-27
 * 16:18Z: refuse always): uninstalling an App's main Agent is refused, through `uninstallAgentFromApp` and the deprecated
 * `removeAgentFromApp` alike, also when it is the App's only Agent. The way out is `setAppMainAgent` naming another Agent installed
 * by its own row (installed first if there is none), then the uninstall.
 *
 * - An Agent present only by import, or a deleted Agent whose row survived an App's uninstall, cannot be named the main Agent; the
 *   way out then starts with installing one that can.
 * - What still clears the main Agent: a hard delete of the Agent (its owner's account erased), and an Agent deleted while its
 *   App was uninstalled, read after the App is reinstalled (gate delta 2).
 * - The check reads `main_agent_id` under the App's lock, so an uninstall that waited for `setAppMainAgent` is judged on the
 *   main Agent it named (gate delta 3).
 * - The refusal names nothing the caller did not send (gate delta 4).
 *
 * Real resolvers over real Postgres.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { erasePersonOwnedData } from '../../modules/platform/controller/operations/erasePersonData.js';
import { resolveAppInstallation } from '../../modules/platform/lib/appInstallations.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const M = resolvers.Mutation as any;

const REFUSED = 'MAIN_AGENT_UNINSTALL_REFUSED';
const SENTINEL = 'ZZ-HIDDEN-MAIN-9011';
let org: { id: string; urn: string };
let foreign: { id: string; urn: string };
let admin: { id: string };
let reader: { id: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;
const POLICY = { maxMembers: 'unlimited', memberRoles: ['owner', 'member', 'viewer'], selfJoinRole: 'member' };

let n = 0;
async function agent(name: string, o = org, extra: Record<string, unknown> = {}) {
  return db.agent.create({
    data: { id: generateId(), organizationId: o.id, name, urn: `${o.urn}:${name.toLowerCase()}-${n++}`, visibility: 'ORGANIZATION', installationPolicy: POLICY, ...extra },
  });
}
async function bareApp(name = 'App') {
  return db.app.create({ data: { id: generateId(), organizationId: org.id, name, urn: `${org.urn}:${name.toLowerCase()}-${n++}` } });
}
const main = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId }, select: { mainAgentId: true } })).mainAgentId;
const rows = async (appId: string) => (await db.appAgent.findMany({ where: { appId }, select: { agentId: true } })).map((r) => r.agentId).sort();
const install = (appId: string, agentId: string) => M.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx(admin.id));
const uninstall = (appId: string, agentRef: string, userId = admin.id) => M.uninstallAgentFromApp({}, { appRef: appId, agentRef }, ctx(userId));
const remove = (appId: string, agentRef: string) => M.removeAgentFromApp({}, { appRef: appId, agentRef }, ctx(admin.id));
const setMain = (appId: string, agentRef: string) => M.setAppMainAgent({}, { appRef: appId, agentRef }, ctx(admin.id));
async function refusal(p: Promise<unknown>): Promise<{ code?: string; message: string } | undefined> {
  try { await p; } catch (e) {
    return e instanceof GraphQLError ? { code: String(e.extensions.code), message: e.message } : { code: `THROWN:${(e as Error).name}`, message: (e as Error).message };
  }
  return undefined;
}
async function gqlAgent(appId: string) {
  const res = await server.executeOperation({ query: 'query($ref:ID!){app(ref:$ref){agentId agent{id} mainAgent{id} agents{id}}}', variables: { ref: appId } }, { contextValue: ctx(admin.id) });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  expect(res.body.singleResult.errors).toBeUndefined();
  return res.body.singleResult.data!.app as any;
}
/** Two Agents installed by their own rows, A first and so the main Agent. */
async function twoInstalled() {
  const app = await bareApp();
  const [a, b] = [await agent('A'), await agent('B')];
  await install(app.id, a.id); await install(app.id, b.id);
  expect(await main(app.id)).toBe(a.id);
  return { app, a, b };
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(0, 8).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'main-org', urn: `main-${s}.com` } });
  foreign = await db.organization.create({ data: { id: generateId(), name: 'vendor', urn: `vendor-${s}.com` } });
  admin = await db.user.create({ data: { id: generateId(), handle: `adm-${s}` }, select: { id: true } });
  reader = await db.user.create({ data: { id: generateId(), handle: `rdr-${s}` }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'OWNER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
});

describe('the main Agent of an App with other Agents is not uninstalled', () => {
  it('uninstallAgentFromApp refuses the main Agent and changes nothing; the other Agent uninstalls', async () => {
    const { app, a, b } = await twoInstalled();
    const r = await refusal(uninstall(app.id, a.id));
    expect(r?.code).toBe(REFUSED);
    expect(r?.message).toMatch(/setAppMainAgent/);
    expect(await main(app.id)).toBe(a.id);
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
    await uninstall(app.id, b.id);
    expect(await rows(app.id)).toEqual([a.id]);
    expect(await main(app.id)).toBe(a.id);
  });

  it('by URN as by ID', async () => {
    const { app, a } = await twoInstalled();
    expect((await refusal(uninstall(app.urn, a.urn)))?.code).toBe(REFUSED);
    expect(await main(app.id)).toBe(a.id);
  });

  it('after setAppMainAgent names the other Agent, the first uninstalls and the new main Agent stays', async () => {
    const { app, a, b } = await twoInstalled();
    await setMain(app.id, b.id);
    await uninstall(app.id, a.id);
    expect(await rows(app.id)).toEqual([b.id]);
    expect(await main(app.id)).toBe(b.id);
    expect((await refusal(uninstall(app.id, a.id)))).toBeUndefined(); // still idempotent once gone
  });

  it('the deprecated removeAgentFromApp refuses the same way', async () => {
    const { app, a, b } = await twoInstalled();
    expect((await refusal(remove(app.id, a.id)))?.code).toBe(REFUSED);
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
    await remove(app.id, b.id);
    expect(await rows(app.id)).toEqual([a.id]);
  });

  it('a caller who may not uninstall gets the existing refusal first', async () => {
    const { app, a, b } = await twoInstalled();
    expect((await refusal(uninstall(app.id, a.id, reader.id)))?.code).toBe('FORBIDDEN');
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
  });

  it('three Agents: the main Agent is refused, either other uninstalls', async () => {
    const { app, a, b } = await twoInstalled();
    const c = await agent('C');
    await install(app.id, c.id);
    expect((await refusal(uninstall(app.id, a.id)))?.code).toBe(REFUSED);
    await uninstall(app.id, c.id);
    expect((await refusal(uninstall(app.id, a.id)))?.code).toBe(REFUSED);
    await uninstall(app.id, b.id);
    expect(await rows(app.id)).toEqual([a.id]);
  });
});

describe('the main Agent is refused also when no other Agent can be named (QAIP = a)', () => {
  it('the App\'s only Agent is refused; installed beside it and named, another lets it go', async () => {
    const app = await bareApp();
    const a = await agent('A');
    await install(app.id, a.id);
    const r = await refusal(uninstall(app.id, a.id));
    expect(r?.code).toBe(REFUSED);
    expect(r?.message).toMatch(/install one first/);
    expect(await rows(app.id)).toEqual([a.id]);
    expect(await main(app.id)).toBe(a.id);
    const c = await agent('C');
    await install(app.id, c.id);
    await setMain(app.id, c.id);
    await uninstall(app.id, a.id);
    expect(await rows(app.id)).toEqual([c.id]);
    expect(await main(app.id)).toBe(c.id);
  });

  it('an Agent present only by import of the main Agent cannot be named, and the main Agent is refused', async () => {
    const app = await bareApp();
    const [parent, child] = [await agent('Parent'), await agent('Child')];
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: child.id, activatedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: parent.id, importedAgentId: child.id, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: child.id } });
    await install(app.id, parent.id);
    expect(await main(app.id)).toBe(parent.id);
    // The child is installed here by the import alone (BLIND F8): a derived installation, and no row of its own.
    expect(await resolveAppInstallation(db, app.id, child.id)).not.toBeNull();
    expect(await rows(app.id)).toEqual([parent.id]);
    expect((await refusal(setMain(app.id, child.id)))?.code).toBe('AGENT_NOT_INSTALLED');
    expect((await refusal(uninstall(app.id, parent.id)))?.code).toBe(REFUSED);
    expect(await rows(app.id)).toEqual([parent.id]);
    expect(await main(app.id)).toBe(parent.id);
  });

  it('the deprecated removeAgentFromApp refuses the App\'s only Agent too, and changes nothing (#9072)', async () => {
    const app = await bareApp();
    const a = await agent('A');
    await install(app.id, a.id);
    expect((await refusal(remove(app.id, a.id)))?.code).toBe(REFUSED);
    expect(await rows(app.id)).toEqual([a.id]);
    expect(await main(app.id)).toBe(a.id);
  });

  it('deleting the App is the way to drop its last Agent: deleteApp succeeds while the App has a main Agent (#9072)', async () => {
    const app = await bareApp();
    const a = await agent('A');
    await install(app.id, a.id);
    expect(await main(app.id)).toBe(a.id);
    expect(await M.deleteApp({}, { ref: app.id }, ctx(admin.id))).toBe(true);
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { deletedAt: true } })).deletedAt).not.toBeNull();
  });

  // BLIND F7 (#9014): an Agent deleted while its App was uninstalled keeps its row after the reinstall and can be neither
  // uninstalled nor named (both AGENT_NOT_FOUND). The main Agent is refused; the way out is a live Agent installed and named.
  it('a deleted Agent\'s row: the main Agent is refused, and an Agent installed and named lets it go', async () => {
    const { app, a, b } = await twoInstalled();
    expect(await M.uninstallApp({}, { ref: app.id }, ctx(admin.id))).toBe(true);
    expect(await M.deleteAgent({}, { ref: b.id }, ctx(admin.id))).toBe(true);
    expect(await M.reinstallApp({}, { ref: app.id }, ctx(admin.id))).toBe(true);
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
    expect((await refusal(setMain(app.id, b.id)))?.code).not.toBeUndefined();
    expect((await refusal(uninstall(app.id, a.id)))?.code).toBe(REFUSED);
    const c = await agent('C');
    await install(app.id, c.id);
    await setMain(app.id, c.id);
    await uninstall(app.id, a.id);
    expect(await rows(app.id)).toEqual([b.id, c.id].sort());
    expect(await main(app.id)).toBe(c.id);
  });
});

describe('what still leaves no main Agent (gate delta 2)', () => {
  it('erasing the account that owns the main Agent deletes it and clears the main Agent; B stays installed', async () => {
    const app = await bareApp();
    const owner = await db.user.create({ data: { id: generateId(), handle: `own-${generateId().slice(0, 8).toLowerCase()}` }, select: { id: true } });
    const a = await db.agent.create({
      data: { id: generateId(), ownerUserId: owner.id, name: 'Personal', urn: `${org.urn}:personal-${n++}`, visibility: 'PERSONAL', installationPolicy: POLICY },
    });
    const b = await agent('B');
    await db.appAgent.create({ data: { appId: app.id, agentId: a.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: b.id } });
    expect(await main(app.id)).toBe(a.id);
    await db.$transaction((tx) => erasePersonOwnedData(tx, owner.id), { timeout: 30_000 });
    expect(await db.agent.findUnique({ where: { id: a.id } })).toBeNull();
    expect(await main(app.id)).toBeNull();
    expect(await gqlAgent(app.id)).toEqual({ agentId: null, agent: null, mainAgent: null, agents: [{ id: b.id }] });
  });

  it('an Agent deleted while its App is uninstalled: after the reinstall the column still names it and App.agent reads null', async () => {
    const { app, a, b } = await twoInstalled();
    expect(await M.uninstallApp({}, { ref: app.id }, ctx(admin.id))).toBe(true);
    expect(await M.deleteAgent({}, { ref: a.id }, ctx(admin.id))).toBe(true);
    expect(await M.reinstallApp({}, { ref: app.id }, ctx(admin.id))).toBe(true);
    expect(await main(app.id)).toBe(a.id);
    expect(await gqlAgent(app.id)).toMatchObject({ agent: null, mainAgent: null });
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
  });
});

describe('the check reads the main Agent under the App\'s lock (gate delta 3)', () => {
  it('an uninstall of B that waited for setAppMainAgent(B) is judged on B as the main Agent: refused, B stays the main Agent', async () => {
    const { app, a, b } = await twoInstalled();
    let named!: Promise<unknown>;
    let uninstalled!: Promise<{ code?: string } | undefined>;
    await db.$transaction(async (tx) => {
      const holderPid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR UPDATE`;
      // setAppMainAgent takes the App's anchor, then waits here for the row; the uninstall's first reads see A as the main
      // Agent and it then waits behind setAppMainAgent for the anchor.
      named = setMain(app.id, b.id);
      await waitForLockWaitersBlockedBy(db, holderPid, 1);
      uninstalled = refusal(uninstall(app.id, b.id));
      await waitForLockWaitersBlockedBy(db, holderPid, 2);
    }, { timeout: 30_000 });
    await named;
    expect((await uninstalled)?.code).toBe(REFUSED);
    expect(await main(app.id)).toBe(b.id);
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
  });
});

describe('the refusal names nothing the caller did not send (gate delta 4)', () => {
  async function gqlUninstall(appRef: string, agentRef: string) {
    const res = await server.executeOperation(
      { query: 'mutation($a:ID!,$g:ID!){uninstallAgentFromApp(appRef:$a,agentRef:$g){__typename}}', variables: { a: appRef, g: agentRef } },
      { contextValue: ctx(admin.id) },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected');
    const errors = res.body.singleResult.errors ?? [];
    expect(errors).toHaveLength(1);
    return { error: errors[0]!, json: JSON.stringify(errors) };
  }

  it('a main Agent the caller cannot read: the answer has its code and no name, URN or ID the caller did not send', async () => {
    const app = await bareApp();
    const hidden = await agent(SENTINEL, foreign);
    const b = await agent('B');
    await db.appAgent.create({ data: { appId: app.id, agentId: hidden.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: b.id } });
    expect(await main(app.id)).toBe(hidden.id);
    expect(await gqlAgent(app.id)).toMatchObject({ agent: null, mainAgent: null }); // the caller cannot read it

    const byId = await gqlUninstall(app.id, hidden.id);
    expect(byId.error.extensions?.code).toBe(REFUSED);
    expect(Object.keys(byId.error.extensions ?? {}).filter((k) => k !== 'code' && k !== 'stacktrace')).toEqual([]);
    for (const hiddenText of [SENTINEL, hidden.urn, foreign.urn, b.id, b.urn, app.urn]) expect(byId.json).not.toContain(hiddenText);

    const byUrn = await gqlUninstall(app.urn, hidden.urn);
    expect(byUrn.error.extensions?.code).toBe(REFUSED);
    for (const hiddenText of [SENTINEL, hidden.id, b.id, app.id]) expect(byUrn.json).not.toContain(hiddenText);
    expect(await rows(app.id)).toEqual([hidden.id, b.id].sort());
  });

  it('an uninstalled App answers as before, and nothing offers setAppMainAgent there (it refuses APP_UNINSTALLED)', async () => {
    const { app, a, b } = await twoInstalled();
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const r = await refusal(uninstall(app.id, a.id));
    expect(r).toEqual({ code: 'FORBIDDEN', message: 'Forbidden' }); // the App anchor's answer, as before #9011
    expect(await rows(app.id)).toEqual([a.id, b.id].sort());
  });
});
