/**
 * #8875 (#6382 W2; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge 4.2, 4.3, B5):
 * the App's main Agent is named once, in `apps.main_agent_id`, instead of read as the oldest installation row.
 *
 * - `App.agent`, `agentId`, `installedAgentUrn` and the new `App.mainAgent` read it, on the eager path (APP_INCLUDE /
 *   ORG_INCLUDE) and the lazy one (`getPrimaryAgentId`) alike.
 * - createApp names the Agent it installs; an install names its Agent only into an App with no installed Agent at all;
 *   a hard delete of the main Agent clears it and nothing picks a successor (QAFU = a). #9011 (QAHN): while other Agents are
 *   installed the main Agent is not uninstalled (`mainAgentUninstall9011.test.ts`), so these pins reach the null that way.
 * - `setAppMainAgent` names one, gated like install, and refuses an Agent with no installation row (AGENT_NOT_INSTALLED).
 * - Member capacity and self-join keep reading the oldest installed Agent (QAGN = a).
 * - A stranded Worker (a non-retired Worker whose Agent has no installation left) installs nothing (item 5).
 * - The backfill picks the oldest row, ties broken on the Agent id, and runs only once.
 *
 * Real resolvers over real Postgres.
 */
import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { APP_INCLUDE } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { ensureAppMember, OrphanAppError } from '../../modules/platform/controller/operations/ensureAppMember.js';
import { resolveSelfJoinRole, SelfJoinNotAllowedError } from '../../modules/platform/controller/operations/joinApp.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { releaseMainAgent } from '../../modules/platform/test/releaseMainAgent.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const M = resolvers.Mutation as any;
const AppR = (resolvers as any).App;
const file = (name: string) => readFileSync(new URL(`../../../prisma/${name}`, import.meta.url), 'utf8');

const SENTINEL = 'ZZ-HIDDEN-MAIN-8875';
let org: { id: string; urn: string };
let foreign: { id: string; urn: string };
let admin: { id: string };
let reader: { id: string };
let joiner: { id: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;
const POLICY = (selfJoinRole: string) => ({ maxMembers: 'unlimited', memberRoles: ['owner', 'member', 'viewer'], selfJoinRole });

let n = 0;
async function agent(name: string, o = org, extra: Record<string, unknown> = {}) {
  return db.agent.create({
    data: { id: generateId(), organizationId: o.id, name, urn: `${o.urn}:${name.toLowerCase()}-${n++}`, visibility: 'ORGANIZATION', installationPolicy: POLICY('member'), ...extra },
  });
}
async function bareApp(name = 'App') {
  return db.app.create({ data: { id: generateId(), organizationId: org.id, name, urn: `${org.urn}:${name.toLowerCase()}-${n++}` } });
}
const main = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId }, select: { mainAgentId: true } })).mainAgentId;
const install = (appId: string, agentId: string) => M.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx(admin.id));
const uninstall = (appId: string, agentId: string) => M.uninstallAgentFromApp({}, { appRef: appId, agentRef: agentId }, ctx(admin.id));
/** #9011: the main Agent is no longer uninstalled while others stay, so a null is reached the way that is left: a hard delete. */
// #8876 (#6382 W3): an install makes a Worker, and `Worker.agentId` is ON DELETE RESTRICT (#974), so the delete sweeps the
// Agent's Workers first, as the account erasure does (erasePersonData).
const hardDelete = async (agentId: string) => {
  await db.worker.deleteMany({ where: { agentId } });
  return db.agent.delete({ where: { id: agentId } });
};
const setMain = (appId: string, agentRef: string, userId = admin.id) => M.setAppMainAgent({}, { appRef: appId, agentRef }, ctx(userId));
async function code(p: Promise<unknown>): Promise<string | undefined> {
  try { await p; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : `THROWN:${(e as Error).name}`; }
  return undefined;
}

const FIELDS = 'agentId agent{id} mainAgent{id} installedAgentUrn agents{id}';
async function gql(appRef: string, userId = admin.id) {
  const res = await server.executeOperation({ query: `query($ref:ID!){app(ref:$ref){${FIELDS}}}`, variables: { ref: appRef } }, { contextValue: ctx(userId) });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  expect(res.body.singleResult.errors).toBeUndefined();
  return { data: res.body.singleResult.data!.app as any, json: JSON.stringify(res.body.singleResult.data) };
}
/** `App.agent` through the field resolver: eager = the parent loaded with APP_INCLUDE, lazy = a parent with its id only. */
async function agentOn(appId: string) {
  const eagerParent = await db.app.findUniqueOrThrow({ where: { id: appId }, include: APP_INCLUDE });
  const eager = (await AppR.agent(eagerParent, {}, ctx(admin.id)))?.id ?? null;
  const lazy = (await AppR.agent({ id: appId }, {}, ctx(admin.id)))?.id ?? null;
  const eagerMain = (await AppR.mainAgent(eagerParent, {}, ctx(admin.id)))?.id ?? null;
  const lazyMain = (await AppR.mainAgent({ id: appId }, {}, ctx(admin.id)))?.id ?? null;
  return { eager, lazy, eagerMain, lazyMain };
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(0, 8).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'main-org', urn: `main-${s}.com` } });
  foreign = await db.organization.create({ data: { id: generateId(), name: 'vendor', urn: `vendor-${s}.com` } });
  admin = await db.user.create({ data: { id: generateId(), handle: `adm-${s}` }, select: { id: true } });
  reader = await db.user.create({ data: { id: generateId(), handle: `rdr-${s}` }, select: { id: true } });
  joiner = await db.user.create({ data: { id: generateId(), handle: `jn-${s}` }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'OWNER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: joiner.id, role: 'READER' } });
});

