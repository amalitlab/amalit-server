/**
 * #1734: a platform ADMIN on what a person owns (hrn:node:hadronmemory.com:specs:cor:dmo:050:12,
 * hrn:node:hadronmemory.com:specs:cor:acl:010:01). Lee owns App L and memories K (knowledge), G (group), P (personal)
 * and V (private). Pat is a platform ADMIN with no member row, share or grant. Pat manages L and may delete K and G,
 * and reaches no content. "Pat as a member" adds an ordinary AppMember row, so a door that asks participation
 * first gets as far as the management question; that is where a missing exclusion would show.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { managesApp, managesAppBatch, type AppManagerAct } from '../../modules/platform/lib/auth/appManagement.js';
import { platformAdminActsOnUserOwnedMemory } from '../../modules/core/lib/auth/platformAdminMemoryActs.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { appManager, appsManaged } from '../../modules/platform/lib/secrets/access.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { serveEveryAgent } from '../../modules/platform/test/servedBootPrompt.js';
import { joinHostForKey } from '../../modules/team/test/agentTeamHost.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { releaseMainAgent } from '../../modules/platform/test/releaseMainAgent.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, orgAdmin: Row, org: Row & { urn: string };
let app: Row, agentId: string;
let K: Row, G: Row, P: Row, V: Row, nodeK: Row, nodeP: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);
/** An org support session: the admin acts as the target. */
const impersonated = () => asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never });
const asKey = (k: Row): Context => ({ db, appId: app.id, appKeyId: k.id, roles: [] }) as unknown as Context;

async function appKey(): Promise<Row> {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) }, select: { id: true } });
}

/** The refusal's code (or, for an untyped domain error, its class); a pass fails the test, and so does a programming error. */
async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code) return String(e.extensions.code);
    if (e instanceof TypeError || e instanceof ReferenceError || !(e instanceof Error) || e.name.startsWith('Prisma')) throw e;
    return e.constructor.name;
  }
  throw new Error('expected a refusal, but the call passed');
}
const joinPat = (role = 'member') => db.appMember.create({ data: { appId: app.id, userId: pat.id, role } });

