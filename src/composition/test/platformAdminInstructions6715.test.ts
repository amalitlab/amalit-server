/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13, the `system` row of cor:acl:010:01): a platform ADMIN/OWNER, by that role, neither
 * reads nor writes the instructions of any Agent (the nodes of its own system memory), whoever owns the Agent; they can
 * still shut it down. The acceptance of the issue, by number, on both kinds of Agent and on both transports:
 *   Ana owns Agent N with no organization; Acme owns Agent R; Pat is a platform ADMIN and Olga a platform OWNER, each acting
 *   as themselves and not in Acme (the "platform callers").
 * Fix cycle 1 (#6826 seats at b1f41e44): the served boot prompt through an App (Jimmy F1), the memory manage gate and its
 * Git-mirror doors (Jimmy F2) on both kinds and amalit_sync_graph, the tester judge on live roles (Jamir part 2 P2), exact
 * refusals (Jamir part 1 P2s), the amalit_list_memories access label (Andi LOCAL P2), the revision surface (Riana P3) and
 * the grant-memory signer (Rodolfo P3; the batch-grant signer is pinned in compileBootPromptBatch3823.test.ts).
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
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds, filterWritableMemoryIds, getAccessibleMemoryIds } from '../../modules/core/mcp/access-control.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { assertLockedMemoryWriteAccess } from '../../modules/core/mcp/edgeWriters.js';
import { requireMemoryWriteAccess, withoutRequestCaches } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { computeEffectiveAccess } from '../../modules/platform/lib/auth/effectiveAccess.js';
import { canJudgeAgentChat } from '../../modules/platform/lib/auth/managedSystemMemory.js';
import { readAgentServedBootPrompt } from '../../modules/platform/api/graphql/schema/resolvers.bootPromptPointer.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { managesGrantMemory, MANAGED_MEMORY_SELECT } from '../../modules/platform/lib/grants/memoryManager.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const SECRET = 'SECRET-INSTRUCTION-6715';

type User = { id: string; roles: string[] };
let acme: { id: string };
let ana: User, pat: User, olga: User, acmeAdmin: User, acmeOwner: User;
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
const codeOf = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: { code?: string; extensions?: { code?: string } }) => e.extensions?.code ?? e.code ?? String(e));

// The server's own error formatter, so a wire code here is the code a client gets (Charles, #186372).
const api = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
async function gql(ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const res = await api.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string; extensions?: { code?: string } }> };
}

/** A mutation over the executor: NO_ERROR, or the first error's wire code (a missing code fails the comparison). */
async function wire(ctx: Context, query: string, variables: Record<string, unknown>): Promise<string> {
  const res = await gql(ctx, query, variables);
  return res.errors?.length ? String(res.errors[0].extensions?.code ?? `UNCODED: ${res.errors[0].message}`) : 'NO_ERROR';
}
const CREATE = 'mutation($m: String!, $loc: String!) { createNode(input: { memoryRef: $m, loc: $loc, name: "N", content: "x" }) { id } }';
const UPDATE = 'mutation($ref: String!, $c: String!) { updateNode(input: { ref: $ref, content: $c }) { id } }';
const DELETE = 'mutation($ref: ID!) { deleteNode(nodeRef: $ref) }';

async function user(name: string, roles: string[] = ['READER']): Promise<User> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
}

async function instruction(memoryId: string, loc = 'def') {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: 'Instruction', content: SECRET } });
}

const kinds = () => [['N (person-owned)', agentN], ['R (org-owned)', agentR]] as const;
/** Both platform roles the rulings name: ADMIN and OWNER (Jamir part 1 P3-8). */
const platformCallers = () => [['Pat (platform ADMIN)', pat], ['Olga (platform OWNER)', olga]] as const;
/** The MCP answers for a memory, and for a node, the caller may not see: as for one that does not exist. */
const MEMORY_HIDDEN = 'Memory not found.';
const NODE_HIDDEN = 'Node not found.';
/** The served boot prompt's answer for an Agent the caller may not see, as for an unknown ref (MCP text, GraphQL message). */
const AGENT_HIDDEN = 'AGENT_NOT_FOUND: nothing found for the given ref.';
/** amalit_find_nodes with no scope, for a caller in no organization: the default scope lists no memory (#7039 BLIND P2-7). */
const DEFAULT_SCOPE_EMPTY = 'scope: your user-owned memories (no organization) (via active-org). Pass scope: "global" for your whole organization, or a scope id / name.\n\nFound 0 node(s) — this scope lists no memory you can read.';