describe('createApp and the first install name the main Agent', () => {
  it('createApp names the Agent it installs', async () => {
    const a = await agent('A');
    const app = await M.createApp({}, { orgRef: org.id, agentRef: a.id, name: 'Created' }, ctx(admin.id));
    expect(await main(app.id)).toBe(a.id);
  });

  it('an install into an App with no Agent names it', async () => {
    const app = await bareApp();
    const c = await agent('C');
    await install(app.id, c.id);
    expect(await main(app.id)).toBe(c.id);
    expect((await gql(app.id)).data).toMatchObject({ agentId: c.id, agent: { id: c.id }, mainAgent: { id: c.id } });
  });

  it('a second install does not move the main Agent', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    expect(await main(app.id)).toBe(a.id);
  });

  // The race is not forced: with the anchors taken shared it deadlocked about one run in eight, so it runs on eight Apps at once.
  it('two first installs into one App at once both succeed and leave one main Agent', async () => {
    const pairs = await Promise.all(Array.from({ length: 8 }, async () => ({ app: await bareApp(), a: await agent('A'), b: await agent('B') })));
    const results = await Promise.allSettled(pairs.flatMap(({ app, a, b }) => [install(app.id, a.id), install(app.id, b.id)]));
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason).slice(0, 200))).toEqual([]);
    for (const { app, a, b } of pairs) expect([a.id, b.id]).toContain(await main(app.id));
  });
});

describe('App.agent reads the main Agent on the eager and the lazy path', () => {
  it('two installs at one createdAt give the same App.agent on both paths, and it is the main Agent', async () => {
    const app = await bareApp();
    const at = new Date(Date.UTC(2026, 0, 1));
    const [x, y] = [await agent('X'), await agent('Y')];
    await db.appAgent.create({ data: { appId: app.id, agentId: x.id, createdAt: at } });
    await db.appAgent.create({ data: { appId: app.id, agentId: y.id, createdAt: at } });
    const m = await main(app.id);
    expect(m).not.toBeNull();
    expect(await agentOn(app.id)).toEqual({ eager: m, lazy: m, eagerMain: m, lazyMain: m });
  });

  it('a main Agent that is not the oldest row is what App.agent answers on both paths', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    await setMain(app.id, b.id);
    expect(await agentOn(app.id)).toEqual({ eager: b.id, lazy: b.id, eagerMain: b.id, lazyMain: b.id });
    expect((await gql(app.id)).data).toMatchObject({ agentId: b.id, agent: { id: b.id }, mainAgent: { id: b.id } });
  });
});

describe('no main Agent left (QAFU = a), capacity and self-join (QAGN = a)', () => {
  it('App.agent and App.mainAgent are null after the main Agent is hard-deleted; B stays installed', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    await hardDelete(a.id);
    expect(await main(app.id)).toBeNull();
    const { data } = await gql(app.id);
    expect(data).toEqual({ agentId: null, agent: null, mainAgent: null, installedAgentUrn: null, agents: [{ id: b.id }] });
    expect(await agentOn(app.id)).toEqual({ eager: null, lazy: null, eagerMain: null, lazyMain: null });
  });

  it('a new member is still admitted and a self-join still gets B\'s selfJoinRole', async () => {
    const app = await bareApp();
    const a = await agent('A', org, { installationPolicy: POLICY('viewer') });
    const b = await agent('B', org, { installationPolicy: POLICY('member') });
    await install(app.id, a.id); await install(app.id, b.id);
    await hardDelete(a.id);
    expect(await resolveSelfJoinRole(db, app.id)).toBe('member');
    expect((await ensureAppMember(db, app.id, joiner.id, 'member', { actorId: admin.id, createOnly: true })).role).toBe('member');
  });

  it('an install while other Agents stay installed leaves the main Agent null', async () => {
    const app = await bareApp();
    const [a, b, c] = [await agent('A'), await agent('B'), await agent('C')];
    await install(app.id, a.id); await install(app.id, b.id);
    await hardDelete(a.id);
    await install(app.id, c.id);
    expect(await main(app.id)).toBeNull();
    expect((await gql(app.id)).data).toMatchObject({ agentId: null, agent: null, mainAgent: null });
  });

  it('uninstalling an Agent that is not the main Agent keeps it', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    await uninstall(app.id, b.id);
    expect(await main(app.id)).toBe(a.id);
  });

  it('a deleted App takes its installation rows with it', async () => {
    const app = await bareApp();
    const a = await agent('A');
    await install(app.id, a.id);
    await db.app.delete({ where: { id: app.id } });
    expect(await db.appAgent.count({ where: { appId: app.id } })).toBe(0);
  });
});