async function memory(cls: string, slug: string, over: Record<string, unknown> = {}): Promise<Row> {
  const strict = cls === 'personal' || cls === 'private';
  return db.memory.create({
    data: {
      name: slug, urn: `lee1734:${slug}`, class: cls as never, ownerUserId: lee.id, userId: strict ? lee.id : null,
      visibility: cls === 'knowledge' ? 'ORGANIZATION' : cls === 'group' ? 'GROUP' : null, createdBy: lee.id, ...over,
    } as never,
    select: { id: true },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const user = (k: number, name: string, roles: string[]) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `${name}-${n}`, handle: `${name}1734`, roles: roles as never }, select: { id: true } });
  lee = await user(81, 'lee', ['READER']);
  pat = await user(82, 'pat', ['ADMIN']);
  kim = await user(83, 'kim', ['READER']);
  orgAdmin = await user(84, 'orgadmin', ['READER']);
  org = await db.organization.create({ data: { name: 'Dest', urn: `dest-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', visibility: 'PUBLIC' }, as(orgAdmin));
  agentId = agent.id;
  app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee1734:l' }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: lee.id, role: 'owner' } });
  K = await memory('knowledge', 'k');
  G = await memory('group', 'g');
  await db.memoryMember.create({ data: { memoryId: G.id, userId: lee.id, role: 'owner' } });
  P = await memory('personal', 'p');
  V = await memory('private', 'v');
  nodeK = await db.node.create({ data: { memoryId: K.id, loc: 'a', name: 'A', content: 'secret of K', createdBy: lee.id } as never, select: { id: true } });
  nodeP = await db.node.create({ data: { memoryId: P.id, loc: 'a', name: 'A', content: 'secret of P', createdBy: lee.id } as never, select: { id: true } });
});

describe('1. Pat manages a user-owned App', () => {
  beforeEach(async () => { await db.appAgent.create({ data: { appId: app.id, agentId } }); });

  it('adds, re-roles and removes a member', async () => {
    await M.ensureAppMember({}, { appRef: app.id, userRef: kim.id, role: 'member' }, asPat());
    expect(await db.appMember.findFirst({ where: { appId: app.id, userId: kim.id } })).toMatchObject({ role: 'member' });
    await M.ensureAppMember({}, { appRef: app.id, userRef: kim.id, role: 'owner' }, asPat());
    expect(await db.appMember.findFirst({ where: { appId: app.id, userId: kim.id } })).toMatchObject({ role: 'owner' });
    await M.removeAppMember({}, { appRef: app.id, userRef: kim.id }, asPat());
    expect(await db.appMember.count({ where: { appId: app.id, userId: kim.id } })).toBe(0);
  });

  it('lists and revokes App keys', async () => {
    const key = await appKey();
    expect((await Q.appKeys({}, { appRef: app.id }, asPat())).map((k: Row) => k.id)).toEqual([key.id]);
    await M.revokeAppKey({}, { id: key.id }, asPat());
    expect(await db.appKey.count({ where: { appId: app.id, revokedAt: null } })).toBe(0);
  });

  it('may not mint or rotate a key, nor join a host, which hands out one: it would read what the owner reads', async () => {
    await appKey();
    const before = await db.appKey.findMany({ where: { appId: app.id } });
    expect(await refusal(M.createAppKey({}, { appRef: app.id, label: 'k' }, asPat()))).toBe('FORBIDDEN');
    expect(await refusal(M.regenerateAppKey({}, { appRef: app.id }, asPat()))).toBe('FORBIDDEN');
    expect(await refusal(M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'pats' } }, asPat()))).toMatch(/^(FORBIDDEN|APP_NOT_FOUND)$/);
    await joinPat();
    expect(await refusal(M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'pats' } }, asPat()))).toBe('FORBIDDEN');
    expect(await db.appKey.findMany({ where: { appId: app.id } })).toEqual(before);
    await M.createAppKey({}, { appRef: app.id, label: 'k' }, as(lee)); // the owner still mints
  });

  it('updates its settings and uninstalls an Agent', async () => {
    await M.updateApp({}, { ref: app.id, name: 'Renamed' }, asPat());
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).name).toBe('Renamed');
    await releaseMainAgent(db, app.id, agentId); // #9011: the subject is the uninstall, not the main Agent
    await M.uninstallAgentFromApp({}, { appRef: app.id, agentRef: agentId }, asPat());
    expect(await db.appAgent.count({ where: { appId: app.id } })).toBe(0);
  });

  it('may not admit themselves: refused as an added or re-roled member, at any role', async () => {
    expect(await refusal(M.ensureAppMember({}, { appRef: app.id, userRef: pat.id, role: 'member' }, asPat()))).toBe('FORBIDDEN');
    expect(await db.appMember.count({ where: { appId: app.id, userId: pat.id } })).toBe(0);
    await joinPat();
    expect(await refusal(M.ensureAppMember({}, { appRef: app.id, userRef: pat.id, role: 'owner' }, asPat()))).toBe('FORBIDDEN');
    expect(await db.appMember.findFirst({ where: { appId: app.id, userId: pat.id } })).toMatchObject({ role: 'member' });
  });
});

describe('1b. What a change between the first check and the locks, and each door on its own, must not open', () => {
  it('a platform admin who stops being an owner-role member before the locks may not re-admit themselves', async () => {
    await joinPat('owner');
    const original = db.$transaction.bind(db);
    const demotedFirst = new Proxy(db, {
      get: (target, prop) => prop !== '$transaction' ? Reflect.get(target, prop, target) : async (...args: Parameters<typeof original>) => {
        await db.appMember.deleteMany({ where: { appId: app.id, userId: pat.id } });
        return Reflect.apply(original, db, args);
      },
    });
    expect(await refusal(M.ensureAppMember({}, { appRef: app.id, userRef: pat.id, role: 'owner' }, asPat({ db: demotedFirst })))).toBe('FORBIDDEN');
    expect(await db.appMember.count({ where: { appId: app.id, userId: pat.id } })).toBe(0);
  });

  it('may not open the App to themselves by uninstalling its primary Agent, then join', async () => {
    const open = await M.createAgent({}, { orgRef: org.id, name: 'Open Agent', visibility: 'PUBLIC' }, as(orgAdmin));
    await db.agent.update({ where: { id: open.id }, data: { installationPolicy: { memberRoles: ['owner', 'member'], selfJoinRole: 'member' } } });
    await db.appAgent.create({ data: { appId: app.id, agentId, createdAt: new Date(Date.now() - 60_000) } });
    await db.appAgent.create({ data: { appId: app.id, agentId: open.id } });
    // #9011: the main Agent is not uninstalled while another is installed, so the owner names Open first; the uninstalled
    // one is still the oldest row, the one self-join reads (QAGN = a).
    await M.setAppMainAgent({}, { appRef: app.id, agentRef: open.id }, as(lee));
    await releaseMainAgent(db, app.id, agentId); // #9011: the subject is the uninstall, not the main Agent
    await M.uninstallAgentFromApp({}, { appRef: app.id, agentRef: agentId }, asPat());
    expect(await refusal(M.joinApp({}, { appRef: app.id }, asPat()))).toBe('SelfJoinNotAllowedError');
    expect(await db.appMember.count({ where: { appId: app.id, userId: pat.id } })).toBe(0);
    const { App } = resolvers as any;
    const selfJoin = async (c: Context) => App.selfJoin(await db.app.findUniqueOrThrow({ where: { id: app.id } }), {}, c);
    expect(await selfJoin(asPat())).toBeNull();
    expect(await selfJoin(as(lee))).toEqual({ state: 'MEMBER', role: null });
    await M.joinApp({}, { appRef: app.id }, as(kim)); // open to anyone whose platform role does not manage it
    expect(await db.appMember.findFirst({ where: { appId: app.id, userId: kim.id } })).toMatchObject({ role: 'member' });
    await db.appMember.deleteMany({ where: { appId: app.id, userId: lee.id } });
    await M.joinApp({}, { appRef: app.id }, as(lee, ['ADMIN'])); // nor is the owner closed out by holding the role
    await joinPat();
    expect((await M.joinApp({}, { appRef: app.id }, asPat())).appMember).toMatchObject({ role: 'member' }); // a member re-joins as before
  });

  it('launches no run (act run-launch)', async () => {
    vi.stubEnv('PERSONAL_APP_RUNS_ENABLED', 'true');
    try {
      const launch = (c: Context) => refusal(M.triggerAppRun({}, { input: { appRef: app.id, entryNodeUrn: 'lee1734:absent:a' } }, c));
      expect(await launch(asPat())).toBe('FORBIDDEN');
      expect(await launch(as(lee))).not.toBe('FORBIDDEN'); // the owner passes the gate and is told the entry node is missing
    } finally { vi.unstubAllEnvs(); }
  });

  it('manages none of its secrets (act secret)', async () => {
    expect(await appManager(asPat(), app.id)).toBeNull();
    expect(await appManager(as(lee), app.id)).toMatchObject({ id: app.id });
    expect(await appsManaged(asPat(), [app.id])).toEqual(new Set()); // the batch its read clients ask
    expect(await appsManaged(as(lee), [app.id])).toEqual(new Set([app.id]));
  });

  it('creates no grant, though they may list them (act grant-give)', async () => {
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    await upsertPlatformActions(db);
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit', heldByUserId: lee.id } as never, select: { id: true } });
    const input = { appRef: app.id, action: 'schedule.create', values: { entryNode: nodeK.id }, holderKind: 'WORKER', holderRef: worker.id, reason: 'r' };
    expect((await Q.appGrants({}, { appRef: app.id }, asPat())).total).toBe(0);
    expect(await refusal(M.createGrant({}, { input }, asPat()))).toBe('GRANT_NOT_MANAGER');
    expect(await db.grant.count({ where: { appId: app.id } })).toBe(0);
    await M.createGrant({}, { input }, as(lee));
    expect(await db.grant.count({ where: { appId: app.id } })).toBe(1);
  });

  it('reads no served prompt of its chats (act content)', async () => {
    await db.servedPrompt.create({ data: {
      kind: 'CHAT', chatId: nodeK.id, ordinal: 1, appId: app.id, agentId, pointerLevel: 'AGENT', compiledNodeId: nodeP.id,
      servedRevSeq: 1, provenanceRevSeq: 1, compiledContentHash: 'h',
    } as never });
    expect((await Q.chatServedPrompts({}, { chatId: nodeK.id }, asPat())).total).toBe(0);
    expect((await Q.chatServedPrompts({}, { chatId: nodeK.id }, as(lee))).total).toBe(1);
  });

  it('uninstalls, reinstalls and deletes the App, and effectiveAccess says so (#6717)', async () => {
    const stamps = () => db.app.findUniqueOrThrow({ where: { id: app.id }, select: { deletedAt: true, uninstalledAt: true } });
    expect(await Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:app:lee1734:l' }, as(lee))).toMatchObject({ canRead: false, canWrite: false, canManage: true, canDelete: true });
    await M.uninstallApp({}, { ref: app.id }, asPat());
    expect(await stamps()).toEqual({ deletedAt: null, uninstalledAt: expect.any(Date) });
    await M.reinstallApp({}, { ref: app.id }, asPat());
    expect(await stamps()).toEqual({ deletedAt: null, uninstalledAt: null });
    await M.deleteApp({}, { ref: app.id }, asPat());
    expect((await stamps()).deletedAt).not.toBeNull();
  });
});

describe('2. AI configuration: clear only', () => {
  const config = (name: string, appId = app.id) =>
    db.aiServiceConfig.create({ data: { appId, name, provider: 'anthropic', model: 'm' } as never, select: { id: true } });

  it('clears every named configuration of this App and no other', async () => {
    const other = await db.app.create({ data: { ownerUserId: lee.id, name: 'L2', urn: 'lee1734:l2' }, select: { id: true } });
    await config('default'); await config('backup'); await config('default', other.id);
    await M.clearAppAIConfig({}, { appRef: app.id }, asPat());
    expect(await db.aiServiceConfig.count({ where: { appId: app.id } })).toBe(0);
    expect(await db.aiServiceConfig.count({ where: { appId: other.id } })).toBe(1);
    await M.clearAppAIConfig({}, { appRef: app.id }, asPat()); // nothing left to clear
  });

  it('on an organization\'s App it clears the default configuration only, and again when there is none', async () => {
    const orgApp = await db.app.create({ data: { organizationId: org.id, name: 'O', urn: `${org.urn}:o` }, select: { id: true } });
    await config('default', orgApp.id); await config('default');
    const backup = await config('backup', orgApp.id);
    for (let i = 0; i < 2; i++) {
      expect(await M.clearAppAIConfig({}, { appRef: orgApp.id }, asPat())).toBe(true);
      expect(await db.aiServiceConfig.findMany({ where: { appId: orgApp.id }, select: { id: true } })).toEqual([backup]);
    }
    expect(await db.aiServiceConfig.count({ where: { appId: app.id } })).toBe(1);
  });

  it('the owner clears too; an owner-role member, an outsider and an impersonated session do not', async () => {
    await config('default');
    await db.appMember.create({ data: { appId: app.id, userId: kim.id, role: 'owner' } });
    expect(await refusal(M.clearAppAIConfig({}, { appRef: app.id }, as(kim)))).toBe('FORBIDDEN');
    expect(await refusal(M.clearAppAIConfig({}, { appRef: app.id }, as(orgAdmin)))).toBe('AppNotFoundError');
    expect(await refusal(M.clearAppAIConfig({}, { appRef: app.id }, impersonated()))).toBe('AppNotFoundError');
    expect(await db.aiServiceConfig.count({ where: { appId: app.id } })).toBe(1);
    await M.clearAppAIConfig({}, { appRef: app.id }, as(lee));
    expect(await db.aiServiceConfig.count({ where: { appId: app.id } })).toBe(0);
  });

  it('setting, updating and testing a provider key stay refused, through updateApp too', async () => {
    const c = await config('default');
    expect(await refusal(M.createAiServiceConfig({}, { ownerType: 'APP', ownerRef: app.id, name: 'x', provider: 'anthropic', model: 'm' }, asPat()))).toBe('FORBIDDEN');
    expect(await refusal(M.updateAiServiceConfig({}, { ref: c.id, model: 'z' }, asPat()))).toBe('FORBIDDEN');
    expect(await refusal(M.testAiServiceConfig({}, { ref: c.id }, asPat()))).toMatch(/^(FORBIDDEN|AiServiceConfigNotFoundError)$/);
    expect(await refusal(M.updateApp({}, { ref: app.id, name: 'No', aiModel: 'z' }, asPat()))).toBe('FORBIDDEN');
    expect(await refusal(M.updateApp({}, { ref: app.id, name: 'No', aiProvider: null }, asPat()))).toBe('FORBIDDEN');
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).name).toBe('L');
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ model: 'm' });
  });
});

describe('3. Runs: cancel, never read', () => {
  const run = () => db.appRun.create({
    data: { id: generateId(), appId: app.id, agentId, ownerUserId: lee.id, userId: lee.id, triggerKind: 'MANUAL', status: 'PENDING', entryNodeUrn: 'x:y:z', eventData: { s: 1 } } as never,
    select: { id: true },
  });
  it('cancels a run with its content withheld, and reads none', async () => {
    const r = await run();
    expect(await Q.appRun({}, { ref: r.id }, asPat())).toBeNull();
    expect(await Q.appRun({}, { ref: r.id }, as(lee))).toMatchObject({ id: r.id }); // the same reference, by the owner
    expect(await refusal(Q.latestAppRun({}, { appRef: app.id }, asPat()))).toBe('NOT_FOUND');
    const out = await M.cancelAppRun({}, { ref: r.id }, asPat());
    expect(out).toMatchObject({ status: 'CANCELLED', eventData: null });
  });
});

describe('4 and 5. No host command, no held worker, no content', () => {
  let kit: Row, hostLabel: string;
  beforeEach(async () => {
    kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit', heldByUserId: lee.id } as never, select: { id: true } });
    hostLabel = 'orca1';
  });
  const ops = (): Array<[string, Record<string, unknown>]> => [
    ['worktree.create', { repo: 'r', baseBranch: 'main', branchName: 'kit/x', label: 'kit' }], ['worktree.remove', { worktree: 'r/kit' }],
    ['worker.start', { worktree: 'r/kit', family: 'claude' }], ['worker.end', { sessionId: generateId() }],
  ];
  const issue = (type: string, args: Record<string, unknown>, c: Context) =>
    M.issueHostOperation({}, { input: { appRef: app.id, hostId: hostLabel, worker: kit.id, type, args } }, c);

  it('as a non-member, every host command answers as for an unknown App', async () => {
    for (const [type, args] of ops()) expect([type, await refusal(issue(type, args, asPat()))]).toEqual([type, 'APP_NOT_FOUND']);
  });

  it('as an ordinary member, the manager doors that command a host are refused', async () => {
    await joinPat();
    for (const [type, args] of ops()) expect([type, await refusal(issue(type, args, asPat()))]).toEqual([type, 'HOST_OPERATION_NOT_PERMITTED']);
    expect(await refusal(M.setWorkerLeaveAlone({}, { input: { worker: kit.id, appRef: app.id, leaveAlone: true } }, asPat()))).toBe('WORKER_LEAVE_ALONE_NOT_PERMITTED');
    // #6211: a worker's own lifecycle, the same manage-App door.
    expect(await refusal(M.setWorkerLifecycle({}, { input: { worker: kit.id, appRef: app.id, lifecycle: 'SHORT_LIVED' } }, asPat()))).toBe('WORKER_LIFECYCLE_NOT_PERMITTED');
    expect(await refusal(M.setAppSweepMode({}, { appRef: app.id, mode: 'APPLY' }, asPat()))).toBe('FORBIDDEN');
  });

  it('as a member holding a worker, may not point another worker at it: the head of a worker commands its host', async () => {
    await joinPat();
    const mine = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Pam', slug: 'pam', heldByUserId: pat.id } as never, select: { id: true } });
    expect(await refusal(M.setWorkerReportsTo({}, { workerRef: kit.id, reportsTo: mine.id }, asPat()))).toBe('WORKER_REPORTS_TO_FORBIDDEN');
    expect((await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).reportsToWorkerId).toBeNull();
  });

  it('as an ordinary member, gives no grant, though they may revoke one', async () => {
    await joinPat();
    const grant = { appRef: app.id, workerRef: kit.id, name: 'TICKER_SUBSCRIBE_WORKERS' };
    expect(await refusal(M.grantApp({}, grant, asPat()))).toBe('APP_GRANT_FORBIDDEN');
    expect(await db.appGrant.count({ where: { appId: app.id } })).toBe(0);
    await M.grantApp({}, grant, as(lee));
    expect(await db.appGrant.count({ where: { appId: app.id, revokedAt: null } })).toBe(1);
    await M.revokeAppGrant({}, grant, asPat());
    expect(await db.appGrant.count({ where: { appId: app.id, revokedAt: null } })).toBe(0);
  });

  it('redeems no start of a worker they hold once they are only an ordinary member (act hold-worker at a launch)', async () => {
    const key = await appKey();
    await joinHostForKey(db, key.id, hostLabel);
    await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: hostLabel }, as(lee));
    await M.registerHost({}, { input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [{ worker: kit.id, family: 'claude', worktrees: ['r/kit'] }] } }, asKey(key));
    await serveEveryAgent(db);
    await joinPat('owner');
    await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: pat.id, heldAt: new Date() } });
    const role = (r: string) => db.appMember.updateMany({ where: { appId: app.id, userId: pat.id }, data: { role: r } });
    const start = async (redeemAs: string) => {
      const op = await issue('worker.start', { worktree: 'r/kit', family: 'claude' }, as(lee));
      const got = (await M.collectHostOperations({}, { appRef: app.id }, asKey(key))).find((o: Row) => o.id === op.id);
      await role(redeemAs);
      return M.startSession({}, { input: { id: generateId(), tool: 'vitest', launchGrant: got.launchGrant } }, asPat());
    };
    await expect(start('member')).rejects.toMatchObject({ extensions: { code: 'LAUNCH_REFUSED', reason: 'FORBIDDEN' } });
    expect(await db.session.count({ where: { workerId: kit.id } })).toBe(0);
    await role('owner');
    expect(await start('owner')).toMatchObject({ workerId: kit.id, userId: pat.id }); // the same start, still an owner-role member
  });

  it('reads no node of the team space and takes no worker name', async () => {
    const space = await memory('app', 'team', { appId: app.id });
    await db.node.create({ data: { memoryId: space.id, loc: 'a', name: 'A', content: 'team', createdBy: lee.id } as never });
    expect(await Q.node({}, { ref: 'lee1734:team:a' }, asPat())).toBeNull();
    expect(await Q.node({}, { ref: 'lee1734:team:a' }, as(lee))).toMatchObject({ content: 'team' });
    const take = () => M.startSession({}, { input: { id: generateId(), workerRef: kit.id, appRef: app.id } }, asPat());
    expect(await refusal(take())).toBe('APP_NOT_FOUND');
    await joinPat();
    expect(await refusal(take())).toBe('WORKER_HELD');
    expect((await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).heldByUserId).toBe(lee.id);
    await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: null } }); // nor one that nobody holds
    expect(await refusal(take())).toBe('FORBIDDEN');
    expect((await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).heldByUserId).toBeNull();
  });
});

describe('6 to 9. Memories: acts on the memory, never its content', () => {
  it('deletes K and G', async () => {
    for (const m of [K, G]) {
      expect(await M.deleteMemory({}, { ref: m.id }, asPat())).toBe(true);
      expect((await db.memory.findUniqueOrThrow({ where: { id: m.id } })).deletedAt).not.toBeNull();
    }
  });

  it('reads and writes no node of K, and effectiveAccess says manage without read or write', async () => {
    expect(await Q.node({}, { ref: 'lee1734:k:a' }, asPat())).toBeNull();
    expect(await Q.node({}, { ref: 'lee1734:k:a' }, as(lee))).toMatchObject({ content: 'secret of K' });
    expect(await refusal(M.updateNode({}, { input: { id: nodeK.id, content: 'changed' } }, asPat()))).toBe('NODE_NOT_FOUND');
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeK.id } })).content).toBe('secret of K');
    // Lee audits Pat: the answer names the platform role and stops at manage and delete.
    for (const m of ['k', 'g']) {
      const seen = await Q.effectiveAccess({}, { user: pat.id, resource: `hrn:mem:lee1734:${m}` }, as(lee));
      expect(seen).toMatchObject({ canRead: false, canWrite: false, canManage: true, canDelete: true });
      expect(seen.grants.map((g: { source: string }) => g.source)).toEqual(['PLATFORM_ROLE']);
    }
    expect(await Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:mem:lee1734:p' }, as(lee))).toMatchObject({ canRead: false, canManage: false, canDelete: false });
  });

  it('changes no setting of K: the manage effectiveAccess reports is deleting it, not updateMemory', async () => {
    const before = await db.memory.findUniqueOrThrow({ where: { id: K.id } });
    expect(await refusal(M.updateMemory({}, { ref: K.id, name: 'changed' }, asPat()))).toBe('MemoryNotFoundError');
    expect(await db.memory.findUniqueOrThrow({ where: { id: K.id } })).toEqual(before);
    await M.updateMemory({}, { ref: K.id, name: 'changed' }, as(lee)); // the same call, by the owner
    expect((await db.memory.findUniqueOrThrow({ where: { id: K.id } })).name).toBe('changed');
  });

  it('deletes neither a chat holding nor, as a run or under impersonation, K', async () => {
    const holding = await memory('knowledge', 'chat', { userMemoryOfAgentId: agentId });
    expect(await refusal(M.deleteMemory({}, { ref: holding.id }, asPat()))).toBe('MemoryNotFoundError');
    for (const c of [impersonated(), asPat({ clientId: `${RUN_CLIENT_PREFIX}r` } as never)]) expect(await refusal(M.deleteMemory({}, { ref: K.id }, c))).toBe('MemoryNotFoundError');
    expect(await db.memory.count({ where: { id: { in: [holding.id, K.id] }, deletedAt: null } })).toBe(2);
  });

  it('deletes no comment of another person on a node of K', async () => {
    const c = await M.createComment({}, { targetRef: nodeK.id, body: 'mine' }, as(lee));
    const row = await db.node.findUniqueOrThrow({ where: { id: c.id } });
    const remove = (as_: Context) => M.deleteComment({}, { commentRef: c.id, expectedRevision: 1 }, as_);
    expect(await refusal(remove(asPat()))).toBe('COMMENT_NOT_FOUND');
    expect(await db.node.findUniqueOrThrow({ where: { id: c.id } })).toEqual(row);
    await remove(as(lee)); // the same call, by its author
  });

  it('gets nothing at all on P and V', async () => {
    for (const m of [P, V]) {
      expect(await refusal(M.deleteMemory({}, { ref: m.id }, asPat()))).toBe('MemoryNotFoundError');
      expect(await refusal(M.transferMemoryOwnership({}, { memoryRef: m.id, orgRef: org.id, targetClass: 'knowledge' }, asPat()))).toBe('MemoryNotFoundError');
      expect(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ deletedAt: null, ownerUserId: lee.id });
    }
    expect(await refusal(M.updateNode({}, { input: { id: nodeP.id, content: 'changed' } }, asPat()))).toBe('NODE_NOT_FOUND');
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeP.id } })).content).toBe('secret of P');
  });
});

describe('the memory predicate itself, which the delete gate and effectiveAccess ask', () => {
  it('admits a shared class a person owns; never a personal or private one, one with a strict owner, or an organization\'s', () => {
    const row = (over: Record<string, unknown> = {}) =>
      ({ class: 'knowledge', ownerUserId: lee.id, userId: null, userMemoryOfAgentId: null, ...over }) as Parameters<typeof platformAdminActsOnUserOwnedMemory>[1];
    expect(platformAdminActsOnUserOwnedMemory(asPat(), row())).toBe(true);
    expect(platformAdminActsOnUserOwnedMemory(asPat(), row({ class: 'personal' }))).toBe(false);
    expect(platformAdminActsOnUserOwnedMemory(asPat(), row({ class: 'private' }))).toBe(false);
    expect(platformAdminActsOnUserOwnedMemory(asPat(), row({ userId: lee.id }))).toBe(false);
    expect(platformAdminActsOnUserOwnedMemory(asPat(), row({ ownerUserId: null }))).toBe(false);
  });
});

describe('10. Never under impersonation, never as an App key', () => {
  it('refuses the App and memory acts', async () => {
    const key = await appKey();
    const acts: Array<[string, (c: Context) => Promise<unknown>]> = [
      ['member', (c) => M.ensureAppMember({}, { appRef: app.id, userRef: kim.id, role: 'member' }, c)],
      ['settings', (c) => M.updateApp({}, { ref: app.id, name: 'No' }, c)],
      ['mint', (c) => M.createAppKey({}, { appRef: app.id, label: 'no' }, c)],
      ['clear', (c) => M.clearAppAIConfig({}, { appRef: app.id }, c)],
      ['delete', (c) => M.deleteMemory({}, { ref: K.id }, c)],
    ];
    const answers = async (c: Context) => Object.fromEntries(await Promise.all(acts.map(async ([name, act]) => [name, await refusal(act(c))])));
    const hidden = { delete: 'MemoryNotFoundError' };
    expect(await answers(impersonated())).toEqual({ member: 'FORBIDDEN', settings: 'AppNotFoundError', mint: 'FORBIDDEN', clear: 'AppNotFoundError', ...hidden });
    expect(await answers(asKey(key))).toEqual({ member: 'FORBIDDEN', settings: 'FORBIDDEN', mint: 'FORBIDDEN', clear: 'FORBIDDEN', ...hidden });
    expect(await db.appMember.count({ where: { appId: app.id } })).toBe(1);
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).name).toBe('L');
    expect((await db.memory.findUniqueOrThrow({ where: { id: K.id } })).deletedAt).toBeNull();
  });
});

describe('the table of acts: what the platform role gives on a person\'s App', () => {
  const ADMITTED = ['manage', 'host-remove', 'app-lifecycle'];
  const REFUSED = ['key-issue', 'host-command', 'reporting-line', 'run-read', 'run-launch', 'content', 'self-admission', 'hold-worker', 'grant-give', 'secret'];
  const asks = async (c: Context, act?: string) => {
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    const one = await managesApp(c, row, act as AppManagerAct | undefined);
    expect((await managesAppBatch(c, [row], act as AppManagerAct | undefined)).get(app.id)).toBe(one);
    return one;
  };

  it('admits the three acts that hand out nothing, and refuses the rest and an act left unnamed', async () => {
    for (const act of ADMITTED) expect([act, await asks(asPat(), act)]).toEqual([act, true]);
    for (const act of [...REFUSED, undefined]) expect([act, await asks(asPat(), act)]).toEqual([act, false]);
    expect(await asks(as(pat, ['OWNER']), 'manage')).toBe(true);
  });

  it('no act for a plain user, an impersonated session or a run; every act for the owner and an owner-role member', async () => {
    for (const c of [as(kim), as(kim, ['BILLING']), impersonated(), asPat({ clientId: `${RUN_CLIENT_PREFIX}r` } as never)]) {
      for (const act of ADMITTED) expect(await asks(c, act)).toBe(false);
    }
    await db.appMember.create({ data: { appId: app.id, userId: kim.id, role: 'owner' } });
    for (const c of [as(lee), as(kim)]) for (const act of [...ADMITTED, ...REFUSED, undefined]) expect(await asks(c, act)).toBe(true);
  });

  it('an org-owned App: the platform role has every act, named or not, but the two that let its holder in (#7044)', async () => {
    const orgApp = await db.app.create({ data: { organizationId: org.id, name: 'O', urn: `${org.urn}:o` } });
    for (const act of [...ADMITTED, ...REFUSED, undefined]) {
      expect([act, await managesApp(asPat(), orgApp, act as AppManagerAct | undefined)]).toEqual([act, act !== 'key-issue' && act !== 'self-admission']);
    }
  });
});

describe('the whole GraphQL answer: an App or a run handed to Pat carries none of its content', () => {
  const api = new ApolloServer<Context>({ typeDefs, resolvers });
  afterAll(() => api.stop());
  const ask = async (query: string, c: Context): Promise<any> => {
    const { body } = await api.executeOperation({ query }, { contextValue: c });
    if (body.kind !== 'single') throw new Error('unexpected incremental response');
    return JSON.parse(JSON.stringify(body.singleResult));
  };

  it('updateApp', async () => {
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    await db.app.update({ where: { id: app.id }, data: { properties: { note: 'app-secret' }, agentTools: ['app-secret-tool'] } as never });
    await db.aiServiceConfig.create({ data: { appId: app.id, name: 'default', provider: 'anthropic', model: 'app-secret-model', apiKeyPreview: '...app-secret' } as never });
    const q = (name: string) => `mutation { updateApp(ref: "${app.id}", name: "${name}") {
      id name properties agentTools aiProvider aiModel hasAiApiKey  members { role user { id } } memberCount appAgents { agent { id } } agents { id } } }`;
    const pats = await ask(q('ByPat'), asPat());
    const lees = await ask(q('ByLee'), as(lee));
    expect(pats).toEqual({ data: { updateApp: {
      id: app.id, name: 'ByPat', properties: null, agentTools: null, aiProvider: null, aiModel: null, hasAiApiKey: null,
      members: null, memberCount: null, appAgents: null, agents: null,
    } } });
    expect(lees.data.updateApp).toMatchObject({ // the same fields, by the owner, are there to withhold
      name: 'ByLee', properties: { note: 'app-secret' }, agentTools: ['app-secret-tool'], aiModel: 'app-secret-model',
      members: [{ role: 'owner', user: { id: lee.id } }], memberCount: 1, agents: [{ id: agentId }],
    });
  });

  it('cancelAppRun', async () => {
    const r = await db.appRun.create({
      data: { id: generateId(), appId: app.id, agentId, ownerUserId: lee.id, userId: lee.id, triggerKind: 'MANUAL', status: 'PENDING', entryNodeUrn: 'lee1734:k:a', eventData: { s: 'run-secret' }, data: { s: 'run-secret' } } as never,
      select: { id: true },
    });
    const fields = '{ id status eventData data hops spawn policy failure entryNode { content } servedPrompt { __typename } app { id properties } user { id email } }';
    const pats = await ask(`mutation { cancelAppRun(ref: "${r.id}") ${fields} }`, asPat());
    const lees = await ask(`{ appRun(ref: "${r.id}") ${fields} }`, as(lee));
    expect(pats).toEqual({ data: { cancelAppRun: {
      id: r.id, status: 'CANCELLED', eventData: null, data: null, hops: null, spawn: null, policy: null, failure: null,
      entryNode: null, servedPrompt: null, app: null, user: { id: lee.id, email: null },
    } } });
    expect(lees.data.appRun).toMatchObject({
      eventData: { s: 'run-secret' }, data: { s: 'run-secret' }, entryNode: { content: 'secret of K' }, app: { id: app.id }, failure: { code: 'CANCELLED' },
    });
  });
});