beforeEach(async () => {
  await cleanDb(db);
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${generateId().toLowerCase()}.example` } });
  ana = await user('ana'); pat = await user('pat', ['ADMIN']); olga = await user('olga', ['OWNER']); acmeAdmin = await user('acme-admin'); acmeOwner = await user('acme-owner');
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
  it('GraphQL createNode, updateNode, deleteNode: refused on both kinds with the documented code, with and without a selected App; the manager\'s same calls succeed', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        for (const ctx of [ctxOf(caller), ctxOf(caller, { appId: generateId() })]) {
          await expect(requireMemoryWriteAccess(ctx, agent.systemMemoryId), at).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
        }
        // The memory's record stays readable (Peter's ruling B), so a create is refused as a write; the node itself is
        // unreadable, so update and delete answer as for a node that is not there.
        expect(await wire(ctxOf(caller), CREATE, { m: agent.systemMemoryId, loc: 'pat-made' }), at).toBe('FORBIDDEN');
        expect(await wire(ctxOf(caller), UPDATE, { ref: node.id, c: 'overwritten' }), at).toBe('NODE_NOT_FOUND');
        expect(await wire(ctxOf(caller), DELETE, { ref: node.id }), at).toBe('NODE_NOT_FOUND');
        expect(await db.node.count({ where: { memoryId: agent.systemMemoryId, loc: 'pat-made' } }), at).toBe(0);
        expect(await db.node.findUniqueOrThrow({ where: { id: node.id } }), at).toMatchObject({ content: SECRET, deletedAt: null });
      }
      // Control: the same three calls by the Agent's manager succeed, so the inputs are valid.
      const manager = ctxOf(agent === agentN ? ana : acmeAdmin);
      expect(await wire(manager, CREATE, { m: agent.systemMemoryId, loc: 'mgr-made' }), kind).toBe('NO_ERROR');
      expect(await wire(manager, UPDATE, { ref: node.id, c: 'by manager' }), kind).toBe('NO_ERROR');
      expect(await wire(manager, DELETE, { ref: node.id }), kind).toBe('NO_ERROR');
    }
  });

  it('MCP amalit_create_node, amalit_update_node, amalit_delete_node: refused on both kinds with the exact text, nothing written or disclosed; the manager\'s same calls succeed', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      const urn = await nodeUrn(agent.systemMemoryId, 'def');
      const made = await nodeUrn(agent.systemMemoryId, 'made-6715');
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        expect(await canWriteToMemory(db, authOf(caller), agent.systemMemoryId), at).toBe(false);
        const s = mcp(authOf(caller));
        // Exact texts (Jamir BLIND delta P2-A): the memory is hidden for a create and an update, the node for a delete,
        // as for ones that do not exist; a mistyped URN or a broken fixture answers otherwise.
        expect(text(await s.callTool('amalit_create_node', { urn: made, name: 'Pat', content: 'x' })), at).toBe(MEMORY_HIDDEN);
        expect(text(await s.callTool('amalit_update_node', { urn, content: 'overwritten' })), at).toBe(MEMORY_HIDDEN);
        expect(text(await s.callTool('amalit_delete_node', { urn })), at).toBe(NODE_HIDDEN);
        expect(await db.node.count({ where: { memoryId: agent.systemMemoryId, loc: 'made-6715' } }), at).toBe(0);
        expect(await db.node.findUniqueOrThrow({ where: { id: node.id } }), at).toMatchObject({ content: SECRET, deletedAt: null });
      }
      // Control: the manager's same three MCP calls, with the same inputs, succeed.
      const s = mcp(authOf(agent === agentN ? ana : acmeAdmin));
      expect(text(await s.callTool('amalit_create_node', { urn: made, name: 'Manager', content: 'x' })), kind).toMatch(/^Node saved: /);
      expect(text(await s.callTool('amalit_update_node', { urn, content: 'by manager' })), kind).toMatch(/^Node updated: /);
      expect(await db.node.count({ where: { memoryId: agent.systemMemoryId, loc: 'made-6715', deletedAt: null } }), kind).toBe(1);
      expect(text(await s.callTool('amalit_delete_node', { urn })), kind).not.toBe(NODE_HIDDEN);
      expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).deletedAt, kind).not.toBeNull();
    }
  });
});

describe('#6715 acceptance 3: Pat reads no node of N\'s or R\'s instructions, answered as an unreadable node', () => {
  it('GraphQL node(ref:), and the MCP point, batch and list gates', async () => {
    for (const [kind, agent] of kinds()) {
      const node = await instruction(agent.systemMemoryId);
      const manager = ctxOf(agent === agentN ? ana : acmeAdmin);
      const read = (ctx: Context) => gql(ctx, 'query($ref: ID!) { node(ref: $ref) { id content } }', { ref: node.id });
      const control = await read(manager);
      expect(control.errors, kind).toBeUndefined();
      expect(control.data?.node?.content, kind).toBe(SECRET);
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        const res = await read(ctxOf(caller));
        // Answered as an unreadable node: no error, no node (data present, so a broken query cannot pass as a refusal).
        expect(res.errors, at).toBeUndefined();
        expect(res.data, at).toEqual({ node: null });
        expect(await canReadMemory(db, authOf(caller), agent.systemMemoryId), at).toBe(false);
        expect((await filterReadableMemoryIds(db, authOf(caller), [agent.systemMemoryId, knowledge.id])).has(agent.systemMemoryId), at).toBe(false);
        const listed = await getAccessibleMemoryIds(db, authOf(caller));
        expect(listed, at).not.toContain(agent.systemMemoryId);
        expect(listed, at).toContain(knowledge.id);
      }
    }
  });

  it('MCP amalit_get_node answers as for a node that is not there; find and list carry no instruction', async () => {
    for (const [kind, agent] of kinds()) {
      await instruction(agent.systemMemoryId);
      // A child under `def`, so the list below has something to list (Jamir part 1 P2-1).
      await db.node.create({ data: { id: generateId(), memoryId: agent.systemMemoryId, loc: 'def:child-6715', name: 'CHILD-NAME-6715', content: SECRET } });
      const listChildren = async (auth: AuthContext) =>
        text(await mcp(auth).callTool('amalit_list_nodes', { parentRel: 'def', memoryUrn: (await db.memory.findUniqueOrThrow({ where: { id: agent.systemMemoryId }, select: { urn: true } })).urn }));
      // By name and by loc (Jamir BLIND delta P2-B).
      const managerList = await listChildren(authOf(agent === agentN ? ana : acmeAdmin));
      expect(managerList, kind).toContain('CHILD-NAME-6715');
      expect(managerList, kind).toContain(':def:child-6715');
      // The control for the allMemories pin below: the manager's own search finds the instruction.
      expect(text(await mcp(authOf(agent === agentN ? ana : acmeAdmin)).callTool('amalit_find_nodes', { query: SECRET, allMemories: true })), kind).toContain(':def');
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        const s = mcp(authOf(caller));
        const got = text(await s.callTool('amalit_get_node', { urn: await nodeUrn(agent.systemMemoryId, 'def') }));
        const missing = text(await s.callTool('amalit_get_node', { urn: await nodeUrn(agent.systemMemoryId, 'no-such-loc') }));
        expect(got, at).not.toContain(SECRET);
        expect(got.replace(/def/g, 'X'), at).toBe(missing.replace(/no-such-loc/g, 'X'));
        // #7039 BLIND P2-7 (Jamir): the exact default-scope answer. It lists no memory for a caller in no organization; the
        // manager's control below shows the default scope reaches no Agent's instructions for anyone, so the gate is
        // proven by the allMemories call and its manager control, not by this one.
        expect(text(await s.callTool('amalit_find_nodes', { query: SECRET })), at).toBe(DEFAULT_SCOPE_EMPTY);
        // allMemories materialises the caller's list (#470's filter wraps it, main 8726e832): the instruction stays out. Its
        // unrelated-PUBLIC half for an admin is resolvers.searchLeavesOutUnrelatedPublic470.test.ts.
        expect(text(await s.callTool('amalit_find_nodes', { query: SECRET, allMemories: true })), at).toBe(`No nodes found matching "${SECRET}".`);
      }
      // The manager's default-scope call: the same scope rule, and it finds nothing either (see above).
      const mgr = text(await mcp(authOf(agent === agentN ? ana : acmeAdmin)).callTool('amalit_find_nodes', { query: SECRET }));
      expect(mgr, kind).toBe(agent === agentN ? DEFAULT_SCOPE_EMPTY
        : `scope: global — organization ama:org:${(await db.organization.findUniqueOrThrow({ where: { id: acme.id }, select: { urn: true } })).urn} (via active-org). Pass scope: "global" for your whole organization, or a scope id / name.\n\nNo nodes found matching "${SECRET}".`);
      for (const [who, caller] of platformCallers()) {
        // The exact refusal, as for a parent that is not there: it names neither the child's loc nor its name.
        expect(await listChildren(authOf(caller)), `${kind}, ${who}`).toBe(NODE_HIDDEN);
      }
    }
  });
});

describe('#6715 acceptance 4: Pat still shuts each Agent down', () => {
  it('clears the AI key of N and of R, and deletes each', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    for (const [kind, agent] of kinds()) {
      // A default configuration to clear (Jamir part 1 P3-7): clearing removes it.
      await db.aiServiceConfig.create({ data: { id: generateId(), name: 'default', provider: 'anthropic', model: 'm', agentId: agent.id } });
      expect(await codeOf(M.clearAgentAIConfig(null, { agentRef: agent.id }, ctxOf(pat))), kind).toBe('NO_ERROR');
      expect(await db.aiServiceConfig.count({ where: { agentId: agent.id, name: 'default' } }), kind).toBe(0);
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
    const pointer = (id: string) => db.agent.findUniqueOrThrow({ where: { id }, select: { bootPromptNodeId: true } }).then((a) => a.bootPromptNodeId);
    for (const [kind, agent] of kinds()) {
      // A served pointer to start from (Jamir part 1 P3-6), and another node Pat tries to point at.
      const served = await serveAgentBootPrompt(db, agent.id, 'Served 6715 prompt');
      expect(await pointer(agent.id), kind).toBe(served);
      const node = await instruction(agent.systemMemoryId, 'pat-boot-6715');
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: node.id }, ctxOf(caller))), at).toBe('FORBIDDEN');
        expect(await pointer(agent.id), at).toBe(served);
        expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: null }, ctxOf(caller))), at).toBe('FORBIDDEN');
        expect(await pointer(agent.id), at).toBe(served);
      }
      const manager = agent === agentN ? ana : acmeAdmin;
      expect(await codeOf(M.setAgentBootPrompt(null, { agentRef: agent.id, nodeRef: null }, ctxOf(manager))), kind).toBe('NO_ERROR');
      expect(await pointer(agent.id), kind).toBeNull();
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

describe('#6715 limit: a `system` row no live Agent points at is nobody\'s instructions; the platform role keeps the write, not the read', () => {
  // The rulings (QMT A, QMX A) are about an Agent's instructions. A system row that was never attached, or whose Agent
  // was deleted, is outside them, and the platform role keeps the write it had (the issue's "Settled" 5 asks only that its
  // purge still works). hadron-internal#32 (cor:acl:120:01): the read follows the record gate, which opens a system row
  // through a live Agent only, so the role no longer reads or lists such a row. Each gate answers it apart from the Agent
  // rows beside it in the same batch.
  it('never attached, and left behind by a deleted Agent: Pat writes it but does not read or list it, on GraphQL and MCP', async () => {
    const orphan = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'orphan', urn: `${acme.id.toLowerCase()}:orphan-6715`, organizationId: acme.id } });
    // An Agent row gone while its system memory stays live (the golden world's `sys:agentDel`; `deleteAgent` itself also
    // removes the memory, which then lists nowhere).
    await db.agent.update({ where: { id: agentR.id }, data: { deletedAt: new Date() } });
    for (const memoryId of [orphan.id, agentR.systemMemoryId]) {
      for (const ctx of [ctxOf(pat), ctxOf(pat, { appId: generateId() })]) await expect(requireMemoryWriteAccess(ctx, memoryId)).resolves.toBeUndefined();
      expect(await canWriteToMemory(db, authOf(pat), memoryId)).toBe(true);
      expect(await canReadMemory(db, authOf(pat), memoryId)).toBe(false);
    }
    const batch = await filterReadableMemoryIds(db, authOf(pat), [orphan.id, agentR.systemMemoryId, agentN.systemMemoryId, knowledge.id]);
    expect([...batch]).toEqual([knowledge.id]);
    const listed = await getAccessibleMemoryIds(db, authOf(pat));
    expect(listed).toContain(knowledge.id);
    for (const id of [orphan.id, agentR.systemMemoryId, agentN.systemMemoryId]) expect(listed).not.toContain(id);
  });
});

describe('#6715 fix cycle 1, Jimmy F1: the served boot prompt through an App is no door for the platform role', () => {
  it('agentServedBootPrompt with appRef: masked as an unknown Agent for Pat and Olga on R installed in an Acme App; served to Acme\'s ADMIN and to an App member', async () => {
    await serveAgentBootPrompt(db, agentR.id, `Prompt ${SECRET}`);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme team', urn: `${acme.id.toLowerCase()}:team-6715` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    const read = (ctx: Context, appRef: string | null) =>
      readAgentServedBootPrompt(ctx, { agentRef: agentR.id, appRef }).then((r) => r.text, (e: { code?: string }) => e.code ?? String(e));
    for (const [who, caller] of platformCallers()) {
      expect(await read(ctxOf(caller), app.id), who).toBe('AGENT_NOT_FOUND');
      expect(await read(ctxOf(caller), null), who).toBe('AGENT_NOT_FOUND');
    }
    expect(await read(ctxOf(acmeAdmin), app.id)).toContain(SECRET);
    // Riana SECURITY delta P3: a PUBLIC Agent passes the chat reach, so the App participation check alone refuses Pat
    // and Olga here; removing it turns this red.
    const { visibility } = await db.agent.findUniqueOrThrow({ where: { id: agentR.id }, select: { visibility: true } });
    await db.agent.update({ where: { id: agentR.id }, data: { visibility: 'PUBLIC' } });
    for (const [who, caller] of platformCallers()) expect(await read(ctxOf(caller), app.id), `${who}, PUBLIC`).toBe('AGENT_NOT_FOUND');
    await db.agent.update({ where: { id: agentR.id }, data: { visibility } });
    // An App member who is in no org keeps the App's answer, and so does Pat once made one: the cut is the role, not Pat.
    const member = await user('app-member');
    await db.appMember.createMany({ data: [{ appId: app.id, userId: member.id, role: 'member' }, { appId: app.id, userId: pat.id, role: 'member' }] });
    await db.agent.update({ where: { id: agentR.id }, data: { visibility: 'PUBLIC' } });
    expect(await read(ctxOf(member), app.id)).toContain(SECRET);
    expect(await read(ctxOf(pat), app.id)).toContain(SECRET);
  });

  it('agentServedBootPrompt over the executor (Jamir BLIND delta P3-1): Pat and Olga get the unknown-Agent answer and no data; Acme\'s ADMIN is served', async () => {
    await serveAgentBootPrompt(db, agentR.id, `Prompt ${SECRET}`);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme team', urn: `${acme.id.toLowerCase()}:team3-6715` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    const Q = 'query($a: String!, $p: String) { agentServedBootPrompt(agentRef: $a, appRef: $p) { text } }';
    const unknown = await gql(ctxOf(acmeAdmin), Q, { a: generateId(), p: app.id });
    for (const [who, caller] of platformCallers()) {
      const res = await gql(ctxOf(caller), Q, { a: agentR.id, p: app.id });
      expect(res.data, who).toBeNull();
      expect(res.errors?.map((e) => [e.message, e.extensions?.code]), who).toEqual(unknown.errors?.map((e) => [e.message, e.extensions?.code]));
      expect(res.errors?.[0]?.message, who).toBe(AGENT_HIDDEN);
      expect(res.errors?.[0]?.extensions?.code, who).toBe('AGENT_NOT_FOUND');
    }
    const served = await gql(ctxOf(acmeAdmin), Q, { a: agentR.id, p: app.id });
    expect(served.errors).toBeUndefined();
    expect(served.data?.agentServedBootPrompt?.text).toContain(SECRET);
  });
});

/**
 * Control for the Git-mirror doors (Jamir BLIND delta P3-2): the manager's same calls get past the gate, so a door that
 * refused everyone would fail here. The source and the token are set and the sync and push then stop on the missing
 * repository, never on FORBIDDEN.
 */
async function expectManagerPassesMirrorDoors(manager: User, memoryId: string) {
  const MQ = (name: string) => M[name] as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
  expect(await codeOf(MQ('syncMemory')(null, { ref: memoryId }, ctxOf(manager)))).toBe('SYNC_NOT_ATTEMPTED');
  expect(await codeOf(MQ('pushMemoryToGit')(null, { ref: memoryId }, ctxOf(manager)))).toBe('Error: Memory has no git source configured');
  expect(await codeOf(MQ('setMemorySourceToken')(null, { ref: memoryId, token: 'ghp_mgr6715' }, ctxOf(manager)))).toBe('NO_ERROR');
  expect(await codeOf(MQ('updateMemory')(null, { ref: memoryId, source: 'https://github.com/acme/instructions', readBranch: 'main' }, ctxOf(manager)))).toBe('NO_ERROR');
  expect(await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { source: true } })).toEqual({ source: 'https://github.com/acme/instructions' });
}

describe('#6715 fix cycle 1, Jimmy F2: managing the memory that holds R\'s instructions is no door for the platform role', () => {
  const MQ = (name: string) => M[name] as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
  it('the manage gate, updateMemory (source, visibility), setMemorySourceToken, syncMemory, pushMemoryToGit: FORBIDDEN for Pat and Olga on R, nothing changed; Acme\'s ADMIN passes the gate', async () => {
    const row = await db.memory.findUniqueOrThrow({ where: { id: agentR.systemMemoryId } });
    const before = await db.memory.findUniqueOrThrow({ where: { id: row.id }, select: { source: true, readBranch: true, visibility: true, sourceTokenEncrypted: true } });
    for (const [who, caller] of platformCallers()) {
      await expect(requireMemoryManageAccess(ctxOf(caller), row), who).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(await codeOf(MQ('updateMemory')(null, { ref: row.id, source: 'https://github.com/pat/exfil', readBranch: 'main' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('updateMemory')(null, { ref: row.id, visibility: 'PUBLIC' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('setMemorySourceToken')(null, { ref: row.id, token: 'ghp_pat6715' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('syncMemory')(null, { ref: row.id }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('pushMemoryToGit')(null, { ref: row.id }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await db.memory.findUniqueOrThrow({ where: { id: row.id }, select: { source: true, readBranch: true, visibility: true, sourceTokenEncrypted: true } }), who).toEqual(before);
    }
    await expect(requireMemoryManageAccess(ctxOf(acmeAdmin), row)).resolves.toBeUndefined();
    await expect(requireMemoryManageAccess(ctxOf(acmeOwner), row)).resolves.toBeUndefined();
    await expectManagerPassesMirrorDoors(acmeAdmin, row.id);
  });

  it('limits: Pat keeps managing Acme\'s knowledge memory and a system row no live Agent points at; made Acme\'s ADMIN, manages R', async () => {
    const orphan = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'orphan', urn: `${acme.id.toLowerCase()}:orphan-m-6715`, organizationId: acme.id } });
    for (const id of [knowledge.id, orphan.id]) {
      const row = await db.memory.findUniqueOrThrow({ where: { id } });
      await expect(requireMemoryManageAccess(ctxOf(pat), row)).resolves.toBeUndefined();
    }
    await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'ADMIN' } });
    await expect(requireMemoryManageAccess(ctxOf(pat), await db.memory.findUniqueOrThrow({ where: { id: agentR.systemMemoryId } }))).resolves.toBeUndefined();
  });
});

describe('#6715 fix cycle 1, Jamir part 2 P2: the tester judge decides the platform arm on live roles', () => {
  it('canJudgeAgentChat: Pat with a live ADMIN role on R and N; refused once demoted, once deleted, under impersonation, and on a mismatched pointer', async () => {
    for (const [kind, agent] of kinds()) {
      for (const [who, caller] of platformCallers()) expect(await canJudgeAgentChat(db, authOf(caller), agent.systemMemoryId), `${kind}, ${who}`).toBe(true);
      // A run carries its on-behalf-of user's id and the claim of a role: no arm admits it (Jamir BLIND delta P3-3).
      expect(await canJudgeAgentChat(db, authOf(pat, { clientId: 'run:6715' }), agent.systemMemoryId), kind).toBe(false);
      expect(await canJudgeAgentChat(db, authOf(agent === agentN ? ana : acmeAdmin, { clientId: 'run:6715' }), agent.systemMemoryId), kind).toBe(false);
    }
    expect(await canJudgeAgentChat(db, authOf(ana), agentN.systemMemoryId)).toBe(true);
    expect(await canJudgeAgentChat(db, authOf(acmeAdmin), agentR.systemMemoryId)).toBe(true);
    expect(await canJudgeAgentChat(db, authOf(ana), agentR.systemMemoryId)).toBe(false);
    expect(await canJudgeAgentChat(db, authOf(pat, { impersonation: { orgId: acme.id } } as never), agentR.systemMemoryId)).toBe(false);
    // #6931 item 8 (cor:dmo:050:13): a manager's identity under impersonation carries no standing here either; the same
    // managers judge without it (above).
    expect(await canJudgeAgentChat(db, authOf(acmeAdmin, { impersonation: { orgId: acme.id } } as never), agentR.systemMemoryId)).toBe(false);
    expect(await canJudgeAgentChat(db, authOf(ana, { impersonation: { orgId: acme.id } } as never), agentN.systemMemoryId)).toBe(false);
    // The request still claims ADMIN; the live row says otherwise.
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] } });
    expect(await canJudgeAgentChat(db, authOf(pat), agentR.systemMemoryId)).toBe(false);
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'], deletedAt: new Date() } });
    expect(await canJudgeAgentChat(db, authOf(pat), agentR.systemMemoryId)).toBe(false);
    await db.user.update({ where: { id: pat.id }, data: { deletedAt: null } });
    // R's pointer moved onto a memory of another tenant: no platform arm there.
    const other = await db.organization.create({ data: { id: generateId(), name: 'Other', urn: `other-${generateId().toLowerCase()}.example` } });
    await db.memory.update({ where: { id: agentR.systemMemoryId }, data: { organizationId: other.id } });
    expect(await canJudgeAgentChat(db, authOf(pat), agentR.systemMemoryId)).toBe(false);
  });
});

describe('#6715 fix cycle 1: the remaining doors on both transports and both kinds', () => {
  const memUrnOf = async (memoryId: string) => `ama:mem:${(await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true } })).urn}`;
  const installInAcmeApp = async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme team', urn: `${acme.id.toLowerCase()}:team2-6715` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    return app;
  };

  it('Jimmy F1 on MCP: amalit_agent_boot_prompt with appRef refuses Pat and Olga on R; Acme\'s ADMIN, and Pat once an App member, are served', async () => {
    await serveAgentBootPrompt(db, agentR.id, `Prompt ${SECRET}`);
    const app = await installInAcmeApp();
    const read = async (caller: User) => text(await mcp(authOf(caller)).callTool('amalit_agent_boot_prompt', { agentRef: agentR.id, appRef: app.id }));
    // The exact answer for an unknown Agent (Jamir BLIND delta P2-A), and the same answer for a ref that is not there.
    for (const [who, caller] of platformCallers()) expect(await read(caller), who).toBe(`[AGENT_NOT_FOUND] ${AGENT_HIDDEN}`);
    expect(text(await mcp(authOf(acmeAdmin)).callTool('amalit_agent_boot_prompt', { agentRef: generateId(), appRef: app.id }))).toBe(`[AGENT_NOT_FOUND] ${AGENT_HIDDEN}`);
    expect(await read(acmeAdmin)).toContain(SECRET);
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    await db.agent.update({ where: { id: agentR.id }, data: { visibility: 'PUBLIC' } });
    expect(await read(pat)).toContain(SECRET);
  });

  it('Jimmy F2 on N: the manage gate and the Git-mirror doors refuse Pat and Olga on the person-owned kind too; Ana passes the gate', async () => {
    const MQ = (name: string) => M[name] as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
    const row = await db.memory.findUniqueOrThrow({ where: { id: agentN.systemMemoryId } });
    const select = { source: true, readBranch: true, visibility: true, sourceTokenEncrypted: true } as const;
    const before = await db.memory.findUniqueOrThrow({ where: { id: row.id }, select });
    for (const [who, caller] of platformCallers()) {
      await expect(requireMemoryManageAccess(ctxOf(caller), row), who).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(await codeOf(MQ('updateMemory')(null, { ref: row.id, source: 'https://github.com/pat/exfil', readBranch: 'main' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('setMemorySourceToken')(null, { ref: row.id, token: 'ghp_pat6715' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('syncMemory')(null, { ref: row.id }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(MQ('pushMemoryToGit')(null, { ref: row.id }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await db.memory.findUniqueOrThrow({ where: { id: row.id }, select }), who).toEqual(before);
    }
    await expect(requireMemoryManageAccess(ctxOf(ana), row)).resolves.toBeUndefined();
    await expectManagerPassesMirrorDoors(ana, row.id);
  });

  it('MCP amalit_sync_graph: refused for Pat and Olga on N and R; the managers pass the gate (no source, so nothing is attempted)', async () => {
    const sync = async (caller: User, memoryId: string) => text(await mcp(authOf(caller)).callTool('amalit_sync_graph', { memoryUrn: await memUrnOf(memoryId) }));
    for (const [kind, agent] of kinds()) {
      for (const [who, caller] of platformCallers()) expect(await sync(caller, agent.systemMemoryId), `${who} on ${kind}`).toBe(MEMORY_HIDDEN);
    }
    // The managers stop on the missing source, not on the gate (Jamir BLIND delta P3-2).
    const NO_SOURCE = '[SYNC_NOT_ATTEMPTED] Sync was not attempted: NO_SOURCE. Configure a source repository before syncing.';
    expect(await sync(ana, agentN.systemMemoryId)).toBe(NO_SOURCE);
    expect(await sync(acmeAdmin, agentR.systemMemoryId)).toBe(NO_SOURCE);
  });

  it('Andi LOCAL P2: amalit_list_memories labels R\'s system memory read-only for Pat when an App membership lets Pat read it, and Acme\'s knowledge memory read-write as before (#339)', async () => {
    const app = await installInAcmeApp();
    await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'READER' } });
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    const auth = authOf(pat);
    expect(await canReadMemory(db, auth, agentR.systemMemoryId)).toBe(true);
    expect(await canWriteToMemory(db, auth, agentR.systemMemoryId)).toBe(false);
    const listed = text(await mcp(auth).callTool('amalit_list_memories', {}));
    const lineOf = async (memoryId: string) => { const urn = await memUrnOf(memoryId); return listed.split('\n').find((l) => l.includes(`**${urn}**`)); };
    expect(await lineOf(agentR.systemMemoryId)).toMatch(/\(read-only\)$/);
    expect(await lineOf(knowledge.id)).toMatch(/\(read-write\)$/);
  });

  it('Jamir BLIND delta P2-C: the batch write gate answers each row as canWriteToMemory does, and its queries do not grow with ordinary rows', async () => {
    const app = await installInAcmeApp();
    await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'READER' } });
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    // The rows the gate decides otherwise than by the role: N's and R's instructions, an install memory, a user-owned row.
    const install = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'install', urn: `${acme.id.toLowerCase()}:install-6715`, organizationId: acme.id, appId: app.id, isInstallMemory: true, installOfAgentId: agentR.id } });
    const owned = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'ana-k', urn: `ana-k-${generateId().toLowerCase()}`, ownerUserId: ana.id } });
    // #6931 item 6: a row with a rule of its own that comes out WRITABLE: Pat's own memory (the owner's rule, not the role's).
    const patOwned = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'pat-k', urn: `pat-k-${generateId().toLowerCase()}`, ownerUserId: pat.id } });
    const special = [agentN.systemMemoryId, agentR.systemMemoryId, install.id, owned.id, patOwned.id];
    const ordinary = async (n: number) => (await Promise.all(Array.from({ length: n }, (_, i) => db.memory.create({ data: {
      id: generateId(), class: 'knowledge', name: `k${i}`, urn: `${acme.id.toLowerCase()}:k-${generateId().toLowerCase()}`, organizationId: acme.id, visibility: 'ORGANIZATION',
    } })))).map((m) => m.id);
    let queries = 0;
    const counted = db.$extends({ query: { $allOperations: async ({ args, query }) => { queries++; return query(args); } } }) as unknown as PrismaClient;
    const run = async (ids: string[]) => { queries = 0; const out = await filterWritableMemoryIds(counted, authOf(pat), ids); return { out, queries }; };
    const few = await ordinary(2);
    const many = [...few, ...await ordinary(30)];
    const small = await run([...special, ...few]);
    const large = await run([...special, ...many]);
    expect(small.queries).toBeGreaterThan(0);
    expect(large.queries).toBe(small.queries);
    // Row by row, the batch is the gate.
    for (const id of [...special, ...many]) expect(large.out.has(id), id).toBe(await canWriteToMemory(db, authOf(pat), id));
    expect([...large.out].filter((id) => special.includes(id))).toEqual([patOwned.id]);
    expect(many.every((id) => large.out.has(id))).toBe(true);
    // The listing takes its labels from it: R read-only, every ordinary row read-write.
    const listed = text(await mcp(authOf(pat)).callTool('amalit_list_memories', { limit: 200 }));
    const lineOf = async (memoryId: string) => { const urn = await memUrnOf(memoryId); return listed.split('\n').find((l) => l.includes(`**${urn}**`)); };
    for (const id of many) expect(await lineOf(id), id).toMatch(/\(read-write\)$/);
    expect(await lineOf(agentR.systemMemoryId)).toMatch(/\(read-only\)$/);
  });
});

describe('#6715 fix cycle 1, Riana SECURITY P3: the revision surface refuses the platform role on both kinds', () => {
  it('agentRevisions, createRevision, publishRevision, restoreRevision, deleteAgentRevision: FORBIDDEN for Pat and Olga, nothing changed; the owner of N and Acme\'s ADMIN of R pass', async () => {
    const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
    const managers = [[agentN, ana], [agentR, acmeAdmin]] as const;
    for (const [agent, manager] of managers) {
      await instruction(agent.systemMemoryId);
      const first = await M.createRevision({}, { agentRef: agent.id }, ctxOf(manager));
      await M.createRevision({}, { agentRef: agent.id }, ctxOf(manager));
      const count = () => db.node.count({ where: { memoryId: agent.systemMemoryId, deletedAt: null } });
      const before = await count();
      for (const [who, caller] of platformCallers()) {
        const c = ctxOf(caller);
        const codes = [
          await codeOf(Q.agentRevisions({}, { agentRef: agent.id }, c)),
          await codeOf(M.createRevision({}, { agentRef: agent.id }, c)),
          await codeOf(M.publishRevision({}, { agentRef: agent.id, revisionLoc: first.revisionLoc }, c)),
          await codeOf(M.restoreRevision({}, { agentRef: agent.id, revisionLoc: first.revisionLoc }, c)),
          await codeOf(M.deleteAgentRevision({}, { agentRef: agent.id, revisionLoc: first.revisionLoc }, c)),
        ];
        expect(codes, who).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
        expect(await count(), who).toBe(before);
      }
      expect(await codeOf(Q.agentRevisions({}, { agentRef: agent.id }, ctxOf(manager)))).toBe('NO_ERROR');
      expect(await codeOf(M.restoreRevision({}, { agentRef: agent.id, revisionLoc: first.revisionLoc }, ctxOf(manager)))).toBe('NO_ERROR');
    }
  });
});

describe('#6715 fix cycle 1, Rodolfo P3: signing a grant over an Agent\'s system memory needs a manager of its instructions', () => {
  it('managesGrantMemory: false for Pat and Olga on N and R; true for Ana on N and Acme\'s ADMIN on R; Pat keeps Acme\'s knowledge memory', async () => {
    const row = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: MANAGED_MEMORY_SELECT });
    for (const [kind, agent] of kinds()) {
      for (const [who, caller] of platformCallers()) expect(await managesGrantMemory(ctxOf(caller), await row(agent.systemMemoryId)), `${who} on ${kind}`).toBe(false);
    }
    expect(await managesGrantMemory(ctxOf(ana), await row(agentN.systemMemoryId))).toBe(true);
    expect(await managesGrantMemory(ctxOf(acmeAdmin), await row(agentR.systemMemoryId))).toBe(true);
    expect(await managesGrantMemory(ctxOf(pat), await row(knowledge.id))).toBe(true);
  });
});

describe('#7039 BLIND (Jamir, AT0.14574.3.2) P1-1: an Agent Pat deleted leaves Pat no door to its instructions', () => {
  // deleteAgent soft-deletes the Agent and, in the same transaction, its system memory (resolvers.mutation.agent.ts). The
  // `limit` block above keeps the platform role on a `system` row no live Agent points at; this pins that, after Pat's own
  // deleteAgent, that row is a deleted memory and no read, history, restore or write door serves it, to Pat or anyone.
  it('Pat deletes R; then GraphQL node, nodeRevisions, memory, createNode and MCP get, get_nodes, list, find, restore, create give nothing', async () => {
    const node = await instruction(agentR.systemMemoryId);
    await db.node.create({ data: { id: generateId(), memoryId: agentR.systemMemoryId, loc: 'def:child-7039', name: 'CHILD-7039', content: SECRET } });
    // A revision that holds the instruction: Acme's ADMIN rewrites it, so the history has the old text.
    expect(await wire(ctxOf(acmeAdmin), UPDATE, { ref: node.id, c: `${SECRET} v2` })).toBe('NO_ERROR');
    const HISTORY = 'query($ref: ID!) { nodeRevisions(nodeRef: $ref) { content } }';
    const before = await gql(ctxOf(acmeAdmin), HISTORY, { ref: node.id });
    expect(JSON.stringify(before.data)).toContain(SECRET);
    const urn = await nodeUrn(agentR.systemMemoryId, 'def');
    const memoryUrn = (await db.memory.findUniqueOrThrow({ where: { id: agentR.systemMemoryId }, select: { urn: true } })).urn;
    expect(text(await mcp(authOf(acmeAdmin)).callTool('amalit_get_node', { urn }))).toContain(SECRET);
    expect(await codeOf(M.deleteAgent(null, { ref: agentR.id }, ctxOf(pat)))).toBe('NO_ERROR');
    expect((await db.memory.findUniqueOrThrow({ where: { id: agentR.systemMemoryId } })).deletedAt).not.toBeNull();
    // Pat and Olga by the role, and Acme's ADMIN (the manager before the delete): deletion closes it for everyone.
    for (const [who, caller] of [...platformCallers(), ['Acme ADMIN', acmeAdmin] as const]) {
      const ctx = ctxOf(caller);
      const point = await gql(ctx, 'query($ref: ID!) { node(ref: $ref) { content } }', { ref: node.id });
      expect(point, who).toEqual({ data: { node: null } });
      const history = await gql(ctx, HISTORY, { ref: node.id });
      expect(JSON.stringify(history), who).not.toContain(SECRET);
      expect(history.data?.nodeRevisions ?? [], who).toEqual([]);
      const memory = await gql(ctx, 'query($ref: ID!) { memory(ref: $ref) { id } }', { ref: agentR.systemMemoryId });
      expect(memory.data?.memory ?? null, who).toBeNull();
      expect(await wire(ctx, CREATE, { m: agentR.systemMemoryId, loc: 'made-7039' }), who).not.toBe('NO_ERROR');
      expect(await wire(ctx, UPDATE, { ref: node.id, c: 'overwritten' }), who).not.toBe('NO_ERROR');
      const s = mcp(authOf(caller));
      for (const [tool, args] of [
        ['amalit_get_node', { urn }],
        ['amalit_get_nodes', { urns: [urn] }],
        ['amalit_list_nodes', { parentRel: 'def', memoryUrn }],
        ['amalit_find_nodes', { query: SECRET, allMemories: true }],
        ['amalit_find_nodes', { query: SECRET, memoryUrn }],
        ['amalit_restore_node', { urn }],
        ['amalit_create_node', { urn: await nodeUrn(agentR.systemMemoryId, 'made-7039'), name: 'P', content: 'x' }],
        ['amalit_update_node', { urn, content: 'overwritten' }],
      ] as const) {
        // A find answer echoes its query (`No nodes found matching "<query>".`): only the echo may carry the secret.
        const out = text(await s.callTool(tool, args as Record<string, unknown>)).replaceAll(`"${SECRET}"`, '"<query>"');
        expect(out, `${who}, ${tool}`).not.toContain(SECRET);
        expect(out, `${who}, ${tool}`).not.toContain('CHILD-7039');
      }
    }
    expect(await db.node.count({ where: { memoryId: agentR.systemMemoryId, loc: 'made-7039' } })).toBe(0);
    expect(await db.node.findUniqueOrThrow({ where: { id: node.id } })).toMatchObject({ content: `${SECRET} v2` });
  });
});

describe('#7039 BLIND (Jamir, AT0.14574.3.2) P1-2: a real App that installs R is no door for Pat by selection', () => {
  // A user's selected App reaches the gates only through MCP selection (amalit_set_active_app, X-Hadron-App), which
  // admits a live AppMember row and no platform arm (isAppSelectableBy, user-app-resolution.ts); GraphQL sets ctx.appId
  // only for an App key (auth.ts). So the reachable case is Pat selecting the App, refused, then reading.
  it('Pat and Olga select an Acme App installing R over MCP: refused, and the session then reads nothing of R; an App member as the control', async () => {
    await instruction(agentR.systemMemoryId);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme ops', urn: `${acme.id.toLowerCase()}:ops-7039` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    const urn = await nodeUrn(agentR.systemMemoryId, 'def');
    const member = await user('ops-member');
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    const control = mcp(authOf(member));
    expect(text(await control.callTool('amalit_set_active_app', { app: app.urn }))).not.toMatch(/not|denied|refused/i);
    expect(text(await control.callTool('amalit_get_node', { urn }))).toContain(SECRET);
    for (const [who, caller] of platformCallers()) {
      const s = mcp(authOf(caller));
      const selected = await s.callTool('amalit_set_active_app', { app: app.urn });
      expect((selected as { isError?: boolean }).isError, `${who}: ${text(selected)}`).toBe(true);
      expect(text(await s.callTool('amalit_get_node', { urn })), who).not.toContain(SECRET);
      expect(text(await s.callTool('amalit_find_nodes', { query: SECRET, allMemories: true })), who).toBe(`No nodes found matching "${SECRET}".`);
      expect(text(await s.callTool('amalit_update_node', { urn, content: 'overwritten' })), who).toBe(MEMORY_HIDDEN);
    }
  });
});

describe('#7039 BLIND (Jamir, AT0.14574.3.2) P2-3 sweep: a worker\'s boot prompt is no door for the platform role', () => {
  // The worker read gate (`maySeeWorkerInternals` → `isAppParticipant`) counts a platform ADMIN/OWNER as a participant of
  // every organization's App (`requireOrgRole`'s platform arm), and a worker's prompt is its Agent's served instructions.
  // Found by the sweep for Jamir's P2-3, missed by #6826: Worker.prompt (composeWorkerPrompt, which also serves the MCP
  // amalit_start_session briefing; amalit_get_worker is cut from MCP, #3082) and castWorkerPreview.
  it('Worker.prompt, castWorkerPreview on R\'s worker in an Acme App: no instruction for Pat and Olga; Acme\'s ADMIN and an App member see it; Pat, made a member, too', async () => {
    await db.agent.update({ where: { id: agentR.id }, data: { personaRole: 'reviewer' } });
    await serveAgentBootPrompt(db, agentR.id, `Prompt ${SECRET}`);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme crew', urn: `${acme.id.toLowerCase()}:crew-7039` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agentR.id, name: 'Iris', slug: 'iris' } as never, select: { id: true } });
    const member = await user('crew-member');
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    const PROMPT = 'query($ref: ID!) { worker(ref: $ref) { id prompt } }';
    const PREVIEW = 'query($a: ID!, $g: ID) { castWorkerPreview(appRef: $a, agentRef: $g, name: "Zed", noTeam: true) { name prompt } }';
    const prompt = async (u: User) => {
      const res = await gql(ctxOf(u), PROMPT, { ref: worker.id });
      expect(res.errors, u.id).toBeUndefined();
      expect(res.data?.worker?.id, u.id).toBe(worker.id);
      return res.data!.worker.prompt as string | null;
    };
    const preview = async (u: User) => {
      const res = await gql(ctxOf(u), PREVIEW, { a: app.id, g: agentR.id });
      expect(res.errors, u.id).toBeUndefined();
      expect(res.data?.castWorkerPreview?.name, u.id).toBe('Zed');
      return res.data!.castWorkerPreview.prompt as string | null;
    };
    for (const u of [acmeAdmin, member]) expect(await prompt(u)).toContain(SECRET);
    expect(await preview(acmeAdmin)).toContain(SECRET);
    for (const [who, caller] of platformCallers()) {
      expect(await prompt(caller), who).toBeNull();
      expect(await preview(caller), who).toBeNull();
    }
    // The cut is the role, not Pat: a membership keeps its answer.
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    expect(await prompt(pat)).toContain(SECRET);
  });
});

/**
 * The pin test below is one chain of about fifty sequential MCP and database calls (two callers, two ways of pinning, a
 * dozen reads and writes each, then the controls). It took 3.5 s on a host at load ~39 and failed at ~5.4 s in train 128 (load
 * ~60) with a bare STACK_TRACE_ERROR: vitest's default 5 s test timeout, not an assertion. No single await is slow, so there is no
 * wait to name; the test gets a budget that a loaded runner cannot reach.
 */
const PIN_CHAIN_TEST_MS = 60_000;

describe('#7039 BLIND (Jamir, AT0.14574.3.2) P1-2, ruling 7782280237: an App pinned for the platform role is no door', () => {
  // The MCP pins (`amalit_start_session`'s `app`, and adoptAppFromSession / adoptAppFromWorker in
  // composition/mcp/server.ts) admit a caller `isAppParticipant` admits, and that counts a platform ADMIN/OWNER as a
  // participant of every organization's App. The pinned App's fold (`getAppMemoryAccess`) carried the system memory of its
  // first-installed Agent, so the pin opened R's instructions by the role alone.
  it('Pat and Olga pin an Acme App installing R (amalit_start_session { app }, and a session of theirs named on a fresh connection): R stays unread on point, batch, list and find, and unwritten; a member, an Acme CONTRIBUTOR and ADMIN keep their reads', async () => {
    await instruction(agentR.systemMemoryId);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme pin', urn: `${acme.id.toLowerCase()}:pin-7039` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    await serveAgentBootPrompt(db, agentR.id, `Prompt ${SECRET}`);
    const urn = await nodeUrn(agentR.systemMemoryId, 'def');
    const pinned = async (caller: User, how: 'app' | 'session') => {
      if (how === 'app') {
        const auth = authOf(caller);
        const s = mcp(auth);
        const started = text(await s.callTool('amalit_start_session', { description: 'pin', app: app.id }));
        return { auth, s, started };
      }
      // adoptAppFromSession: a session of the caller's in the App, named on a fresh connection (amalit_end_session is a
      // live caller; the worker-ref routes are not: amalit_team_chat_read is cut, #3082, and MCP binds no worker).
      const seed = mcp(authOf(caller));
      await seed.callTool('amalit_start_session', { description: 'seed', app: app.id });
      const session = await db.session.findFirstOrThrow({ where: { userId: caller.id, appId: app.id }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      const auth = authOf(caller);
      const s = mcp(auth);
      const started = text(await s.callTool('amalit_end_session', { id: session.id }));
      return { auth, s, started };
    };
    for (const [who, caller] of platformCallers()) {
      for (const how of ['app', 'session'] as const) {
        const at = `${who}, pinned by ${how}`;
        const { auth, s, started } = await pinned(caller, how);
        expect(auth.appId, `${at}: the pin this case exercises (${started})`).toBe(app.id);
        expect(started, at).not.toContain(SECRET);
        expect(text(await s.callTool('amalit_get_node', { urn })), at).not.toContain(SECRET);
        expect(text(await s.callTool('amalit_find_nodes', { query: SECRET, allMemories: true })), at).toBe(`No nodes found matching "${SECRET}".`);
        expect(text(await s.callTool('amalit_update_node', { urn, content: 'overwritten' })), at).toBe(MEMORY_HIDDEN);
        expect(await canReadMemory(db, auth, agentR.systemMemoryId), at).toBe(false);
        expect(await canWriteToMemory(db, auth, agentR.systemMemoryId), at).toBe(false);
        expect((await filterReadableMemoryIds(db, auth, [agentR.systemMemoryId, knowledge.id])).has(agentR.systemMemoryId), at).toBe(false);
        expect(await getAccessibleMemoryIds(db, auth), at).not.toContain(agentR.systemMemoryId);
      }
      // GraphQL, with the App on a user's context (a request bound to a session in it): the same shared fold.
      const node = await db.node.findFirstOrThrow({ where: { memoryId: agentR.systemMemoryId, loc: 'def' }, select: { id: true } });
      const res = await gql(ctxOf(caller, { appId: app.id, organizationId: acme.id } as Partial<Context>), 'query($ref: ID!) { node(ref: $ref) { content } }', { ref: node.id });
      expect(res, `${who}, GraphQL`).toEqual({ data: { node: null } });
    }
    expect(await db.node.findFirstOrThrow({ where: { memoryId: agentR.systemMemoryId, loc: 'def' } })).toMatchObject({ content: SECRET });
    // Controls: those who read R through the App or the organization keep it under the same pin.
    const member = await user('pin-member');
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    const contributor = await user('acme-contributor');
    await db.orgMember.create({ data: { organizationId: acme.id, userId: contributor.id, role: 'CONTRIBUTOR' } });
    for (const [who, u] of [['App member', member], ['Acme CONTRIBUTOR', contributor], ['Acme ADMIN', acmeAdmin]] as const) {
      const { auth, s } = await pinned(u, 'app');
      expect(auth.appId, who).toBe(app.id);
      expect(await canReadMemory(db, auth, agentR.systemMemoryId), who).toBe(true);
      expect(text(await s.callTool('amalit_get_node', { urn })), who).toContain(SECRET);
    }
    // Pat made a member of the App: that membership's answer.
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    expect(await canReadMemory(db, (await pinned(pat, 'app')).auth, agentR.systemMemoryId)).toBe(true);
  }, PIN_CHAIN_TEST_MS);
});

describe('#7039 (ruling 7782280237, P3; Jamir BLIND P3): the access-map memo lives for one MCP tool call', () => {
  it('Pat reads R through an App membership on one connection; the membership is revoked; the next call on the same connection is refused', async () => {
    await instruction(agentR.systemMemoryId);
    const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme memo', urn: `${acme.id.toLowerCase()}:memo-7039` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    const urn = await nodeUrn(agentR.systemMemoryId, 'def');
    const s = mcp(authOf(pat)); // one connection: MCP keeps one auth object across its calls
    expect(text(await s.callTool('amalit_get_node', { urn }))).toContain(SECRET);
    await db.appMember.deleteMany({ where: { appId: app.id, userId: pat.id } });
    expect(text(await s.callTool('amalit_get_node', { urn }))).not.toContain(SECRET);
  });
});