describe('a stranded Worker installs nothing (item 5)', () => {
  it('an App whose only Agent has only a stranded Worker has no main Agent, admits nobody, and installing C names C', async () => {
    const app = await bareApp();
    const x = await agent('X');
    await install(app.id, x.id);
    const id = generateId();
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: x.id, name: 'Iris', slug: 'iris' } });
    await releaseMainAgent(db, app.id, x.id); // #9011: the main Agent is never uninstalled; the subject is the stranded Worker
    await uninstall(app.id, x.id);
    // #8876 (#6382 W3): an uninstall now retires the Agent's Workers (UNINSTALL). The Worker this item is about is the one an
    // uninstall before W3 left live (W4 (b), #8877, retires those): put the row back in that state by hand.
    expect(await db.worker.findUniqueOrThrow({ where: { id }, select: { retiredReason: true } })).toEqual({ retiredReason: 'UNINSTALL' });
    await db.worker.update({ where: { id }, data: { retiredAt: null, retiredReason: null } });
    expect((await gql(app.id)).data).toMatchObject({ agentId: null, agent: null, mainAgent: null, agents: [] });
    await expect(ensureAppMember(db, app.id, joiner.id, 'member', { actorId: admin.id })).rejects.toBeInstanceOf(OrphanAppError);
    await expect(resolveSelfJoinRole(db, app.id)).rejects.toBeInstanceOf(SelfJoinNotAllowedError);
    const c = await agent('C');
    await install(app.id, c.id);
    expect(await main(app.id)).toBe(c.id);
  });
});

