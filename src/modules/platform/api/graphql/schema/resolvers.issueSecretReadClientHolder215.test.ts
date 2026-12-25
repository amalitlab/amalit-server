/**
 * hadron-internal#215: `issueSecretReadClient` judges the caller and the holder agent before it anchors that agent.
 *
 * A holder agent is anchored (advisory authority anchor and row lock) only for a caller the issuer rule admits, naming an agent
 * installed and licensed in the secret's App. Every refusal is unchanged: same code, same text, from the same gate. A deleted and a
 * live agent the caller may not name answer the caller identically.
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string; let strangerId: string; let foreignOwnerId: string;
let appId: string; let secretId: string;
let installedAgentId: string; let foreignAgentId: string; let deletedForeignAgentId: string;

const ctxOf = (userId: string): Context => ({ db, userId, roles: [] } as unknown as Context);
type Outcome = { code: string; message: string } | 'OK';
const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(() => 'OK' as const,
  (e: { message?: string; extensions?: { code?: string } }) => ({ code: String(e.extensions?.code ?? e), message: String(e.message) }));
const issue = (callerId: string, holderRef: string, autoDelete = false): Promise<unknown> =>
  resolvers.Mutation.issueSecretReadClient({}, {
    input: { secretRef: secretId, holderKind: 'AGENT', holderRef, autoDelete, maxReads: 1, reason: 'need it' },
  }, ctxOf(callerId));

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
  const mkAgent = async (owner: string, slug: string, extra: Record<string, unknown> = {}) =>
    (await db.agent.create({ data: { ownerUserId: owner, name: slug, urn: `${generateId().toLowerCase()}:${slug}`, ...extra } as never })).id;
  installedAgentId = await mkAgent(ownerId, 'installed');
  await db.appAgent.create({ data: { appId, agentId: installedAgentId } });
  foreignAgentId = await mkAgent(foreignOwnerId, 'foreign');
  deletedForeignAgentId = await mkAgent(foreignOwnerId, 'gone', { deletedAt: new Date() });
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'v' }, ctxOf(ownerId))).id;
});
afterEach(() => { delete process.env.AMALIT_ENCRYPTION_KEY; delete process.env.SECRET_ROOT_KEY; });

describe('hadron-internal#215 issueSecretReadClient: the holder agent is anchored only after the caller and the agent are judged', () => {
  it.each([
    ['a caller who may not issue, naming an agent installed in the App', () => strangerId, () => installedAgentId, 'FORBIDDEN'],
    ['a caller who may not issue, naming another tenant\'s agent', () => strangerId, () => foreignAgentId, 'FORBIDDEN'],
    ['a caller who may issue, naming another tenant\'s agent', () => ownerId, () => foreignAgentId, 'GRANT_HOLDER_NOT_ALLOWED'],
  ])('%s takes no lock on that agent and gets its refusal at once', async (_n, caller, agent, code) => {
    const got = await whileHeld(agent(), () => issue(caller(), agent()), 3_000);
    expect(got).not.toBe('BLOCKED');
    expect(got).toMatchObject({ code });
  });

  it('a caller who may issue, naming an agent installed in the App, still anchors it and gets the client', async () => {
    expect(await whileHeld(installedAgentId, () => issue(ownerId, installedAgentId), 1_000)).toBe('BLOCKED');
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
