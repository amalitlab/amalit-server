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
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds as getGraphqlAccessibleMemoryIds, requireMemoryWriteAccess, userPrincipalOnly } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { isShareTakeOut } from '../../modules/core/lib/auth/granteeShareAccess.js';
import {
  canReadMemory, canWriteToMemory, EXPLICIT_REF, filterReadableMemoryIds, getAccessibleMemoryIds,
} from '../../modules/core/mcp/access-control.js';

type Mem = { id: string; urn: string };
let orgId: string;
let owner: string, grantee: string, departed: string, stranger: string;
let appA: string, appB: string;
let freeW: Mem, freeR: Mem, inA: Mem, inB: Mem, privateShared: Mem, departedShare: Mem;

const signIn = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles: [], workerCredential: null, ...extra });
const userKey = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, apiKeyId: generateId(), roles: [], workerCredential: null, ...extra });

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

  it('amalit_list_memories lists each share at the level the gates enforce', async () => {
    const text = await createTestableMcpServer(signIn(grantee)).callToolText('amalit_list_memories', {});
    const line = (m: Mem) => text.split('\n').find((l) => l.includes(`${m.urn}**`)) ?? '';
    expect(line(freeW)).toContain('read-write');
    expect(line(inA)).toContain('read-write');
    expect(line(freeR)).toContain('read-only');
    expect(line(inB)).toContain('read-write');
    expect(text).not.toContain(privateShared.urn);
    expect(text).not.toContain(departedShare.urn);
  });

  it('amalit_get_node reads a shared node and amalit_create_node writes a writer share', async () => {
    const mcp = createTestableMcpServer(signIn(grantee));
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${freeR.urn}:probe` })).toContain('sentinel6352');
    const created = await mcp.callTool('amalit_create_node', { urn: `hrn:node:${freeW.urn}:by-grantee`, name: 'by grantee' });
    expect(created).not.toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: 'by-grantee' } })).toBe(1);
    const refused = await mcp.callTool('amalit_create_node', { urn: `hrn:node:${freeR.urn}:by-grantee`, name: 'by grantee' });
    expect(refused).toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: freeR.id, loc: 'by-grantee' } })).toBe(0);
  });

  it('an App selection lists shares made in that App or free-standing; another App\'s share is reached by naming it', async () => {
    const inAppA = signIn(grantee, { appId: appA });
    const text = await createTestableMcpServer(inAppA).callToolText('amalit_list_memories', {});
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

  it('a writer share downgraded to reader stops writing at once and keeps reading', async () => {
    expect(await canWriteToMemory(db, signIn(grantee), freeW.id, EXPLICIT_REF)).toBe(true);
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: freeW.id, granteeId: grantee } }, data: { role: 'reader' } });
    expect(await canWriteToMemory(db, signIn(grantee), freeW.id, EXPLICIT_REF)).toBe(false);
    expect(await canReadMemory(db, signIn(grantee), freeW.id, EXPLICIT_REF)).toBe(true);
  });

  it('amalit_list_memories labels a share "shared with you", and never the caller\'s own personal memory', async () => {
    const own = await personal('own-g', grantee);
    const text = await createTestableMcpServer(signIn(grantee)).callToolText('amalit_list_memories', {});
    const line = (m: Mem) => text.split('\n').find((l) => l.includes(`${m.urn}**`)) ?? '';
    expect(line(freeW)).toContain('(personal, shared with you, read-write)');
    expect(line(freeR)).toContain('(personal, shared with you, read-only)');
    expect(line(own)).toContain('(personal, read-write)');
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

  // #6561 (cor:dmo:060:08): a share past its end time admits nobody, through the same predicate; the row stays.
  it.each([['sign-in', signIn], ['user or OAuth key', userKey]] as const)('%s: an ended share admits nothing, a share ending later still does', async (_n, who) => {
    await db.memoryShare.updateMany({ where: { granteeId: grantee }, data: { endsAt: new Date('2020-01-01T00:00:00Z') } });
    await refusedEverywhere(who(grantee));
    // The tool calls go in as a sign-in: an MCP tool re-checks a presented key against its row (#1868), which this file has not.
    const mcp = createTestableMcpServer(signIn(grantee));
    for (const m of [freeW, freeR]) {
      expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${m.urn}:probe` }), m.urn).not.toContain('sentinel6352');
    }
    const refused = await mcp.callTool('amalit_create_node', { urn: `hrn:node:${freeW.urn}:after-end`, name: 'after end' });
    expect(refused).toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: 'after-end' } })).toBe(0);
    const listed = await mcp.callToolText('amalit_list_memories', {});
    for (const m of all()) expect(listed, m.urn).not.toContain(m.urn);

    await db.memoryShare.updateMany({ where: { granteeId: grantee }, data: { endsAt: new Date('2999-01-01T00:00:00Z') } });
    expect(await canReadMemory(db, who(grantee), freeR.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, who(grantee), freeW.id, EXPLICIT_REF)).toBe(true);
    expect(await createTestableMcpServer(signIn(grantee)).callToolText('amalit_get_node', { urn: `hrn:node:${freeR.urn}:probe` })).toContain('sentinel6352');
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
    await refusedEverywhere({ workerCredential: null, userId: grantee, roles: [] });
    await refusedEverywhere({ workerCredential: null, userId: grantee, clientId: 'internal', roles: [] });
  });

  it('an organization App\'s key gets no share arm, bound to a session or not, even carrying the grantee', async () => {
    await refusedEverywhere({ workerCredential: null, appId: appA, appKeyId: generateId(), roles: ['READER'], clientId: `app:${appA}` });
    await refusedEverywhere({ workerCredential: null, appId: appA, appKeyId: generateId(), sessionId: generateId(), roles: ['READER'], clientId: `app:${appA}` });
    await refusedEverywhere(userKey(grantee, { appId: appA, appKeyId: generateId() }));
  });
});