describe('setAppMainAgent', () => {
  it('names an installed Agent', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    const out = await setMain(app.id, b.urn);
    expect(out.id).toBe(app.id);
    expect(await main(app.id)).toBe(b.id);
  });

  it('names one again after the main Agent was hard-deleted', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    await hardDelete(a.id);
    await setMain(app.id, b.id);
    expect((await gql(app.id)).data).toMatchObject({ agentId: b.id, mainAgent: { id: b.id } });
  });

  it('refuses an Agent that is not installed in the App', async () => {
    const app = await bareApp();
    const [a, z] = [await agent('A'), await agent('Z')];
    await install(app.id, a.id);
    expect(await code(setMain(app.id, z.id))).toBe('AGENT_NOT_INSTALLED');
    expect(await main(app.id)).toBe(a.id);
  });

  it('refuses an Agent installed only by import (the main Agent is a row install)', async () => {
    const app = await bareApp();
    const [parent, child] = [await agent('Parent'), await agent('Child')];
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: child.id, activatedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: parent.id, importedAgentId: child.id, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: child.id } });
    await install(app.id, parent.id);
    expect(await code(setMain(app.id, child.id))).toBe('AGENT_NOT_INSTALLED');
    expect(await main(app.id)).toBe(parent.id);
  });

  it('refuses a caller who may not manage the App (the install gate)', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    expect(await code(setMain(app.id, b.id, reader.id))).toBe('FORBIDDEN');
    expect(await main(app.id)).toBe(a.id);
  });

  it('answers an Agent the caller cannot read and that is not installed as an absent one', async () => {
    const app = await bareApp();
    const a = await agent('A');
    await install(app.id, a.id);
    const hidden = await agent(SENTINEL, foreign);
    const absent = await code(setMain(app.id, `${foreign.urn}:nope`));
    expect(await code(setMain(app.id, hidden.id))).toBe(absent);
    expect(absent).not.toBe('AGENT_NOT_INSTALLED');
  });

  it('refuses an Agent whose uninstall commits while it waits for the App (the check on the locked row)', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    let waiting!: Promise<string | undefined>;
    await db.$transaction(async (tx) => {
      const holderPid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR UPDATE`;
      await tx.appAgent.delete({ where: { appId_agentId: { appId: app.id, agentId: b.id } } });
      waiting = code(setMain(app.id, b.id)); // its first read still sees B's row: the delete is not committed
      await waitForLockWaitersBlockedBy(db, holderPid);
    }, { timeout: 30_000 });
    expect(await waiting).toBe('AGENT_NOT_INSTALLED');
    expect(await main(app.id)).toBe(a.id);
  });

  it('refuses on an uninstalled App', async () => {
    const app = await bareApp();
    const [a, b] = [await agent('A'), await agent('B')];
    await install(app.id, a.id); await install(app.id, b.id);
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await code(setMain(app.id, b.id))).toBe('APP_UNINSTALLED');
    expect(await main(app.id)).toBe(a.id);
  });
});

describe('App.mainAgent is withheld exactly when App.agent is (cor:acl:110:02)', () => {
  it('null for a member who cannot read the main Agent; shown to one who can', async () => {
    const app = await bareApp();
    await db.appMember.create({ data: { appId: app.id, userId: reader.id, role: 'member' } });
    const hidden = await agent(SENTINEL, foreign);
    await db.appAgent.create({ data: { appId: app.id, agentId: hidden.id } });
    expect(await main(app.id)).toBe(hidden.id);
    const { data, json } = await gql(app.id, reader.id);
    expect(data).toMatchObject({ agentId: null, agent: null, mainAgent: null, installedAgentUrn: null });
    expect(json).not.toContain(hidden.id);
    expect(json).not.toContain(SENTINEL);

    const own = await bareApp('Own');
    await db.appMember.create({ data: { appId: own.id, userId: reader.id, role: 'member' } });
    const readable = await agent('Readable');
    await db.appAgent.create({ data: { appId: own.id, agentId: readable.id } });
    expect((await gql(own.id, reader.id)).data).toMatchObject({ agent: { id: readable.id }, mainAgent: { id: readable.id } });
  });
});

describe('App.mainAgent keeps the roster gate (#2089, #5761)', () => {
  it('an outside member of an organization\'s App reads neither agent nor mainAgent, even of a PUBLIC Agent', async () => {
    const app = await bareApp();
    const outside = await db.user.create({ data: { id: generateId(), handle: `out-${generateId().slice(0, 8).toLowerCase()}` }, select: { id: true } });
    await db.appMember.create({ data: { appId: app.id, userId: outside.id, role: 'member' } });
    const pub = await agent('Pub', org, { visibility: 'PUBLIC' });
    await install(app.id, pub.id);
    expect(await main(app.id)).toBe(pub.id);
    expect((await gql(app.id, outside.id)).data).toMatchObject({ agentId: null, agent: null, mainAgent: null });
    expect((await gql(app.id)).data).toMatchObject({ agent: { id: pub.id }, mainAgent: { id: pub.id } });
  });
});

describe('the backfill (B5) and its one source', () => {
  const backfill = () => /UPDATE apps a SET main_agent_id = first\.agent_id[\s\S]*?;/.exec(file('app-main-agent-invariants.sql'))![0];

  it('the migration ends with the invariants file verbatim, and post-push applies it', () => {
    // An applied migration is never edited (docs/engineering/check-constraint-locks.md), so a comment added to the file after the
    // migration shipped (#8945) is not in it: the statements are pinned verbatim, the comment lines and blank lines are not.
    const statements = (text: string) => text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('--')).join('\n');
    expect(statements(file('migrations/20261226230000_app_main_agent_8875/migration.sql')).endsWith(statements(file('app-main-agent-invariants.sql')))).toBe(true);
    expect(file('post-push.sql')).toContain('\\ir app-main-agent-invariants.sql');
  });

  it('picks the oldest row, ties broken on the Agent id, and a second run changes nothing', async () => {
    const [older, newer] = [await bareApp('Older'), await bareApp('Tie')];
    const [x, y] = [await agent('X'), await agent('Y')];
    const [lo, hi] = [x.id, y.id].sort();
    const t0 = new Date(Date.UTC(2026, 0, 1)); const t1 = new Date(Date.UTC(2026, 0, 2));
    await db.appAgent.create({ data: { appId: older.id, agentId: lo, createdAt: t1 } });
    await db.appAgent.create({ data: { appId: older.id, agentId: hi, createdAt: t0 } });
    await db.appAgent.create({ data: { appId: newer.id, agentId: hi, createdAt: t0 } });
    await db.appAgent.create({ data: { appId: newer.id, agentId: lo, createdAt: t0 } });
    await db.app.updateMany({ data: { mainAgentId: null } }); // the database as W1 left it: nothing written yet
    await db.$executeRawUnsafe(backfill());
    expect([await main(older.id), await main(newer.id)]).toEqual([hi, lo]);
    await db.app.update({ where: { id: newer.id }, data: { mainAgentId: null } }); // uninstalling the main Agent leaves a NULL
    await db.$executeRawUnsafe(backfill());
    expect([await main(older.id), await main(newer.id)]).toEqual([hi, null]);
  });
});
