/**
 * #6212 (cor:dmo:060:20 QCT A, cor:acl:120:01/:02): a userless App key's `global` search on a user-owned App returns the
 * key's own reach among the owner's memories (a personal memory made in this App or outside any App) and nothing wider.
 * The `accessible` intersection keeps another App's personal memory, a share made in another App, the owner's private
 * memory (QCO open) and an unrelated user's memory concealed. Controls: a key on an organization's App keeps the org view,
 * and the owner's own `global` view is unchanged (QAO open).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../api/graphql/schema/resolvers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../mcp/server.js';
import { resolveNamedScopeForQuery, resolveSearchScope } from '../../../modules/core/lib/scopes.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
type Mem = { id: string; urn: string };
let owner: { id: string }, member: { id: string }, stranger: { id: string };
let appA: { id: string }, appB: { id: string }, orgApp: { id: string }, agent: { id: string };
let orgId: string;
let pA: Mem, pFree: Mem, pB: Mem, priv: Mem, shareB: Mem, unrel: Mem, orgKnowledge: Mem;
/** The id of the one `probe6212` node seeded in each memory (memory id -> node id), for the typed hit assertions (#6480). */
const probeNodeId = new Map<string, string>();
type Hit = { entityType: string; id: string; memoryId?: string | null; urn?: string | null; name?: string | null; description?: string | null };
/** #6480: a hit counts only by its typed identifiers, never by a URN that happens to appear somewhere in the serialized hits. */
const hasNodeHit = (hits: Hit[], m: Mem) => hits.some((h) => String(h.entityType).toLowerCase() === 'node' && h.id === probeNodeId.get(m.id) && h.memoryId === m.id);
const hasMemoryHit = (hits: Hit[], m: Mem) => hits.some((h) => String(h.entityType).toLowerCase() === 'memory' && h.id === m.id);

const userCtx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const keyCtx = (appId: string): Context => ({ workerCredential: null, db, appId, appKeyId: generateId(), roles: ['READER'] });
const keyClient = (appId: string) => createTestableMcpServer({ workerCredential: null, appId, appKeyId: generateId(), roles: ['READER'], clientId: `app:${appId}` });
const makeIn = (appId: string, userId: string, memoryClass: 'personal' | 'private'): Promise<Mem> =>
  M.createMemoryInApp(null, { appRef: appId, agentRef: agent.id, memoryClass }, userCtx(userId));