describe('#6352 BLIND on #6774: the admin discovery branch', { timeout: CASE_TIMEOUT }, () => {
  const NO_MATCH = 'No memory matches. Use amalit_list_memories to see what is available.';
  const runTaskHint = (auth: AuthContext, memory: string) =>
    createTestableMcpServer(auth).callToolText('amalit_run_task', { memory, task: 'nothing-6352' });
  // An org knowledge memory every caller here can read, so a refused share reads as exactly NO_MATCH (the hint missed
  // a non-empty readable set), never as the empty-set answer.
  const readableElsewhere = () => db.memory.create({
    data: { id: generateId(), urn: 'org6352.example:kb', name: 'kb', class: 'knowledge', organizationId: orgId },
  });

  // F1: getAccessibleMemoryIds answers "see all" (null) for a platform role, which leaves out other people's personal
  // memories; runTools' listRunnableMemories adds the caller's shares back, and the row gate decides each.
  it('a platform admin who is a grantee finds the shared memory by name in amalit_run_task discovery', async () => {
    for (const roles of [['ADMIN'], ['OWNER']] as NonNullable<AuthContext['roles']>[]) {
      // The hint resolved to the shared memory itself (exact text): without the share branch the answer is a miss.
      expect(await runTaskHint(signIn(grantee, { roles }), freeW.urn), roles[0]).toBe('No runnable task matching "nothing-6352" in free-w.');
      expect(await runTaskHint(signIn(grantee, { roles }), freeR.urn), roles[0]).toBe('No runnable task matching "nothing-6352" in free-r.');
    }
  });

  it('a platform admin with no share does not find another person\'s personal memory (control)', async () => {
    await readableElsewhere();
    expect(await runTaskHint(signIn(stranger, { roles: ['ADMIN'] }), freeW.urn)).toBe(NO_MATCH);
  });

  it('a soft-deleted shared memory, a private row and a share of someone who left are not found by an admin grantee', async () => {
    await readableElsewhere();
    await db.memory.update({ where: { id: freeW.id }, data: { deletedAt: new Date() } });
    const admin = signIn(grantee, { roles: ['ADMIN'] });
    expect(await runTaskHint(admin, freeW.urn)).toBe(NO_MATCH);
    expect(await runTaskHint(admin, privateShared.urn)).toBe(NO_MATCH);
    expect(await runTaskHint(signIn(departed, { roles: ['ADMIN'] }), departedShare.urn)).toBe(NO_MATCH);
  });

  it('an admin calling through a user-owned App key gets no share arm in discovery', async () => {
    await readableElsewhere();
    expect(await runTaskHint(userKey(grantee, { roles: ['ADMIN'], appId: appA, appKeyId: generateId() }), inA.urn)).toBe(NO_MATCH);
  });
});

