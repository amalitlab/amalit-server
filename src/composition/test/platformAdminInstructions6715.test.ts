/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13, the `system` row of cor:acl:010:01): a platform ADMIN/OWNER, by that role, neither
 * reads nor writes the instructions of any Agent (the nodes of its own system memory), whoever owns the Agent; they can
 * still shut it down. The acceptance of the issue, by number, on both kinds of Agent and on both transports:
 *   Ana owns Agent N with no organization; Acme owns Agent R; Pat is a platform ADMIN acting as themselves, not in Acme.
 * Covered elsewhere and named here so the list is whole: 7 on the person-owned kind and 1's carriers (move, merge,
 * search-replace) in core/mcp/systemMemoryWrite2206.test.ts; 9 in resolvers.chatAppLessManagers4112.test.ts; the approval
 * half of 10 in resolvers.bootPromptApproval2043.test.ts; 12 in resolvers.purgeDeletedAgents5839.test.ts (the purge asks
 * no memory gate); 13 for every caller in accessGateDecisions6153.golden.txt (column eA).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { safeNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds, getAccessibleMemoryIds } from '../../modules/core/mcp/access-control.js';
import { assertLockedMemoryWriteAccess } from '../../modules/core/mcp/edgeWriters.js';
import { requireMemoryWriteAccess, withoutRequestCaches } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { computeEffectiveAccess } from '../../modules/platform/lib/auth/effectiveAccess.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const SECRET = 'SECRET-INSTRUCTION-6715';

type User = { id: string; roles: string[] };
let acme: { id: string };
let ana: User, pat: User, acmeAdmin: User, acmeOwner: User;
let agentN: { id: string; systemMemoryId: string };
let agentR: { id: string; systemMemoryId: string };
let knowledge: { id: string };

const authOf = (user: User, extra: Partial<AuthContext> = {}) =>
  ({ userId: user.id, roles: user.roles, clientId: `user:${user.id}`, ...extra }) as AuthContext;
const ctxOf = (user: User, extra: Partial<Context> = {}) => ({ db, ...authOf(user), ...extra }) as unknown as Context;
const mcp = (auth: AuthContext) => createTestableMcpServer(auth, { sessionId: `pi-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const nodeUrn = async (memoryId: string, loc: string) =>
  safeNodeUrnV2((await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true } })).urn, loc);
const codeOf = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));

const api = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const res = await api.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string; extensions?: { code?: string } }> };
}

async function user(name: string, roles: string[] = ['READER']): Promise<User> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
}

async function instruction(memoryId: string, loc = 'def') {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: 'Instruction', content: SECRET } });
}

const kinds = () => [['N (person-owned)', agentN], ['R (org-owned)', agentR]] as const;

beforeEach(async () => {
  await cleanDb(db);
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${generateId().toLowerCase()}.example` } });
  ana = await user('ana'); pat = await user('pat', ['ADMIN']); acmeAdmin = await user('acme-admin'); acmeOwner = await user('acme-owner');
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: acmeAdmin.id, role: 'ADMIN' },
    { organizationId: acme.id, userId: acmeOwner.id, role: 'OWNER' },
  ] });
  const r = await M.createAgent({}, { orgRef: acme.id, name: 'Agent R' }, ctxOf(acmeAdmin));
  agentR = { id: r.id, systemMemoryId: r.systemMemoryId };
  const n = await M.createAgent({}, { name: 'Agent N' }, ctxOf(ana));
  agentN = { id: n.id, systemMemoryId: n.systemMemoryId };
  knowledge = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'acme-k', urn: `${acme.id.toLowerCase()}:acme-k`, organizationId: acme.id, visibility: 'ORGANIZATION' } });
});

describe('#6715 acceptance 1 and 2: Pat writes neither N\'s nor R\'s instructions, on GraphQL or MCP; nothing is written', () => {
  it('GraphQL createNode, updateNode, deleteNode: refused on both kinds, with and without a selected App', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      for (const ctx of [ctxOf(pat), ctxOf(pat, { appId: generateId() })]) {
        await expect(requireMemoryWriteAccess(ctx, agent.systemMemoryId), kind).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      }
      expect(await codeOf(M.createNode(null, { input: { memoryRef: agent.systemMemoryId, loc: 'pat-made', name: 'Pat', content: 'x' } }, ctxOf(pat))), kind).not.toBe('NO_ERROR');
      expect(await codeOf(M.updateNode(null, { input: { ref: node.id, content: 'overwritten' } }, ctxOf(pat))), kind).not.toBe('NO_ERROR');
      expect(await codeOf(M.deleteNode(null, { ref: node.id }, ctxOf(pat))), kind).not.toBe('NO_ERROR');
      expect(await db.node.count({ where: { memoryId: agent.systemMemoryId, loc: 'pat-made' } }), kind).toBe(0);
      expect(await db.node.findUniqueOrThrow({ where: { id: node.id } }), kind).toMatchObject({ content: SECRET, deletedAt: null });
    }
  });

  it('MCP hadron_create_node, hadron_update_node, hadron_delete_node: refused on both kinds, nothing written or disclosed', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      expect(await canWriteToMemory(db, authOf(pat), agent.systemMemoryId), kind).toBe(false);
      const s = mcp(authOf(pat));
      const urn = await nodeUrn(agent.systemMemoryId, 'def');
      const outs = [
        text(await s.callTool('hadron_create_node', { urn: await nodeUrn(agent.systemMemoryId, 'pat-made'), name: 'Pat', content: 'x' })),
        text(await s.callTool('hadron_update_node', { urn, content: 'overwritten' })),
        text(await s.callTool('hadron_delete_node', { urn })),
      ];
      for (const out of outs) {
        expect(out, kind).not.toContain(SECRET);
        expect(out, kind).not.toMatch(/Node saved|updated:|deleted/i);
      }
      expect(await db.node.count({ where: { memoryId: agent.systemMemoryId, loc: 'pat-made' } }), kind).toBe(0);
      expect(await db.node.findUniqueOrThrow({ where: { id: node.id } }), kind).toMatchObject({ content: SECRET, deletedAt: null });
    }
  });
});

