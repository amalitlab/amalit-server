/**
 * hadron-internal#215: `issueSecretReadClient` judges the caller and the holder agent before it anchors that agent.
 *
 * A holder agent is anchored (advisory authority anchor and row lock) only for a caller the issuer rule admits, naming an agent
 * installed and licensed in the secret's App. Every refusal is unchanged: same code, same text, from the same gate. A deleted and a
 * live agent the caller may not name answer the caller identically.
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import type { Role } from '../../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string; let strangerId: string; let foreignOwnerId: string;
let appId: string; let secretId: string;
let installedAgentId: string; let foreignAgentId: string; let deletedForeignAgentId: string;

/** A request context for `userId`. `extra` adds fields a request may carry (a request memo, a wrapped client). */
type RequestExtras = Partial<Pick<Context, 'db'>> & { managerOrgRoleCache?: { userId: string | undefined; roles: ReadonlyMap<string, Role | null> } };
const ctxOf = (userId: string, extra: RequestExtras = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
type Outcome = { code: string; message: string } | 'OK';
const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(() => 'OK' as const,
  (e: { message?: string; extensions?: { code?: string } }) => ({ code: String(e.extensions?.code ?? e), message: String(e.message) }));
const issue = (callerId: string, holderRef: string, autoDelete = false, holderKind: 'AGENT' | 'USER' | 'WORKER' = 'AGENT', ctx: Context = ctxOf(callerId)): Promise<unknown> =>
  resolvers.Mutation.issueSecretReadClient({}, {
    input: { secretRef: secretId, holderKind, holderRef, autoDelete, maxReads: 1, reason: 'need it' },
  }, ctx);

/**
 * How long a request that takes no lock on the agent may take before the test calls it blocked. Generous on purpose: a slow
 * machine makes a request that takes no lock late, never blocked, and the bound only costs time when a test fails. A request that
 * anchors the agent is held for the whole of HELD_MS and is expected to still be waiting then.
 */
const ANSWERS_AT_ONCE_MS = 20_000;
const HELD_MS = 1_000;

/**
 * Hold the agent's authority anchor exclusively and its row FOR UPDATE in another transaction while `call` runs. A request that
 * anchors the agent waits on them; one that does not answers at once. Returns what the request answered within `ms`, or
 * 'BLOCKED', and always lets a blocked request finish after the hold ends.
 */
async function whileHeld(agentId: string, call: () => Promise<unknown>, ms: number): Promise<Outcome | 'BLOCKED'> {
  let release!: () => void; const ended = new Promise<void>((r) => { release = r; });
  let held!: () => void; const isHeld = new Promise<void>((r) => { held = r; });
  const holder = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'agent', id: agentId }], 'exclusive');
    await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE`;
    held();
    await ended;
  }, { timeout: 60_000, maxWait: 10_000 });
  await isHeld;
  const request = outcome(call());
  try {
    return await Promise.race([request, new Promise<'BLOCKED'>((r) => setTimeout(() => r('BLOCKED'), ms))]);
  } finally {
    release();
    await holder;
    await request;
  }
}

beforeEach(async () => {
  process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db); await upsertPlatformActions(db);
  const mkUser = async () => (await db.user.create({ data: { email: `${generateId()}@i215.test` } })).id;
  ownerId = await mkUser(); strangerId = await mkUser(); foreignOwnerId = await mkUser();
  appId = (await db.app.create({ data: { name: 'i215', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:i215` } })).id;
  const mkAgent = async (owner: string, slug: string, extra: { deletedAt?: Date } = {}) =>
    (await db.agent.create({ data: { ownerUserId: owner, name: slug, urn: `${generateId().toLowerCase()}:${slug}`, ...extra } })).id;
  installedAgentId = await mkAgent(ownerId, 'installed');
  await db.appAgent.create({ data: { appId, agentId: installedAgentId } });
  foreignAgentId = await mkAgent(foreignOwnerId, 'foreign');
  deletedForeignAgentId = await mkAgent(foreignOwnerId, 'gone', { deletedAt: new Date() });
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'v' }, ctxOf(ownerId))).id;
});
afterEach(() => { delete process.env.AMALIT_ENCRYPTION_KEY; delete process.env.SECRET_ROOT_KEY; });

// A test that waits out a held lock or a busy host must not hit the default 5 s timeout before the bound below does.
const TEST_TIMEOUT_MS = ANSWERS_AT_ONCE_MS + 20_000;

