/**
 * #6352 (cor:acl:010:01, cor:acl:010:02, cor:dmo:060:08): a MemoryShare on a personal memory is honoured by MCP's gates as
 * GraphQL honours it, through the one predicate (`granteeShareAccess`): a person calling as themselves reads a shared
 * personal memory and, with a `writer` share, writes it; it is listed the way the owner's own personal memories are
 * (no App selected: every share; an App selected: shares made in that App or free-standing, another App's reached by
 * naming it).
 *
 * Negatives (cor:acl:100:03, cor:agt:010:01, the gate's principals list): a `reader` share never writes, a deleted share
 * admits nothing, a grantee who left the owning organization is refused, `private` is never shared (even given a share
 * row), and an impersonation, a pure App key, a run (userless or for the grantee) and a worker-bound session of the
 * grantee get no share arm. A share on an App-made personal memory admits with no Agent subscription (#5389).
 *
 * Callers are real AuthContext shapes as the auth layer builds them: a sign-in JWT (`signInCredential`), a user key or
 * OAuth key (`apiKeyId`), an App key (`appKeyId`), a run (`runAuthContext`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { requireMemoryWriteAccess } from '../api/graphql/schema/resolvers.helpers.js';
import {
  canReadMemory, canWriteToMemory, EXPLICIT_REF, filterReadableMemoryIds, getAccessibleMemoryIds,
} from './access-control.js';

type Mem = { id: string; urn: string };
let orgId: string;
let owner: string, grantee: string, departed: string, stranger: string;
let appA: string, appB: string;
let freeW: Mem, freeR: Mem, inA: Mem, inB: Mem, privateShared: Mem, departedShare: Mem;

const signIn = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles: [], ...extra });
const userKey = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, apiKeyId: generateId(), roles: [], ...extra });

async function personal(name: string, userId: string, extra: Record<string, unknown> = {}): Promise<Mem> {
  return db.memory.create({
    data: { id: generateId(), urn: `org6352.example:${name}`, name, class: 'personal', userId, organizationId: orgId, ...extra },
    select: { id: true, urn: true },
  });
}
// Each case runs several whole gates (the App fold included) against a real database: under host load the vitest
// defaults (10 s hooks, 5 s tests) fail correct cases, so the file states its own bounds.
const HOOK_TIMEOUT = 60_000;
const CASE_TIMEOUT = 60_000;

const share = (memoryId: string, granteeId: string, role: 'reader' | 'writer') =>
  db.memoryShare.create({ data: { memoryId, granteeId, grantorId: owner, role } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org6352.example' } });
  orgId = org.id;
  [owner, grantee, departed, stranger] = await Promise.all(['owner6352', 'grantee6352', 'departed6352', 'stranger6352']
    .map(async (handle) => (await db.user.create({ data: { handle } })).id));
  await db.orgMember.create({ data: { organizationId: orgId, userId: owner, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: grantee, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: departed, role: 'READER', deletedAt: new Date() } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: stranger, role: 'READER' } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'org6352.example:agent', organizationId: orgId } });
  appA = (await db.app.create({ data: { id: generateId(), name: 'a', urn: 'org6352.example:app-a', organizationId: orgId } })).id;
  appB = (await db.app.create({ data: { id: generateId(), name: 'b', urn: 'org6352.example:app-b', organizationId: orgId } })).id;
  for (const appId of [appA, appB]) await db.appAgent.create({ data: { appId, agentId: agent.id } });

  freeW = await personal('free-w', owner);
  freeR = await personal('free-r', owner);
  // Made in an App: no AgentSubscription is held by the grantee (#5389: the share alone admits).
  inA = await personal('in-a', owner, { appId: appA, userMemoryOfAgentId: agent.id });
  inB = await personal('in-b', owner, { appId: appB, userMemoryOfAgentId: agent.id });
  privateShared = await db.memory.create({
    data: { id: generateId(), urn: 'org6352.example:pv', name: 'pv', class: 'private', userId: owner, organizationId: orgId },
    select: { id: true, urn: true },
  });
  departedShare = await personal('departed', owner);
  await share(freeW.id, grantee, 'writer');
  await share(freeR.id, grantee, 'reader');
  await share(inA.id, grantee, 'writer');
  await share(inB.id, grantee, 'writer');
  // No create path admits this row (private is never shareable); the gate must refuse it all the same.
  await share(privateShared.id, grantee, 'writer');
  await share(departedShare.id, departed, 'writer');
  for (const m of [freeW, freeR, inA, inB, privateShared, departedShare]) {
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'probe', name: 'probe', content: 'sentinel6352' } });
  }
}, HOOK_TIMEOUT);

describe('#6352 a person calling as themselves reaches a shared personal memory over MCP', { timeout: CASE_TIMEOUT }, () => {
  it.each([['sign-in', signIn], ['user or OAuth key', userKey]] as const)('%s reads every share, explicit or not', async (_n, who) => {
    for (const m of [freeW, freeR, inA, inB]) {
      expect(await canReadMemory(db, who(grantee), m.id), m.urn).toBe(true);
      expect(await canReadMemory(db, who(grantee), m.id, EXPLICIT_REF), m.urn).toBe(true);
    }
  });

  it.each([['sign-in', signIn], ['user or OAuth key', userKey]] as const)('%s writes a writer share, never a reader share', async (_n, who) => {
    expect(await canWriteToMemory(db, who(grantee), freeW.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, who(grantee), inA.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, who(grantee), freeR.id, EXPLICIT_REF)).toBe(false);
    expect(await canWriteToMemory(db, who(grantee), freeR.id)).toBe(false);
  });

  it('enumeration and the batch gate hold the shares, and nothing the gate refuses', async () => {
    const listed = await getAccessibleMemoryIds(db, signIn(grantee));
    expect(listed).toEqual(expect.arrayContaining([freeW.id, freeR.id, inA.id, inB.id]));
    expect(listed).not.toContain(privateShared.id);
    expect(listed).not.toContain(departedShare.id);
    const batch = await filterReadableMemoryIds(db, signIn(grantee), [freeW.id, freeR.id, inA.id, inB.id, privateShared.id, departedShare.id]);
    expect([...batch].sort()).toEqual([freeW.id, freeR.id, inA.id, inB.id].sort());
  });

  it('hadron_list_memories lists each share at the level the gates enforce', async () => {
    const text = await createTestableMcpServer(signIn(grantee)).callToolText('hadron_list_memories', {});
    const line = (m: Mem) => text.split('\n').find((l) => l.includes(`${m.urn}**`)) ?? '';
    expect(line(freeW)).toContain('read-write');
    expect(line(inA)).toContain('read-write');
    expect(line(freeR)).toContain('read-only');
    expect(line(inB)).toContain('read-write');
    expect(text).not.toContain(privateShared.urn);
    expect(text).not.toContain(departedShare.urn);
  });

  it('hadron_get_node reads a shared node and hadron_create_node writes a writer share', async () => {
    const mcp = createTestableMcpServer(signIn(grantee));
    expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${freeR.urn}:probe` })).toContain('sentinel6352');
    const created = await mcp.callTool('hadron_create_node', { urn: `hrn:node:${freeW.urn}:by-grantee`, name: 'by grantee' });
    expect(created).not.toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: 'by-grantee' } })).toBe(1);
    const refused = await mcp.callTool('hadron_create_node', { urn: `hrn:node:${freeR.urn}:by-grantee`, name: 'by grantee' });
    expect(refused).toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: freeR.id, loc: 'by-grantee' } })).toBe(0);
  });

  it('an App selection lists shares made in that App or free-standing; another App\'s share is reached by naming it', async () => {
    const inAppA = signIn(grantee, { appId: appA });
    const text = await createTestableMcpServer(inAppA).callToolText('hadron_list_memories', {});
    expect(text).toContain(freeW.urn);
    expect(text).toContain(freeR.urn);
    expect(text).toContain(inA.urn);
    expect(text).not.toContain(inB.urn);
    expect(await getAccessibleMemoryIds(db, inAppA)).not.toContain(inB.id);
    expect(await canReadMemory(db, inAppA, inB.id)).toBe(false);
    expect(await canReadMemory(db, inAppA, inB.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, inAppA, inB.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, inAppA, inB.id)).toBe(false);
  });

  it('GraphQL\'s App-selected write door (which asks canWriteToMemory) admits a signed-in writer grantee', async () => {
    const ctx = { db, ...signIn(grantee, { appId: appA }), portalHumanUserId: grantee } as unknown as Context;
    await expect(requireMemoryWriteAccess(ctx, freeW.id)).resolves.toBeUndefined();
    await expect(requireMemoryWriteAccess(ctx, freeR.id)).rejects.toThrow(/Forbidden/);
  });
});

describe('#6352 negatives: what never takes the share arm', { timeout: CASE_TIMEOUT }, () => {
  const all = (): Mem[] => [freeW, freeR, inA, inB];
  async function refusedEverywhere(auth: AuthContext, mems: Mem[] = all()): Promise<void> {
    for (const m of mems) {
      expect(await canReadMemory(db, auth, m.id, EXPLICIT_REF), `read ${m.urn}`).toBe(false);
      expect(await canWriteToMemory(db, auth, m.id, EXPLICIT_REF), `write ${m.urn}`).toBe(false);
    }
    expect([...await filterReadableMemoryIds(db, auth, mems.map((m) => m.id))]).toEqual([]);
    const listed = await getAccessibleMemoryIds(db, auth);
    for (const m of mems) expect(listed ?? [], `listed ${m.urn}`).not.toContain(m.id);
  }

  it('private is never shared, even given a share row', async () => {
    await refusedEverywhere(signIn(grantee), [privateShared]);
    await refusedEverywhere(userKey(grantee), [privateShared]);
  });

  it('a grantee who left the owning organization is refused', async () => {
    await refusedEverywhere(signIn(departed), [departedShare]);
  });

  it('a deleted (revoked) share admits nothing', async () => {
    await db.memoryShare.deleteMany({ where: { granteeId: grantee } });
    await refusedEverywhere(signIn(grantee));
  });

  it('someone with no share is refused (control)', async () => {
    await refusedEverywhere(signIn(stranger));
  });

  it('an impersonation of the grantee is refused (cor:acl:100:03), whatever credential marker it carries', async () => {
    const impersonation = { sessionId: generateId(), adminUserId: stranger, orgId } as unknown as AuthContext['impersonation'];
    await refusedEverywhere(userKey(grantee, { impersonation }));
  });

  it('a worker-bound session of the grantee gets no share arm (bound at init or per request, or a refused binding)', async () => {
    await refusedEverywhere(userKey(grantee, { sessionId: generateId() }));
    await refusedEverywhere(userKey(grantee, { requestSession: { sessionId: generateId(), refused: false } }));
    await refusedEverywhere(userKey(grantee, { sessionBindingRefused: true }));
  });

  it('a run for the grantee is not built and stays refused; a userless run too (cor:agt:010:01)', async () => {
    await refusedEverywhere(runAuthContext({ id: generateId(), appId: appA, userId: grantee, organizationId: orgId }));
    await refusedEverywhere(runAuthContext({ id: generateId(), appId: appA, userId: null, organizationId: orgId }));
  });

  it('a caller with the grantee\'s id but no recognized credential (no sign-in, user key or portal marker) fails closed', async () => {
    await refusedEverywhere({ userId: grantee, roles: [] });
    await refusedEverywhere({ userId: grantee, clientId: 'internal', roles: [] });
  });

  it('an organization App\'s key gets no share arm, bound to a session or not, even carrying the grantee', async () => {
    await refusedEverywhere({ appId: appA, appKeyId: generateId(), roles: ['READER'], clientId: `app:${appA}` });
    await refusedEverywhere({ appId: appA, appKeyId: generateId(), sessionId: generateId(), roles: ['READER'], clientId: `app:${appA}` });
    await refusedEverywhere(userKey(grantee, { appId: appA, appKeyId: generateId() }));
  });
});