const nodeUrn = (m: Mem) => `hrn:node:${m.urn}:probe6212`;

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { handle: 'owner6212' } });
  member = await db.user.create({ data: { handle: 'member6212' } });
  stranger = await db.user.create({ data: { handle: 'stranger6212' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'owner6212:agent', ownerUserId: owner.id } });
  appA = await db.app.create({ data: { id: generateId(), name: 'a', urn: 'owner6212:app-a', ownerUserId: owner.id } });
  appB = await db.app.create({ data: { id: generateId(), name: 'b', urn: 'owner6212:app-b', ownerUserId: owner.id } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org6212.example' } });
  orgId = org.id;
  orgApp = await db.app.create({ data: { id: generateId(), name: 'org app', urn: 'org6212.example:app', organizationId: org.id } });
  for (const app of [appA, appB]) {
    await createDbAppAgent(db, app.id, agent.id);
    await createDbAppMember(db, app.id, member.id, 'member');
  }
  pA = await makeIn(appA.id, owner.id, 'personal');
  priv = await makeIn(appA.id, owner.id, 'private');
  pB = await makeIn(appB.id, owner.id, 'personal');
  shareB = await makeIn(appB.id, member.id, 'personal');
  await db.memoryShare.create({ data: { memoryId: shareB.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
  pFree = await db.memory.create({ data: { id: generateId(), urn: 'owner6212:free', name: 'free', class: 'personal', userId: owner.id, ownerUserId: owner.id } });
  unrel = await db.memory.create({ data: { id: generateId(), urn: 'stranger6212:unrel', name: 'unrel', class: 'personal', userId: stranger.id, ownerUserId: stranger.id } });
  // The organization App's own memory: its key reads it, so the org control below proves org content is found.
  orgKnowledge = await db.memory.create({ data: { id: generateId(), urn: 'org6212.example:kb', name: 'kb', class: 'app', organizationId: org.id, appId: orgApp.id } });
  probeNodeId.clear();
  for (const m of [pA, pFree, pB, priv, shareB, unrel, orgKnowledge]) {
    const id = generateId();
    probeNodeId.set(m.id, id);
    await db.node.create({ data: { id, memoryId: m.id, loc: 'probe6212', name: 'probe6212', content: 'sentinel6212' } });
  }
});

describe('#6212 resolveSearchScope: a userless key on a user-owned App', () => {
  it('the direct ladder call: global holds P-A and P-FREE and none of the concealed four', async () => {
    const r = await resolveSearchScope(keyCtx(appA.id), { scopeArg: 'global', appId: appA.id, ambient: false, activeOrg: { kind: 'user-owned' } });
    expect(r?.kind).toBe('user-owned');
    expect(r?.memoryIds).toEqual(expect.arrayContaining([pA.id, pFree.id]));
    for (const hidden of [pB, priv, shareB, unrel, orgKnowledge]) expect(r?.memoryIds).not.toContain(hidden.id);
  });

  it('the GraphQL entry (resolveNamedScopeForQuery): the same set', async () => {
    const r = await resolveNamedScopeForQuery(keyCtx(appA.id), 'global', null, null);
    expect(r.kind).toBe('user-owned');
    expect(r.memoryIds).toEqual(expect.arrayContaining([pA.id, pFree.id]));
    for (const hidden of [pB, priv, shareB, unrel, orgKnowledge]) expect(r.memoryIds).not.toContain(hidden.id);
  });

  it('the key for App B sees P-B and P-FREE, never P-A', async () => {
    const r = await resolveNamedScopeForQuery(keyCtx(appB.id), 'global', null, null);
    expect(r.memoryIds).toEqual(expect.arrayContaining([pB.id, pFree.id]));
    for (const hidden of [pA, priv, unrel]) expect(r.memoryIds).not.toContain(hidden.id);
  });

  it('control: a key on an organization App keeps the org view', async () => {
    const r = await resolveNamedScopeForQuery(keyCtx(orgApp.id), 'global', null, null);
    expect(r.kind).toBe('global');
    expect(r.orgScopeId).toBe(orgId);
    expect(r.memoryIds).toContain(orgKnowledge.id);
    for (const hidden of [pA, pFree, pB, priv, shareB, unrel]) expect(r.memoryIds).not.toContain(hidden.id);
  });

  it('control: the owner\'s own global view is unchanged (QAO open)', async () => {
    const r = await resolveNamedScopeForQuery(userCtx(owner.id), 'global', appA.id, null);
    expect(r.kind).toBe('user-owned');
    expect([...(r.memoryIds ?? [])].sort()).toEqual([pA.id, pFree.id, pB.id, priv.id].sort());
  });

  it('a key on a deleted user-owned App gets nothing', async () => {
    await db.app.update({ where: { id: appA.id }, data: { deletedAt: new Date() } });
    const r = await resolveNamedScopeForQuery(keyCtx(appA.id), 'global', null, null);
    expect(r.memoryIds).toEqual([]);
  });
});

describe('#6212 GraphQL globalSearch, scope global, as the key', () => {
  it('finds the nodes of P-A and P-FREE and none of the concealed', async () => {
    const res = await Q.globalSearch(null, { query: 'probe6212', entityTypes: ['node'], scope: 'global' }, keyCtx(appA.id));
    const text = JSON.stringify(res.hits);
    for (const m of [pA, pFree]) expect(text).toContain(m.urn);
    for (const m of [pB, priv, shareB, unrel, orgKnowledge]) expect(text).not.toContain(m.urn);
  });

  it('finds the memories P-A and P-FREE and none of the concealed', async () => {
    const res = await Q.globalSearch(null, { query: '6212', entityTypes: ['memory'], scope: 'global' }, keyCtx(appA.id));
    const text = JSON.stringify(res.hits);
    for (const m of [pA, pFree]) expect(text).toContain(m.urn);
    for (const m of [pB, priv, shareB, unrel, orgKnowledge]) expect(text).not.toContain(m.urn);
  });
});

describe('#6212 control: the same queries find each concealed fixture for a caller who may read it', () => {
  // Without this, an exclusion above could pass only because a fixture never matched the query.
  const readers = (): Array<[string, Mem, Context]> => [
    ['P-B (owner)', pB, userCtx(owner.id)],
    ['PRIV (owner)', priv, userCtx(owner.id)],
    ['SHARE-B (its member)', shareB, userCtx(member.id)],
    ['UNREL (stranger)', unrel, userCtx(stranger.id)],
    ['ORG APP MEMORY (the organization App key)', orgKnowledge, keyCtx(orgApp.id)],
  ];

  it('memory search for 6212 finds each concealed memory for its reader', async () => {
    for (const [label, m, c] of readers()) {
      const res = await Q.globalSearch(null, { query: '6212', entityTypes: ['memory'], scope: 'global' }, c);
      expect(hasMemoryHit(res.hits, m), label).toBe(true);
    }
  });

  it('node search for probe6212 finds each concealed memory\'s node for its reader', async () => {
    for (const [label, m, c] of readers()) {
      const res = await Q.globalSearch(null, { query: 'probe6212', entityTypes: ['node'], scope: 'global' }, c);
      expect(hasNodeHit(res.hits, m), label).toBe(true);
    }
  });

  // #6480: the controls above must go red when the expected hit is absent even though its URN shows up in another field.
  it('the typed assertions are not satisfied by a URN elsewhere in the hits', () => {
    const other = generateId();
    const decoyNode: Hit[] = [{ entityType: 'node', id: other, memoryId: other, urn: pB.urn, name: pB.urn, description: nodeUrn(pB) }];
    const decoyMemory: Hit[] = [{ entityType: 'memory', id: other, urn: pB.urn, name: pB.urn, description: pB.urn }];
    expect(hasNodeHit(decoyNode, pB)).toBe(false);
    expect(hasMemoryHit(decoyMemory, pB)).toBe(false);
    // and a hit with the right ids but the wrong kind, or another memory's node id, is not a hit either
    expect(hasNodeHit([{ entityType: 'memory', id: probeNodeId.get(pB.id)!, memoryId: pB.id }], pB)).toBe(false);
    expect(hasNodeHit([{ entityType: 'node', id: probeNodeId.get(pA.id)!, memoryId: pB.id }], pB)).toBe(false);
    expect(hasNodeHit([{ entityType: 'node', id: probeNodeId.get(pB.id)!, memoryId: pB.id }], pB)).toBe(true);
    expect(hasMemoryHit([{ entityType: 'memory', id: pB.id }], pB)).toBe(true);
  });
});

describe('#6212 MCP amalit_search, scope global, as the key', () => {
  it('finds the nodes of P-A and P-FREE and none of the concealed', async () => {
    const out = await keyClient(appA.id).callToolText('amalit_search', { query: 'probe6212', entityTypes: ['node'], scope: 'global' });
    for (const m of [pA, pFree]) expect(out).toContain(nodeUrn(m));
    for (const m of [pB, priv, shareB, unrel, orgKnowledge]) expect(out).not.toContain(m.urn);
  });

  it('finds the memories P-A and P-FREE and none of the concealed', async () => {
    const out = await keyClient(appA.id).callToolText('amalit_search', { query: '6212', entityTypes: ['memory'], scope: 'global' });
    for (const m of [pA, pFree]) expect(out).toContain(m.urn);
    for (const m of [pB, priv, shareB, unrel, orgKnowledge]) expect(out).not.toContain(m.urn);
  });

  it.each(['app', undefined] as const)('the concealed four stay hidden under scope %s', async (scope) => {
    const mcp = keyClient(appA.id);
    for (const entityTypes of [['node'], ['memory']]) {
      const out = await mcp.callToolText('amalit_search', { query: entityTypes[0] === 'node' ? 'probe6212' : '6212', entityTypes, ...(scope ? { scope } : {}) });
      for (const m of [pB, priv, shareB, unrel]) expect(out).not.toContain(m.urn);
    }
  });

  it('named reads are unchanged: P-A and P-FREE read, the concealed four do not', async () => {
    const mcp = keyClient(appA.id);
    for (const m of [pA, pFree]) expect(await mcp.callToolText('amalit_get_node', { urn: nodeUrn(m) })).toContain('sentinel6212');
    for (const m of [pB, priv, shareB, unrel]) expect(await mcp.callToolText('amalit_get_node', { urn: nodeUrn(m) })).not.toContain('sentinel6212');
  });
});
