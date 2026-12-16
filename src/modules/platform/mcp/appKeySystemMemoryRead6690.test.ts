/**
 * #6690 (cor:acl:010:01, Decided D-2026-11-26-003): the key of an ORGANIZATION's App, acting for nobody and outside a
 * session, reads the system memory (the instructions) of EVERY Agent installed and licensed in the App, not only the
 * first-installed one. Read-only; the same licence and own-definition policy as the participant and run folds
 * (`installedSystemMemoryFolds`). Nothing else widens: a session-bound key (cor:acl:010:04), a host key
 * (cor:agt:070:04) and a person's App key keep their reach.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory } from '../../core/mcp/access-control.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { resolveAuthContext } from '../lib/requestSessionBinding.js';
import type { Request } from 'express';
import { getPrincipalAppMemoryAccess } from '../lib/auth/appIdFold.js';
import { getAccessibleMemoryIds } from '../../core/api/graphql/schema/resolvers.helpers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let org: { id: string };
let admin: { id: string };
let app: { id: string };
let appKeyId: string;
let rawKey: string;
let primary: { id: string; systemMemoryId: string };
let second: { id: string; systemMemoryId: string };

const keyOf = (extra: Partial<AuthContext> = {}) => ({ appId: app.id, appKeyId, roles: [], clientId: 'app', ...extra }) as AuthContext;
const agentIn = async (orgRef: string, adminId: string, name: string) =>
  M.createAgent({}, { orgRef, name }, { db, userId: adminId, roles: ['READER'] } as unknown as Context);

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'AK Org', urn: `ak-${generateId().toLowerCase()}.example` } });
  admin = await db.user.create({ data: { id: generateId(), name: 'admin', handle: `ak-admin-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const a = await agentIn(org.id, admin.id, 'Primary');
  const b = await agentIn(org.id, admin.id, 'Second');
  primary = { id: a.id, systemMemoryId: a.systemMemoryId };
  second = { id: b.id, systemMemoryId: b.systemMemoryId };
  const made = await createDbAppWithKey(db, 'ak-app', org.id);
  app = made.app;
  appKeyId = made.appKey.id;
  rawKey = made.rawKey;
  await createDbAppAgent(db, app.id, primary.id);
  await createDbAppAgent(db, app.id, second.id);
});

describe('#6690 (1) an organization App key reads every installed, licensed Agent\'s system memory', () => {
  it('the point gate and the list gate admit the second Agent\'s definition, read-only', async () => {
    expect(await canReadMemory(db, keyOf(), primary.systemMemoryId)).toBe(true);
    expect(await canReadMemory(db, keyOf(), second.systemMemoryId)).toBe(true);
    expect(await canWriteToMemory(db, keyOf(), second.systemMemoryId)).toBe(false);
    const ids = await getAccessibleMemoryIds({ db, appId: app.id, appKeyId, roles: [] } as unknown as Context);
    expect(ids).toContain(second.systemMemoryId);
    expect(ids).toContain(primary.systemMemoryId);
  });
});

describe('#6690 (2) licence, liveness and installation', () => {
  it('a licensed Agent of another organization is read; an unlicensed install, a deleted Agent and an uninstalled App give nothing', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'AK Other', urn: `ako-${generateId().toLowerCase()}.example` } });
    const otherAdmin = await db.user.create({ data: { id: generateId(), name: 'oa', handle: `ak-oa-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: other.id, userId: otherAdmin.id, role: 'ADMIN' } });
    const foreign = await agentIn(other.id, otherAdmin.id, 'Foreign');
    await createDbAppAgent(db, app.id, foreign.id); // installed, no AgentOrgGrant: unlicensed
    expect(await canReadMemory(db, keyOf(), foreign.systemMemoryId)).toBe(false);
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: foreign.id, activatedAt: new Date() } });
    expect(await canReadMemory(db, keyOf(), foreign.systemMemoryId)).toBe(true);

    await db.agent.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
    expect(await canReadMemory(db, keyOf(), second.systemMemoryId)).toBe(false);
    await db.agent.update({ where: { id: second.id }, data: { deletedAt: null } });
    expect(await canReadMemory(db, keyOf(), second.systemMemoryId)).toBe(true);

    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await canReadMemory(db, keyOf(), second.systemMemoryId)).toBe(false);
  });
});

describe('#6690 (3) only an Agent\'s own definition', () => {
  it('a pointer naming an install memory, another class or another tenant contributes nothing', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'AK Foreign', urn: `akf-${generateId().toLowerCase()}.example` } });
    const foreignSys = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'foreign-def', urn: `${other.id.toLowerCase()}:def`, organizationId: other.id } });
    const knowledge = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'kn', urn: `${org.id.toLowerCase()}:ak-kn`, organizationId: org.id, visibility: 'ORGANIZATION' } });
    const installRow = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'inst', urn: `${org.id.toLowerCase()}:ak-inst`, organizationId: org.id, appId: app.id, installOfAgentId: second.id, isInstallMemory: true } });
    for (const [i, target] of [foreignSys, knowledge, installRow].entries()) {
      const bad = await db.agent.create({ data: { id: generateId(), name: `Bad ${i}`, urn: `${org.id.toLowerCase()}:bad-${i}`, organizationId: org.id, systemMemoryId: target.id } });
      await createDbAppAgent(db, app.id, bad.id);
      expect(await canReadMemory(db, keyOf(), target.id), `pointer ${i}`).toBe(false);
    }
  });
});

describe('#6690 (4) to (6) nothing else widens', () => {
  it('(4) a session-bound key still reads no second Agent\'s definition', async () => {
    expect(await canReadMemory(db, keyOf({ sessionId: generateId() }), second.systemMemoryId)).toBe(false);
  });

  it('(4b) the fold itself refuses a session-bound, a session-refused and an impersonating key, and one whose request names a session (requestSession)', async () => {
    expect((await getPrincipalAppMemoryAccess(db, keyOf())).has(second.systemMemoryId)).toBe(true);
    for (const extra of [{ sessionId: generateId() }, { sessionBindingRefused: true }, { impersonation: { orgId: org.id } },
      { requestSession: { sessionId: generateId(), refused: false } }, { requestSession: { refused: true } }] as Array<Partial<AuthContext>>) {
      expect((await getPrincipalAppMemoryAccess(db, keyOf(extra))).has(second.systemMemoryId), JSON.stringify(extra)).toBe(false);
    }
  });

  it('(5) a host key (an App key that holds host:operate) gains nothing', async () => {
    await db.appKeyScope.create({ data: { id: generateId(), appKeyId, scope: 'host:operate', grantedByUserId: admin.id, hostId: 'orca-6690' } });
    expect(await canReadMemory(db, keyOf({ appKeyId } as Partial<AuthContext>), second.systemMemoryId)).toBe(false);
    // a revoked scope never reopens it (the key was a host key; cor:agt:070:04)
    await db.appKeyScope.updateMany({ where: { appKeyId }, data: { revokedAt: new Date(), revokedByUserId: admin.id } });
    expect(await canReadMemory(db, keyOf({ appKeyId } as Partial<AuthContext>), second.systemMemoryId)).toBe(false);
  });

  it('(6) the key of a person\'s App is unchanged', async () => {
    const personApp = await db.app.create({ data: { id: generateId(), name: 'po', urn: `${admin.id}:po`, ownerUserId: admin.id } });
    await createDbAppAgent(db, personApp.id, primary.id);
    await createDbAppAgent(db, personApp.id, second.id);
    // a REAL key id, the second Agent PUBLIC and licensed by the owner's active subscription: only the organization-App
    // check keeps this key out (Rico's F2 on #6841; without it the participants' licence would admit the Agent)
    const personKey = await db.appKey.create({ data: { id: generateId(), appId: personApp.id, label: 'pk', keyHash: `pk-${generateId()}`, keyPreview: 'pk' } });
    await db.agent.update({ where: { id: second.id }, data: { visibility: 'PUBLIC' } });
    await db.agentSubscription.create({ data: { userId: admin.id, agentId: second.id, activatedAt: new Date() } });
    const key = { appId: personApp.id, appKeyId: personKey.id, roles: [], clientId: 'app' } as AuthContext;
    expect(await canReadMemory(db, key, second.systemMemoryId)).toBe(false);
    expect((await getPrincipalAppMemoryAccess(db, key)).has(second.systemMemoryId)).toBe(false);
  });
});

describe('#6690 (7) the key id is required, and real authentication carries it', () => {
  const req = (token: string): Request =>
    ({ headers: { authorization: `Bearer ${token}` }, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }) as unknown as Request;

  it('a key context without its key id gains nothing (fails closed: a host key could not be told apart)', async () => {
    expect(await canReadMemory(db, keyOf({ appKeyId: undefined }), second.systemMemoryId)).toBe(false);
    expect(await canReadMemory(db, keyOf({ appKeyId: null } as unknown as Partial<AuthContext>), second.systemMemoryId)).toBe(false);
    const ids = await getAccessibleMemoryIds({ db, appId: app.id, roles: [] } as unknown as Context);
    expect(ids).not.toContain(second.systemMemoryId);
  });

  it('the context a bearer key resolves to reads the second Agent at the point and the list gate; granting host:operate closes both, revoking does not reopen', async () => {
    const auth = await resolveAuthContext(req(rawKey), db);
    expect(auth.appKeyId).toBe(appKeyId);
    const listed = async () => (await getAccessibleMemoryIds({ db, ...auth } as unknown as Context)) as string[] | '*';
    expect(await canReadMemory(db, auth, second.systemMemoryId)).toBe(true);
    expect(await listed()).toContain(second.systemMemoryId);
    await db.appKeyScope.create({ data: { id: generateId(), appKeyId, scope: 'host:operate', grantedByUserId: admin.id, hostId: 'orca-6690b' } });
    const hostAuth = await resolveAuthContext(req(rawKey), db);
    expect(await canReadMemory(db, hostAuth, second.systemMemoryId)).toBe(false);
    expect(await getAccessibleMemoryIds({ db, ...hostAuth } as unknown as Context)).not.toContain(second.systemMemoryId);
    await db.appKeyScope.updateMany({ where: { appKeyId }, data: { revokedAt: new Date(), revokedByUserId: admin.id } });
    const revokedAuth = await resolveAuthContext(req(rawKey), db);
    expect(await canReadMemory(db, revokedAuth, second.systemMemoryId)).toBe(false);
    expect(await getAccessibleMemoryIds({ db, ...revokedAuth } as unknown as Context)).not.toContain(second.systemMemoryId);
  });
});