describe('hadron-internal#215 issueSecretReadClient: the holder agent is anchored only after the caller and the agent are judged', { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    ['a caller who may not issue, naming an agent installed in the App', () => strangerId, () => installedAgentId, 'FORBIDDEN'],
    ['a caller who may not issue, naming another tenant\'s agent', () => strangerId, () => foreignAgentId, 'FORBIDDEN'],
    ['a caller who may issue, naming another tenant\'s agent', () => ownerId, () => foreignAgentId, 'GRANT_HOLDER_NOT_ALLOWED'],
  ])('%s takes no lock on that agent and gets its refusal at once', async (_n, caller, agent, code) => {
    const got = await whileHeld(agent(), () => issue(caller(), agent()), ANSWERS_AT_ONCE_MS);
    expect(got).not.toBe('BLOCKED');
    expect(got).toMatchObject({ code });
  });

  it('a caller who may issue, naming an agent installed in the App, still anchors it and gets the client', async () => {
    expect(await whileHeld(installedAgentId, () => issue(ownerId, installedAgentId), HELD_MS)).toBe('BLOCKED');
    expect(await outcome(issue(ownerId, installedAgentId))).toBe('OK');
  });

  it.each([
    ['a caller who may not issue', () => strangerId, false, 'FORBIDDEN'],
    ['a caller who may not issue, marked for auto-delete', () => strangerId, true, 'SECRET_AUTO_DELETE_NOT_ALLOWED'],
    ['a caller who may issue', () => ownerId, false, 'GRANT_HOLDER_NOT_ALLOWED'],
    ['a caller who may issue, marked for auto-delete', () => ownerId, true, 'GRANT_HOLDER_NOT_ALLOWED'],
  ])('%s: a deleted agent, a live other-tenant agent and an unknown id answer identically', async (_n, caller, marked, code) => {
    const live = await outcome(issue(caller(), foreignAgentId, marked));
    const deleted = await outcome(issue(caller(), deletedForeignAgentId, marked));
    const unknown = await outcome(issue(caller(), generateId(), marked));
    expect(live).toMatchObject({ code });
    expect(deleted).toEqual(live);
    expect(unknown).toEqual(live);
  });

  it('writes nothing for a refused request', async () => {
    await outcome(issue(strangerId, foreignAgentId));
    await outcome(issue(ownerId, foreignAgentId));
    expect(await db.grant.count()).toBe(0);
    expect(await db.secretReadClient.count()).toBe(0);
  });
});

/**
 * hadron-internal#230: the pre-check's own steps, each pinned. Every case compares what the request does with the agent's lock
 * (taken or not, seen by holding the lock in another transaction) and what it answers.
 */
