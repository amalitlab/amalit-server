/**
 * amalit-server#9623 (acceptance 8, the gate's condition 4) — the suspension check adds no database query to resolving a
 * sign-in session, an API key, a worker session's credential, an impersonation or an organization App's key: each reads the
 * flag on the user row it already reads. The key of an App a PERSON owns is the one exception: its owner's row is read
 * only for it, and only where a suspension blocks (one query). The numbers are the request's Prisma operations (#7097's
 * `dbOps`), as main counts them, measured with nobody suspended and with the person suspended; this pin fails on any change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { newWorkScope, runInWorkScope } = await import('../../shared/lib/telemetry/workScope.js');
const { drainNodeUsage } = await import('../../shared/lib/pendingUsageWrites.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const {
  APP_KEY_PREFIX, USER_API_KEY_PREFIX, hashAppKey, hashUserApiKey, resolveCredentialContextWithStatus,
} = await import('../../modules/auth/middleware/auth.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { identityOf, joinFake, leaveFake } = await import('../../modules/fed/test/registryFixture.js');
const { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } = await import('../../modules/platform/lib/workerSessionCredential.js');
const { WORKER_SIGNATURE_DEFAULTS } = await import('../../modules/platform/lib/workerSignature.js');
const { serveAgentBootPrompt } = await import('../../modules/platform/test/servedBootPrompt.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
await import('../hooks.js');

const SUE = identityOf(0x9627);
let creds: Record<string, string>;

beforeEach(async () => {
  await joinFake();
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  vi.stubEnv('WORKER_SESSION_CREDENTIAL_ENABLED', 'true');
  resetCredentialSwitchOnMemo();
  await recordCredentialSwitchOn(db);
  const sue = await db.user.create({ data: { handle: `sue-${generateId()}`, email: 'sue9627@example.test', roles: ['READER'], identityId: SUE } });
  const admin = await db.user.create({ data: { handle: `adm-${generateId()}`, roles: ['ADMIN'], identityId: identityOf(0x9628) } });
  const orgId = (await db.organization.create({ data: { name: 'q9623', urn: `q9623-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: sue.id, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  const sid = (await db.signIn.create({ data: { userId: sue.id, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  const userKey = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  const apiKeyId = (await db.userApiKey.create({ data: { userId: sue.id, keyHash: hashUserApiKey(userKey), keyPreview: 'xxxx', oauthScopes: [], originSignInId: sid } })).id;
  const appKey = async (appId: string) => {
    const raw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
    await db.appKey.create({ data: { appId, keyHash: hashAppKey(raw), keyPreview: 'xxxx', createdBy: sue.id } });
    return raw;
  };
  const teamAppId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `q9623.example:team-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:test:q-${generateId()}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId: teamAppId, agentId: agent.id } });
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: teamAppId, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
  const session = await (resolvers.Mutation as any).startSession(
    {}, { input: { id: generateId(), workerRef: workerId, appRef: teamAppId } },
    { db, userId: sue.id, roles: ['READER'], apiKeyId, signInId: sid, workerCredential: null },
  );
  const personAppId = (await db.app.create({ data: { ownerUserId: sue.id, name: 'Mine', urn: `${sue.id}:mine-${generateId()}` } })).id;
  const tom = await db.user.create({ data: { handle: `tom-${generateId()}` } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: tom.id, role: 'READER' } });
  const imp = await db.impersonationSession.create({ data: { adminUserId: admin.id, targetUserId: tom.id, organizationId: orgId, expiresAt: new Date(Date.now() + 3_600_000) } });
  creds = {
    jwt: await signJwt({ sub: sue.id, roles: ['READER'], sid, email: 'sue9627@example.test' }),
    userKey,
    workerCredential: (resolvers as any).Session.credential(session) as string,
    impersonation: await signJwt({ sub: tom.id, roles: [], imp: { sid: imp.id, act: admin.id, org: orgId } }),
    orgAppKey: await appKey(teamAppId),
    personAppKey: await appKey(personAppId),
  };
  return () => leaveFake();
});

async function opsOf(bearer: string): Promise<number> {
  const scope = newWorkScope('graphql');
  await runInWorkScope(scope, async () => {
    await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${bearer}` }, ip: '127.0.0.1' } as unknown as Request, db)
      .catch(() => undefined);
  });
  await drainNodeUsage(db);
  return scope.dbOps;
}

/**
 * Prisma operations of the credential step on main fc1c42b30a (measured with this file there), nobody suspended. A key's
 * fire-and-forget `lastUsedAt` stamp is one of them.
 */
const MAIN = { jwt: 2, userKey: 2, workerCredential: 13, impersonation: 5, orgAppKey: 2, personAppKey: 2 };

describe('#9623: what the suspension check costs per request', () => {
  // amalit-server#9738: the person-owned App key reads its owner's marks in the key's own query (a join), so it no longer
  // costs one more than on main.
  it('nobody suspended: every kind as on main, a person-owned App key too', async () => {
    const got: Record<string, number> = {};
    for (const [kind, bearer] of Object.entries(creds)) got[kind] = await opsOf(bearer);
    expect(got).toEqual(MAIN);
  });

  it('with the policy `ignore`, the same', async () => {
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    expect(await opsOf(creds.personAppKey!)).toBe(MAIN.personAppKey);
  });

  it('the person suspended: no more than that, and a refused key is not stamped as used', async () => {
    await applyChanges(db, [{ seq: 1, id: SUE, change: 'suspended' }]);
    await db.userApiKey.updateMany({ data: { lastUsedAt: null } });
    await db.appKey.updateMany({ data: { lastUsedAt: null } });
    const got: Record<string, number> = {};
    for (const [kind, bearer] of Object.entries(creds)) got[kind] = await opsOf(bearer);
    // Refused before the stamp: Sue's key and her App's key are not stamped (her App's key reads its owner instead).
    expect(got).toEqual({ ...MAIN, userKey: MAIN.userKey - 1, personAppKey: MAIN.personAppKey - 1 });
    expect(await db.userApiKey.count({ where: { lastUsedAt: { not: null } } })).toBe(0);
    // The organization's App key is not Sue's: it was used, and stamped.
    expect(await db.appKey.count({ where: { lastUsedAt: { not: null } } })).toBe(1);
  });
});