describe('#6715 acceptance 3: Pat reads no node of N\'s or R\'s instructions, answered as an unreadable node', () => {
  it('GraphQL node(ref:), and the MCP point, batch and list gates', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      const res = await gql(ctxOf(pat), 'query($ref: ID!) { node(ref: $ref) { id content } }', { ref: node.id });
      expect(res.data?.node ?? null, kind).toBeNull();
      expect(JSON.stringify(res), kind).not.toContain(SECRET);
      expect(await canReadMemory(db, authOf(pat), agent.systemMemoryId), kind).toBe(false);
      expect((await filterReadableMemoryIds(db, authOf(pat), [agent.systemMemoryId, knowledge.id])).has(agent.systemMemoryId), kind).toBe(false);
      const listed = await getAccessibleMemoryIds(db, authOf(pat));
      expect(listed, kind).not.toContain(agent.systemMemoryId);
      expect(listed, kind).toContain(knowledge.id);
    }
  });

  it('MCP hadron_get_node answers as for a node that is not there; find and list carry no instruction', async () => {
    for (const [kind, agent] of kinds()) {
      await instruction(agent.systemMemoryId);
      const s = mcp(authOf(pat));
      const got = text(await s.callTool('hadron_get_node', { urn: await nodeUrn(agent.systemMemoryId, 'def') }));
      const missing = text(await s.callTool('hadron_get_node', { urn: await nodeUrn(agent.systemMemoryId, 'no-such-loc') }));
      expect(got, kind).not.toContain(SECRET);
      expect(got.replace(/def/g, 'X'), kind).toBe(missing.replace(/no-such-loc/g, 'X'));
      expect(text(await s.callTool('hadron_find_nodes', { query: SECRET })), kind).not.toContain(SECRET);
      expect(text(await s.callTool('hadron_list_nodes', { parentRel: 'def' })), kind).not.toContain(SECRET);
    }
  });
});

describe('#6715 acceptance 4: Pat still shuts each Agent down', () => {
  it('clears the AI key of N and of R, and deletes each', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    for (const [kind, agent] of kinds()) {
      expect(await codeOf(M.clearAgentAIConfig(null, { agentRef: agent.id }, ctxOf(pat))), kind).toBe('NO_ERROR');
      expect(await codeOf(M.deleteAgent(null, { ref: agent.id }, ctxOf(pat))), kind).toBe('NO_ERROR');
      expect(await db.agent.findFirst({ where: { id: agent.id, deletedAt: null } }), kind).toBeNull();
    }
  });
});

describe('#6715 acceptance 5, 6 and 8: the managers keep their access; Pat gains it only through a membership', () => {
  it('5: Ana writes N; a live ADMIN and a live OWNER of Acme write R', async () => {
    await expect(requireMemoryWriteAccess(ctxOf(ana), agentN.systemMemoryId)).resolves.toBeUndefined();
    expect(await canWriteToMemory(db, authOf(ana), agentN.systemMemoryId)).toBe(true);
    for (const who of [acmeAdmin, acmeOwner]) {
      await expect(requireMemoryWriteAccess(ctxOf(who), agentR.systemMemoryId)).resolves.toBeUndefined();
      expect(await canWriteToMemory(db, authOf(who), agentR.systemMemoryId)).toBe(true);
      expect(await canReadMemory(db, authOf(who), agentR.systemMemoryId)).toBe(true);
    }
  });

  it('6: Pat made a live ADMIN of Acme reads and writes R; revoked, both are refused again', async () => {
    await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'ADMIN' } });
    expect(await canReadMemory(db, authOf(pat), agentR.systemMemoryId)).toBe(true);
    expect(await canWriteToMemory(db, authOf(pat), agentR.systemMemoryId)).toBe(true);
    await expect(requireMemoryWriteAccess(ctxOf(pat), agentR.systemMemoryId)).resolves.toBeUndefined();
    await db.orgMember.updateMany({ where: { organizationId: acme.id, userId: pat.id }, data: { deletedAt: new Date() } });
    expect(await canReadMemory(db, authOf(pat), agentR.systemMemoryId)).toBe(false);
    expect(await canWriteToMemory(db, authOf(pat), agentR.systemMemoryId)).toBe(false);
    await expect(requireMemoryWriteAccess(ctxOf(pat), agentR.systemMemoryId)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  it('8: Pat\'s write to an organization\'s knowledge memory is unchanged', async () => {
    await expect(requireMemoryWriteAccess(ctxOf(pat), knowledge.id)).resolves.toBeUndefined();
    expect(await canWriteToMemory(db, authOf(pat), knowledge.id)).toBe(true);
    expect(await canReadMemory(db, authOf(pat), knowledge.id)).toBe(true);
  });
});