// LOCAL (Jake) F1/F2 on #6774: GraphQL doors that ask the MCP read gate and copy or move content OUT of the memory read.
// With the share arm they would hand a grantee the owner's personal content in a memory the grantee owns. A share admits
// reading (and, for a writer, writing) the shared memory, not exporting it: cloneMemory parity.
describe('#6352 LOCAL on #6774: a share does not copy or move content out of the shared memory', { timeout: CASE_TIMEOUT }, () => {
  const M = resolvers.Mutation as any;
  const gql = (userId: string) => ({ db, ...signIn(userId), portalHumanUserId: userId }) as unknown as Context;
  const refusal = async (p: Promise<unknown>) => {
    try { await p; } catch (e: any) { return { code: e.extensions?.code, message: e.message as string }; }
    throw new Error('expected a refusal');
  };
  let mine: Mem;

  beforeEach(async () => {
    // A CONTRIBUTOR grantee, so the target org's non-reader rule would let the extract through without the owner check.
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: grantee }, data: { role: 'CONTRIBUTOR' } });
    mine = await personal('mine', grantee);
    for (const m of [freeW, freeR]) {
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'sub', name: 'sub', content: 'subtree6352' } });
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'sub:leaf', name: 'leaf', content: 'leaf6352' } });
    }
  }, HOOK_TIMEOUT);

  const extract = (userId: string, m: Mem, move: boolean, slug: string) => M.extractParentNodeToMemory(
    {}, { parentRef: `hrn:node:${m.urn}:sub`, targetUrn: `hrn:mem:org6352.example:${slug}`, move }, gql(userId));

  it('extractParentNodeToMemory: a reader grantee cannot copy, a writer grantee cannot move; the owner can', async () => {
    expect(await refusal(extract(grantee, freeR, false, 'copied'))).toEqual({
      code: 'FORBIDDEN', message: 'Forbidden: only the owner can extract from a personal memory' });
    expect(await refusal(extract(grantee, freeW, true, 'moved'))).toEqual({
      code: 'FORBIDDEN', message: 'Forbidden: only the owner can extract from a personal memory' });
    expect(await db.memory.count({ where: { urn: { in: ['org6352.example:copied', 'org6352.example:moved'] } } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(2);
    await extract(owner, freeW, true, 'owner-moved');
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(0);
  });

  it('cloneNode: a grantee cannot clone a shared node into another memory; a writer clones inside the shared memory', async () => {
    const copyOut = 'Forbidden: only the owner may take content out of a shared memory';
    for (const m of [freeR, freeW]) {
      expect(await refusal(M.cloneNode({}, { sourceRef: `hrn:node:${m.urn}:probe`, targetMemoryRef: mine.id }, gql(grantee))))
        .toEqual({ code: 'FORBIDDEN', message: copyOut });
    }
    expect(await db.node.count({ where: { memoryId: mine.id } })).toBe(0);
    const inside = await M.cloneNode({}, { sourceRef: `hrn:node:${freeW.urn}:probe`, targetUrn: `hrn:node:${freeW.urn}:probe-copy` }, gql(grantee));
    expect(inside.memoryId).toBe(freeW.id);
    // Control: the owner copies out of their own memory.
    const ownerMine = await personal('owner-mine', owner);
    const out = await M.cloneNode({}, { sourceRef: `hrn:node:${freeR.urn}:probe`, targetMemoryRef: ownerMine.id }, gql(owner));
    expect(out.memoryId).toBe(ownerMine.id);
  });

  it('moveNode and amalit_move_node keep a reader and a writer grantee inside the shared memory', async () => {
    const moveOut = 'Forbidden: only the owner may take content out of a shared memory';
    // MCP (cor:dmo:060:08).
    const mcp = createTestableMcpServer(signIn(grantee));
    expect(await mcp.callToolText('amalit_move_node', { urn: `hrn:node:${freeW.urn}:sub`, targetUrn: `hrn:node:${mine.urn}:sub` }))
      .toBe(`${moveOut}.`);
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(2);
    expect(await db.node.count({ where: { memoryId: mine.id } })).toBe(0);
    // GraphQL (cor:api:190:02, write access to both memories): a reader grantee is refused, the shared memory untouched.
    expect((await refusal(M.moveNode({}, { sourceRef: `hrn:node:${freeR.urn}:sub`, targetMemoryRef: mine.id }, gql(grantee)))).code)
      .toBe('FORBIDDEN');
    expect(await db.node.count({ where: { memoryId: freeR.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(2);
    // Inside the shared memory, over both surfaces.
    const inside = await M.moveNode({}, { sourceRef: `hrn:node:${freeW.urn}:sub`, targetUrn: `hrn:node:${freeW.urn}:moved` }, gql(grantee));
    expect(inside.memoryId).toBe(freeW.id);
    expect(await mcp.callToolText('amalit_move_node', { urn: `hrn:node:${freeW.urn}:moved`, targetUrn: `hrn:node:${freeW.urn}:sub` }))
      .not.toContain('Forbidden');
    // GraphQL (cor:dmo:060:08, hadron-internal#143): a writer grantee cannot move the subtree out either; the owner can.
    expect(await refusal(M.moveNode({}, { sourceRef: `hrn:node:${freeW.urn}:sub`, targetMemoryRef: mine.id }, gql(grantee))))
      .toEqual({ code: 'FORBIDDEN', message: moveOut });
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(2);
    expect(await db.node.count({ where: { memoryId: mine.id } })).toBe(0);
    const ownerDest = await personal('owner-dest-gql', owner);
    const out = await M.moveNode({}, { sourceRef: `hrn:node:${freeW.urn}:sub`, targetMemoryRef: ownerDest.id }, gql(owner));
    expect(out.memoryId).toBe(ownerDest.id);
    expect(await db.node.count({ where: { memoryId: ownerDest.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(2);
    expect(await db.node.count({ where: { memoryId: freeW.id, loc: { in: ['sub', 'sub:leaf'] }, deletedAt: null } })).toBe(0);
  });

  it('isShareTakeOut refuses only a person whom a share alone admits; every other writer of a personal memory moves out', async () => {
    // Only the share arm admits a person other than the owner to write a personal memory: each other caller that names a
    // user who is not the owner is refused by canWriteToMemory before a door asks isShareTakeOut.
    const impersonation = { sessionId: generateId(), adminUserId: stranger, orgId } as unknown as AuthContext['impersonation'];
    for (const caller of [
      signIn(stranger), userKey(grantee, { impersonation }), userKey(grantee, { sessionId: generateId() }),
      userKey(grantee, { appId: appA, appKeyId: generateId() }),
      runAuthContext({ id: generateId(), appId: appA, userId: grantee, organizationId: orgId }),
    ]) {
      expect(await canWriteToMemory(db, caller, freeW.id, EXPLICIT_REF), JSON.stringify(caller)).toBe(false);
      expect(await canWriteToMemory(db, caller, inA.id, EXPLICIT_REF), JSON.stringify(caller)).toBe(false);
    }
    // The answer itself: a share grantee only, never the owner, a userless caller (a run or a pure App key), or another class.
    expect(await isShareTakeOut(db, grantee, freeW.id)).toBe(true);
    expect(await isShareTakeOut(db, owner, freeW.id)).toBe(false);
    expect(await isShareTakeOut(db, null, freeW.id)).toBe(false);
    expect(await isShareTakeOut(db, grantee, mine.id)).toBe(false);
    expect(await isShareTakeOut(db, stranger, privateShared.id)).toBe(false);
    // The owner moves out through either personal credential, over MCP. The key is a real row: an MCP door may re-check a
    // presented key against it (#1868), so a made-up id would test a key that does not exist.
    const ownerDest = await personal('owner-dest-mcp', owner);
    const { userApiKey } = await mintUserApiKey(db, { userId: owner, createdBy: owner, label: null, issuedVia: 'portal' });
    for (const [who, loc] of [[signIn(owner), 'sub'], [userKey(owner, { apiKeyId: userApiKey.id }), 'probe']] as const) {
      const text = await createTestableMcpServer(who).callToolText('amalit_move_node',
        { urn: `hrn:node:${freeW.urn}:${loc}`, targetUrn: `hrn:node:${ownerDest.urn}:${loc}` });
      expect(await db.node.count({ where: { memoryId: ownerDest.id, loc, deletedAt: null } }), text).toBe(1);
    }
  });

  it('a writer grantee cannot delete, rename or re-share the shared memory: those doors are the owner\'s and ask no write gate', async () => {
    const other = (await db.user.create({ data: { handle: 'other6352' } })).id;
    const del = await refusal(M.deleteMemory({}, { ref: freeW.id }, gql(grantee)));
    const rename = await refusal(M.updateMemory({}, { ref: freeW.id, name: 'renamed' }, gql(grantee)));
    const reshare = await refusal(M.createMemoryShare({}, { memoryRef: freeW.id, granteeRef: other, role: 'reader' }, gql(grantee)));
    for (const r of [del, rename, reshare]) expect(r.code, r.message).toBe('FORBIDDEN');
    const after = await db.memory.findUniqueOrThrow({ where: { id: freeW.id }, select: { name: true, deletedAt: true } });
    expect(after).toEqual({ name: 'free-w', deletedAt: null });
    expect(await db.memoryShare.count({ where: { memoryId: freeW.id, granteeId: other } })).toBe(0);
    // Control: the owner renames it.
    expect((await M.updateMemory({}, { ref: freeW.id, name: 'renamed' }, gql(owner))).name).toBe('renamed');
  });

  it('over MCP a writer grantee manages nothing: lock and unlock answer not found, and no tool deletes, renames or shares', async () => {
    // MCP has no tool that deletes, renames or shares a memory; amalit_lock_memory and amalit_unlock_memory are the only
    // memory-level manage doors, and they ask for the owner, not for write access.
    for (const tool of ['amalit_lock_memory', 'amalit_unlock_memory']) {
      const args = tool === 'amalit_unlock_memory' ? { memoryUrn: freeW.urn, passphrase: 'not-the-owner-6352' } : { memoryUrn: freeW.urn };
      expect(await createTestableMcpServer(signIn(grantee), { sessionId: `grantee-${tool}` }).callToolText(tool, args), tool)
        .toBe('Memory not found.');
    }
    // Control: the owner passes the same gate and reaches the memory (it is not encrypted).
    expect(await createTestableMcpServer(signIn(owner), { sessionId: 'owner-unlock' })
      .callToolText('amalit_unlock_memory', { memoryUrn: freeW.urn, passphrase: 'any-6352' }))
      .toBe(`Memory "${freeW.urn}" is not encrypted.`);
    // Every memory-level tool, so a new one (a delete, rename or share door) fails here until it is pinned for a grantee.
    expect(createTestableMcpServer(signIn(owner)).toolNames().filter((t) => /memor(y|ies)/.test(t)).sort()).toEqual([
      'amalit_create_app_memory', 'amalit_create_memory', 'amalit_list_memories',
      'amalit_lock_memory', 'amalit_set_active_memory', 'amalit_unlock_memory',
    ]);
  });

  it('mergeNodes: a grantee cannot fold a shared node into a node of another memory; the owner can', async () => {
    const target = await db.node.create({ data: { id: generateId(), memoryId: mine.id, loc: 'into', name: 'into', content: 'mine' } });
    const src = await db.node.findFirstOrThrow({ where: { memoryId: freeR.id, loc: 'probe' } });
    expect(await refusal(M.mergeNodes({}, { input: { source: src.id, target: target.id, include: ['CONTENT'] } }, gql(grantee))))
      .toEqual({ code: 'FORBIDDEN', message: 'Forbidden: only the owner may take content out of a shared memory' });
    expect((await db.node.findUniqueOrThrow({ where: { id: target.id } })).content).toBe('mine');
    const ownerTarget = await db.node.create({
      data: { id: generateId(), memoryId: (await personal('owner-into', owner)).id, loc: 'into', name: 'into', content: 'own' } });
    await M.mergeNodes({}, { input: { source: src.id, target: ownerTarget.id, include: ['CONTENT'] } }, gql(owner));
    expect((await db.node.findUniqueOrThrow({ where: { id: ownerTarget.id } })).content).toContain('sentinel6352');
  });

  it('mergeNodes: a writer grantee merges two nodes inside the shared memory, an ordinary write there', async () => {
    const node = (loc: string, content: string) =>
      db.node.create({ data: { id: generateId(), memoryId: freeW.id, loc, name: loc, content } });
    const src = await node('in-src', 'inside6352');
    const target = await node('in-target', 'w');
    await M.mergeNodes({}, { input: { source: src.id, target: target.id, include: ['CONTENT'] } }, gql(grantee));
    expect((await db.node.findUniqueOrThrow({ where: { id: target.id } })).content).toContain('inside6352');
  });
});

// QA (Colin) F1 on #6774 at 681cb6c7: GraphQL's getAccessibleMemoryIds had no share fold in its platform admin branch, and
// MCP amalit_find_nodes (through Query.findNodes) and amalit_search take their scope from it, so an admin grantee found a
// share through discovery only. The admin branch now folds the caller's live shares exactly as the branch for every other
// user does (one helper).
describe('#6352 QA on #6774: an admin grantee finds a share through node search and global search', { timeout: CASE_TIMEOUT }, () => {
  const call = (auth: AuthContext, tool: string, args: Record<string, unknown>) => createTestableMcpServer(auth).callToolText(tool, args);
  const adminOf = (userId: string, extra: Partial<AuthContext> = {}) => signIn(userId, { roles: ['ADMIN'], ...extra });
  const finds = async (auth: AuthContext) => ({
    findAll: await call(auth, 'amalit_find_nodes', { query: 'sentinel6352', allMemories: true, limit: 50 }),
    findOne: await call(auth, 'amalit_find_nodes', { query: 'sentinel6352', memoryUrn: `hrn:mem:${freeR.urn}` }),
    // amalit_search matches literal substrings of names and locs, not body text: the fixture's nodes are named 'probe'.
    search: await call(auth, 'amalit_search', { query: 'probe', limit: 50 }),
    // Jake's LOCAL F2: the list surface, which takes the same accessible set.
    list: await call(auth, 'amalit_list_nodes', { memoryUrn: `hrn:mem:${freeR.urn}` }),
  });
  const gqlIds = (auth: AuthContext, onlyMemoryId?: string) => getGraphqlAccessibleMemoryIds({ db, ...auth } as unknown as Context, onlyMemoryId);
  // GraphQL findNodes itself, as the portal calls it: the memories of its hits.
  const gqlFind = async (auth: AuthContext) => new Set((await resolvers.Query.findNodes(null, { query: 'sentinel6352', limit: 50 }, { db, ...auth } as unknown as Context))
    .hits.map((hit) => hit.node.memoryId));

  it('an admin grantee finds the shared node in every form; the GraphQL set holds every live share and nothing else', async () => {
    const admin = adminOf(grantee);
    const r = await finds(admin);
    for (const [form, out] of Object.entries(r)) expect(out, form).toContain('free-r:probe');
    expect(r.findAll).toContain('free-w:probe');
    const ids = new Set(await gqlIds(admin));
    for (const m of [freeW, freeR, inA, inB]) expect(ids.has(m.id), m.urn).toBe(true);
    for (const m of [privateShared, departedShare]) expect(ids.has(m.id), m.urn).toBe(false);
    // The point read (`node(ref:)`, `memory(ref:)`) asks the same branch scoped to one memory.
    expect(await gqlIds(admin, freeR.id)).toEqual([freeR.id]);
    const hits = await gqlFind(admin);
    for (const m of [freeW, freeR]) expect(hits.has(m.id), m.urn).toBe(true);
  });

  it.each([
    ['deleted', () => db.memoryShare.deleteMany({ where: { memoryId: freeR.id, granteeId: grantee } })],
    ['past its end time', () => db.memoryShare.updateMany({ where: { memoryId: freeR.id, granteeId: grantee }, data: { endsAt: new Date(Date.now() - 60_000) } })],
  ] as const)('a share %s is found in none of the forms', async (_n, end) => {
    await end();
    const r = await finds(adminOf(grantee));
    for (const [form, out] of Object.entries(r)) expect(out, form).not.toContain('free-r:probe');
    expect(new Set(await gqlIds(adminOf(grantee))).has(freeR.id)).toBe(false);
    expect(await gqlIds(adminOf(grantee), freeR.id)).toEqual([]);
    expect((await gqlFind(adminOf(grantee))).has(freeR.id)).toBe(false);
  });

  it('an admin who is not a grantee, and an impersonated admin session, find no personal memory of the owner', async () => {
    const r = await finds(adminOf(stranger));
    for (const [form, out] of Object.entries(r)) for (const m of ['free-r', 'free-w']) expect(out, form).not.toContain(`${m}:probe`);
    const strangerHits = await gqlFind(adminOf(stranger));
    for (const m of [freeW, freeR]) expect(strangerHits.has(m.id), m.urn).toBe(false);
    const impersonation = { sessionId: generateId(), adminUserId: stranger, orgId } as unknown as AuthContext['impersonation'];
    const ids = new Set(await gqlIds(adminOf(grantee, { impersonation })));
    for (const m of [freeW, freeR, inA, inB]) expect(ids.has(m.id), m.urn).toBe(false);
  });
});

// SECURITY (Rook) P2 on #6774 at ddc5dc42, Wolfgang's ruling: GraphQL's share fold asked only `userId && !impersonation`,
// so a worker-bound or refused session of a grantee, admin-held or not, found a share's nodes through amalit_find_nodes and
// amalit_search (both take their scope from GraphQL's getAccessibleMemoryIds), against the PR's rule that a bound session
// gets no share arm. The fold now asks the refusal half of MCP's principal rule (`refusedShareArm`) for both user branches,
// from one helper; the credential half stays MCP's, since GraphQL also runs on contexts the server builds for a person.
describe('#6352 SECURITY on #6774: a bound or refused session finds no share through node search or global search', { timeout: CASE_TIMEOUT }, () => {
  const call = (auth: AuthContext, tool: string, args: Record<string, unknown>) => createTestableMcpServer(auth).callToolText(tool, args);
  const finds = async (auth: AuthContext) => ({
    findAll: await call(auth, 'amalit_find_nodes', { query: 'sentinel6352', allMemories: true, limit: 50 }),
    findOne: await call(auth, 'amalit_find_nodes', { query: 'sentinel6352', memoryUrn: `hrn:mem:${freeR.urn}` }),
    search: await call(auth, 'amalit_search', { query: 'probe', limit: 50 }),
  });
  const gqlIds = (auth: AuthContext, onlyMemoryId?: string) => getGraphqlAccessibleMemoryIds({ db, ...auth } as unknown as Context, onlyMemoryId);
  const gqlFind = async (auth: AuthContext) => new Set((await resolvers.Query.findNodes(null, { query: 'sentinel6352', limit: 50 }, { db, ...auth } as unknown as Context))
    .hits.map((hit) => hit.node.memoryId));
  const shared = (): Mem[] => [freeW, freeR, inA, inB];
  const holders = [['a non-admin', [] as NonNullable<AuthContext['roles']>], ['a platform admin', ['ADMIN'] as NonNullable<AuthContext['roles']>]] as const;

  it.each(holders)('%s grantee acting as themselves finds the share (control)', async (_n, roles) => {
    const r = await finds(userKey(grantee, { roles: [...roles] }));
    for (const [form, out] of Object.entries(r)) expect(out, form).toContain('free-r:probe');
    const ids = new Set(await gqlIds(userKey(grantee, { roles: [...roles] })));
    for (const m of shared()) expect(ids.has(m.id), m.urn).toBe(true);
  });

  const bound: ReadonlyArray<readonly [string, Partial<AuthContext>]> = [
    ['bound at init', { sessionId: generateId() }],
    ['bound per request', { requestSession: { sessionId: generateId(), refused: false } } as Partial<AuthContext>],
    ['a refused binding', { sessionBindingRefused: true }],
  ];
  for (const [holder, roles] of holders) {
    it.each(bound)(`${holder} holder's worker session, %s, finds no share in any form`, async (_n, session) => {
      const worker = userKey(grantee, { roles: [...roles], ...session });
      const r = await finds(worker);
      for (const [form, out] of Object.entries(r)) for (const m of ['free-r', 'free-w', 'in-a', 'in-b']) expect(out, form).not.toContain(`${m}:probe`);
      // BLIND F4: each form answered, and answered empty or not found, so the absences above are not a failed call.
      expect(r.findAll).toContain('No nodes found matching "sentinel6352"');
      expect(r.findOne).toContain('Memory not found or invalid');
      expect(r.search).toContain('No results for "probe"');
      const ids = new Set(await gqlIds(worker));
      for (const m of shared()) expect(ids.has(m.id), m.urn).toBe(false);
      expect(await gqlIds(worker, freeR.id)).toEqual([]);
      const hits = await gqlFind(worker);
      for (const m of shared()) expect(hits.has(m.id), m.urn).toBe(false);
    });
  }

  it.each(holders)('%s grantee in a context the server builds for the person ({ db, userId, roles }) keeps the share', async (_n, roles) => {
    const person = { userId: grantee, roles: [...roles] } as AuthContext;
    const ids = new Set(await gqlIds(person));
    for (const m of shared()) expect(ids.has(m.id), m.urn).toBe(true);
    const hits = await gqlFind(person);
    for (const m of [freeW, freeR]) expect(hits.has(m.id), m.urn).toBe(true);
  });

  // Rook's P3-1: the fold's membership clause, asked through the GraphQL set (a share of someone who left the org).
  it.each(holders)('%s grantee who left the owning organization gets no share through the GraphQL set', async (_n, roles) => {
    const gone = signIn(departed, { roles: [...roles] });
    expect(new Set(await gqlIds(gone)).has(departedShare.id)).toBe(false);
    expect(await gqlIds(gone, departedShare.id)).toEqual([]);
    expect((await gqlFind(gone)).has(departedShare.id)).toBe(false);
  });
});

// SECURITY (Rook) P3-A and P3-B on #6774 at 1e9b1287, Wolfgang's fold ruling (comment 7863352699). P3-B: `userPrincipalOnly`
// dropped the session binding, so a bound or refused session regained the share in the own-right reads
// (`memoryIdsHeldIndependently`, `holdsContentReadIndependently`), and `App.attachedMemories` and `appMemoryScope`'s attached
// rows listed the link entry of a shared personal memory to the holder's worker. The narrowed context now carries the
// refusal (`shareArmRefused`). P3-A and BLIND F3: the GraphQL set refuses a run, an impersonation and an App key, each pinned.
describe('#6352 SECURITY P3-A/P3-B on #6774: own-right reads and every refused principal through the GraphQL set', { timeout: CASE_TIMEOUT }, () => {
  const Q = resolvers.Query as any;
  const ctxOf = (auth: AuthContext) => ({ db, ...auth } as unknown as Context);
  const gqlIds = (auth: AuthContext, onlyMemoryId?: string) => getGraphqlAccessibleMemoryIds(ctxOf(auth), onlyMemoryId);
  const attached = async (auth: AuthContext): Promise<string[]> =>
    (((await (resolvers as any).App.attachedMemories({ id: ownApp }, {}, ctxOf(auth))) ?? []) as Array<{ memory: { id: string } }>)
      .map((e) => e.memory.id);
  const scoped = async (auth: AuthContext): Promise<string[]> =>
    ((await Q.appMemoryScope({}, { appRef: ownApp, limit: 200 }, ctxOf(auth))) as { items: Array<{ memoryId: string }> }).items
      .map((r) => r.memoryId);
  const holders = [['a non-admin', [] as NonNullable<AuthContext['roles']>], ['a platform admin', ['ADMIN'] as NonNullable<AuthContext['roles']>]] as const;
  const bound: ReadonlyArray<readonly [string, Partial<AuthContext>]> = [
    ['bound', { sessionId: generateId() }],
    ['a refused binding', { sessionBindingRefused: true }],
  ];

  let ownApp: string;
  beforeEach(async () => {
    // A personal memory's link counts only on an App its owner owns, attached by that owner (appMemoryLinks.ts), so the
    // owner attaches the shared memory to their own App: an active link. The grantee is an owner-role member of it, so
    // `attachedMemories` is not the plain member's withheld projection (#5636) and the link entry reaches them.
    ownApp = (await db.app.create({ data: { ownerUserId: owner, name: 'own', urn: 'owner6352:own' } })).id;
    await db.appMember.create({ data: { appId: ownApp, userId: grantee, role: 'owner' } });
    await db.appMemoryLink.create({ data: { appId: ownApp, memoryId: freeR.id, attachedBy: owner } });
  }, HOOK_TIMEOUT);

  it.each(holders)('%s grantee acting as themselves sees the attached share in attachedMemories and appMemoryScope (control)', async (_n, roles) => {
    const person = userKey(grantee, { roles: [...roles] });
    expect(await attached(person)).toContain(freeR.id);
    expect(await scoped(person)).toContain(freeR.id);
  });

  for (const [holder, roles] of holders) {
    it.each(bound)(`${holder} holder's worker session, %s, sees no attached share in attachedMemories or appMemoryScope`, async (_n, session) => {
      const worker = userKey(grantee, { roles: [...roles], ...session });
      expect(await attached(worker)).not.toContain(freeR.id);
      expect(await scoped(worker)).not.toContain(freeR.id);
    });
  }

  it('a context narrowed twice keeps the refusal (userPrincipalOnly of its own result)', () => {
    const worker = ctxOf(userKey(grantee, { sessionId: generateId() }));
    expect(userPrincipalOnly(userPrincipalOnly(worker)).shareArmRefused).toBe(true);
    expect(userPrincipalOnly(ctxOf(userKey(grantee))).shareArmRefused).toBeUndefined();
  });

  const refused: ReadonlyArray<readonly [string, (roles: NonNullable<AuthContext['roles']>) => AuthContext]> = [
    ['a run for the grantee', (roles) => ({ ...runAuthContext({ id: generateId(), appId: appA, userId: grantee, organizationId: orgId }), roles })],
    ['an impersonation of the grantee', (roles) => userKey(grantee, {
      roles, impersonation: { sessionId: generateId(), adminUserId: stranger, orgId } as unknown as AuthContext['impersonation'],
    })],
    ['an App key carrying the grantee', (roles) => userKey(grantee, { roles, appId: appA, appKeyId: generateId() })],
  ];
  for (const [holder, roles] of holders) {
    it.each(refused)(`%s (${holder}) gets no share through the GraphQL set`, async (_n, make) => {
      const auth = make([...roles]);
      const ids = new Set(await gqlIds(auth));
      for (const m of [freeW, freeR, inA, inB]) expect(ids.has(m.id), m.urn).toBe(false);
      expect(await gqlIds(auth, freeR.id)).toEqual([]);
    });
  }
});