describe('hadron-internal#230 issueSecretReadClient: each step of the holder agent pre-check', { timeout: TEST_TIMEOUT_MS }, () => {
  /** A request that takes no lock on `agentId` answers its refusal at once; one that anchors waits for the lock. */
  const atOnce = (agentId: string, caller: string, extra: Partial<{ holderKind: 'AGENT' | 'USER' | 'WORKER'; autoDelete: boolean; ctx: Context }> = {}) =>
    whileHeld(agentId, () => issue(caller, agentId, extra.autoDelete ?? false, extra.holderKind ?? 'AGENT', extra.ctx ?? ctxOf(caller)), ANSWERS_AT_ONCE_MS);
  const anchors = (agentId: string, caller: string) => whileHeld(agentId, () => issue(caller, agentId), HELD_MS);

  it('judges the issuer rule on the database, not on what the request has memoized', async () => {
    // An organization's App. The caller wrote the secret's current version as an App member and has since left the App. The rule
    // is judged on the database: a memo that still says ADMIN does not admit a caller who has left the App.
    const org = await db.organization.create({ data: { name: 'i230', urn: `${generateId().toLowerCase()}.test` } });
    const mkOrgUser = async (role: 'OWNER' | null) => {
      const id = (await db.user.create({ data: { email: `${generateId()}@i230.test` } })).id;
      if (role) await db.orgMember.create({ data: { organizationId: org.id, userId: id, role } });
      return id;
    };
    const orgOwnerId = await mkOrgUser('OWNER');
    const formerWriterId = await mkOrgUser(null);
    const orgApp = await db.app.create({ data: { name: 'i230o', organizationId: org.id, urn: `${org.urn}:i230o` } });
    const orgAgent = (await db.agent.create({ data: { organizationId: org.id, name: 'orgagent', urn: `${org.urn}:orgagent`, visibility: 'ORGANIZATION' } })).id;
    await db.appAgent.create({ data: { appId: orgApp.id, agentId: orgAgent } });
    await db.appMember.create({ data: { appId: orgApp.id, userId: formerWriterId, role: 'member' } });
    secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: orgApp.id, name: 'tok', kind: 'generic', value: 'v' }, ctxOf(orgOwnerId))).id;
    await resolvers.Mutation.updateSecret({}, { ref: secretId, value: 'v2' }, ctxOf(formerWriterId));
    await db.appMember.delete({ where: { appId_userId: { appId: orgApp.id, userId: formerWriterId } } });
    const memoized = ctxOf(formerWriterId, { managerOrgRoleCache: { userId: formerWriterId, roles: new Map([[org.id, 'ADMIN']]) } });
    const got = await atOnce(orgAgent, formerWriterId, { ctx: memoized });
    expect(got).not.toBe('BLOCKED');
    expect(got).toMatchObject({ code: 'FORBIDDEN' });
    // The control: the same caller with no memo answers the same, so the memo is the only thing this case varies.
    expect(await atOnce(orgAgent, formerWriterId)).toEqual(got);
  });

  it.each([
    ['the issuer rule', 'secret'],
    ['the agent lookup', 'agent'],
  ] as const)('an error that is not a GraphQLError from %s is not read as "do not anchor": it propagates', async (_n, model) => {
    const boom = new Error('database unavailable');
    const rejected: string[] = [];
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== model || typeof value !== 'object' || value === null) return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value as object, {
          get(delegate, method) {
            const fn = Reflect.get(delegate, method);
            if (typeof fn !== 'function') return fn;
            // The pre-check's reads: the issuer rule's read of the secret (it selects `ownerType`) and the lookup of the agent.
            return (args: { select?: { ownerType?: boolean } }) => {
              const preCheck = model === 'secret' ? method === 'findUnique' && args?.select?.ownerType === true : method === 'findFirst';
              if (!preCheck) return fn.call(delegate, args);
              rejected.push(`${model}.${String(method)}`);
              return Promise.reject(boom);
            };
          },
        });
      },
    }) as typeof db;
    expect(await outcome(issue(ownerId, installedAgentId, false, 'AGENT', ctxOf(ownerId, { db: failing })))).toEqual({ code: String(boom), message: boom.message });
    // The read that rejected is the one this case names, so a failure says which step let the error through.
    expect(rejected).toEqual([model === 'secret' ? 'secret.findUnique' : 'agent.findFirst']);
  });

  it('a live agent the caller may name is anchored; a deleted agent that keeps its install row is not, and answers as an unknown id does', async () => {
    const goneButInstalled = await db.agent.create({ data: { ownerUserId: ownerId, name: 'gone-installed', urn: `${generateId().toLowerCase()}:gone-installed`, deletedAt: new Date() } });
    await db.appAgent.create({ data: { appId, agentId: goneButInstalled.id } });
    const got = await atOnce(goneButInstalled.id, ownerId);
    expect(got).not.toBe('BLOCKED');
    expect(got).toEqual(await outcome(issue(ownerId, generateId())));
  });

  it('a marked request for a protected secret that does not allow it is not anchored: the mark reaches the pre-check', async () => {
    await db.secret.update({ where: { id: secretId }, data: { protected: true, deleteAfterUse: false } });
    const got = await atOnce(installedAgentId, ownerId, { autoDelete: true });
    expect(got).not.toBe('BLOCKED');
    expect(got).toMatchObject({ code: 'SECRET_AUTO_DELETE_NOT_ALLOWED' });
  });

  describe('which agents are anchored', () => {
    it('an agent installed in the App and owned by another tenant is anchored only while the App owner holds a live subscription to it', async () => {
      await db.appAgent.create({ data: { appId, agentId: foreignAgentId } });
      // Installed, not licensed: no lock, the refusal at once.
      const unlicensed = await atOnce(foreignAgentId, ownerId);
      expect(unlicensed).not.toBe('BLOCKED');
      expect(unlicensed).toMatchObject({ code: 'GRANT_HOLDER_NOT_ALLOWED' });
      // Licensed: anchored, and the client is issued.
      await db.agentSubscription.create({ data: { userId: ownerId, agentId: foreignAgentId, activatedAt: new Date() } });
      expect(await anchors(foreignAgentId, ownerId)).toBe('BLOCKED');
      expect(await outcome(issue(ownerId, foreignAgentId))).toBe('OK');
    });

    it('a subscription that was revoked licenses nothing: not anchored', async () => {
      await db.appAgent.create({ data: { appId, agentId: foreignAgentId } });
      await db.agentSubscription.create({ data: { userId: ownerId, agentId: foreignAgentId, activatedAt: new Date(), revokedAt: new Date() } });
      const got = await atOnce(foreignAgentId, ownerId);
      expect(got).not.toBe('BLOCKED');
      expect(got).toMatchObject({ code: 'GRANT_HOLDER_NOT_ALLOWED' });
    });

    it('an issuer admitted as the writer of the current version anchors an installed agent and is refused another tenant\'s', async () => {
      const writerId = (await db.user.create({ data: { email: `${generateId()}@i230w.test` } })).id;
      await db.appMember.create({ data: { appId, userId: writerId, role: 'member' } });
      await resolvers.Mutation.updateSecret({}, { ref: secretId, value: 'v2' }, ctxOf(writerId));
      expect(await whileHeld(installedAgentId, () => issue(writerId, installedAgentId), HELD_MS)).toBe('BLOCKED');
      const refused = await atOnce(foreignAgentId, writerId);
      expect(refused).not.toBe('BLOCKED');
      expect(refused).toMatchObject({ code: 'GRANT_HOLDER_NOT_ALLOWED' });
    });

    it.each(['USER', 'WORKER'] as const)('a %s holder that names an installed agent\'s id is not anchored as an agent', async (holderKind) => {
      const got = await atOnce(installedAgentId, ownerId, { holderKind });
      expect(got).not.toBe('BLOCKED');
      expect(got).toMatchObject({ code: 'GRANT_HOLDER_NOT_ALLOWED' });
    });
  });
});