describe('#6715 acceptance 7: the recheck inside the write transaction refuses Pat on both kinds', () => {
  it('GraphQL (requireMemoryWriteAccess on the transaction client) and MCP (assertLockedMemoryWriteAccess)', async () => {
    for (const [kind, agent] of kinds()) {
      await db.$transaction(async (tx) => {
        await expect(requireMemoryWriteAccess(withoutRequestCaches(ctxOf(pat), tx), agent.systemMemoryId), kind)
          .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
        await expect(assertLockedMemoryWriteAccess(tx, authOf(pat), agent.systemMemoryId), kind).rejects.toThrow(/node_write_conflict/);
      });
    }
  });
});

describe('#6715 acceptance 10: Pat neither sets nor clears the boot prompt of N or R', () => {
  it('setAgentBootPrompt, set and clear: refused for Pat, the pointer unchanged; the owner and Acme\'s ADMIN clear it', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId, 'pat-boot-6715');
      expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: node.id }, ctxOf(pat))), kind).toBe('FORBIDDEN');
      expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: null }, ctxOf(pat))), kind).toBe('FORBIDDEN');
      const manager = agent === agentN ? ana : acmeAdmin;
      expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: null }, ctxOf(manager))), kind).toBe('NO_ERROR');
    }
  });
});

describe('#6715 acceptance 13: effectiveAccess agrees with the gates', () => {
  it('Pat: neither read nor write on N\'s or R\'s system memory; Ana on N and Acme\'s ADMIN and OWNER on R: read and write', async () => {
    const caps = async (who: User, memoryId: string) => {
      const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
      const out = await computeEffectiveAccess(db, { id: who.id, roles: who.roles } as never, { kind: 'memory', memory } as never);
      return { read: out.canRead, write: out.canWrite };
    };
    for (const [kind, agent] of kinds()) expect(await caps(pat, agent.systemMemoryId), kind).toEqual({ read: false, write: false });
    expect(await caps(ana, agentN.systemMemoryId)).toEqual({ read: true, write: true });
    for (const who of [acmeAdmin, acmeOwner]) expect(await caps(who, agentR.systemMemoryId)).toEqual({ read: true, write: true });
  });
});

describe('#6715 limit: a `system` row no live Agent points at is nobody\'s instructions; the platform role keeps it', () => {
  // The rulings (QMT A, QMX A) are about an Agent's instructions. A system row that was never attached, or whose Agent
  // was deleted, is outside them, and the platform role keeps the read and write it had (the issue's "Settled" 5 asks only
  // that its purge still works). Each gate answers it apart from the Agent rows beside it in the same batch.
  it('never attached, and left behind by a deleted Agent: Pat reads and writes it, on GraphQL and MCP', async () => {
    const orphan = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'orphan', urn: `${acme.id.toLowerCase()}:orphan-6715`, organizationId: acme.id } });
    // An Agent row gone while its system memory stays live (the golden world's `sys:agentDel`; `deleteAgent` itself also
    // removes the memory, which then lists nowhere).
    await db.agent.update({ where: { id: agentR.id }, data: { deletedAt: new Date() } });
    for (const memoryId of [orphan.id, agentR.systemMemoryId]) {
      for (const ctx of [ctxOf(pat), ctxOf(pat, { appId: generateId() })]) await expect(requireMemoryWriteAccess(ctx, memoryId)).resolves.toBeUndefined();
      expect(await canWriteToMemory(db, authOf(pat), memoryId)).toBe(true);
      expect(await canReadMemory(db, authOf(pat), memoryId)).toBe(true);
    }
    const batch = await filterReadableMemoryIds(db, authOf(pat), [orphan.id, agentR.systemMemoryId, agentN.systemMemoryId, knowledge.id]);
    expect([...batch].sort()).toEqual([orphan.id, agentR.systemMemoryId, knowledge.id].sort());
    const listed = await getAccessibleMemoryIds(db, authOf(pat));
    expect(listed).toEqual(expect.arrayContaining([orphan.id, agentR.systemMemoryId]));
    expect(listed).not.toContain(agentN.systemMemoryId);
  });
});
