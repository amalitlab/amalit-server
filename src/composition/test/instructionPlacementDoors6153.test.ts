/**
 * #6153 — where an instruction node may sit, door by door: what each door answers for a node whose role is in the
 * `prompt` or `chatbot` family.
 *
 * The owner's ruling (Holger, #6153): "Nodes fall into groups: knowledge, records, ... and one group is 'instructions'.
 * All instructions must have a valid node role and be placed into a system memory. That should be a core rule." Scope:
 * the `prompt` and `chatbot` families now; tasks and processes later.
 *
 * Every door is asked through its real entry (the GraphQL resolver, the MCP tool, `core`'s internal create) with the
 * same cases: a boot-prompt source (`prompt.boot.source`), the bare `prompt` and a chatbot prompt
 * template (`chatbot.prompt`) written into a KNOWLEDGE memory, and a made-up kind (`prompt.other`) written into a SYSTEM
 * memory (an Agent's). Each answer is recorded in {@link ANSWERS}, one table, so the diff of a later change shows exactly
 * which answers moved.
 *
 * `ADMITTED` means the write happened; any other value is the refusal's code (GraphQL `extensions.code`, the MCP
 * `[code]` text). The Git sync, the one door outside this module's reach without replacing another module's files,
 * has the same table beside it: `src/tools/gh/integrations/github/syncGraphFromGithub.instructionPlacement6153.test.ts`.
 *
 * Before the rule (the commit that added this file) every door admitted every case, except `core`'s internal create,
 * which refuses a boot-prompt role through the boot family. With the rule (`core/lib/instructionRoles.ts`,
 * `judgeInstructionPlacement`), every door that can give a node a role or a memory refuses the three knowledge-memory
 * cases `INSTRUCTION_NOT_IN_SYSTEM_MEMORY` and the made-up kind `INSTRUCTION_ROLE_INVALID`. The rows left as they were
 * are the doors that can do neither: the parent-node door keeps the row's role in its memory, the undelete brings the
 * row back as it was (the rule admits an existing row whose role and memory the write leaves alone), and the internal
 * create writes no role.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { createNode as internalCreateNode } from '../../modules/core/controller/operations/createNode.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import * as bootPrompt from '../../modules/platform/lib/bootPrompt.js';
import {
  BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_ROLE, BOOT_PROMPT_RULE_ROLE, BOOT_PROMPT_SOURCE_ROLE,
  INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE, INSTRUCTION_ROLE_INVALID_MESSAGE,
} from '../../modules/core/lib/instructionRoles.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

/** The cases: three family roles in a knowledge memory, and a made-up kind in a system memory. */
const CASES = [
  { key: 'prompt.boot.source@knowledge', role: 'prompt.boot.source', in: 'knowledge' },
  { key: 'prompt@knowledge', role: 'prompt', in: 'knowledge' },
  { key: 'chatbot.prompt@knowledge', role: 'chatbot.prompt', in: 'knowledge' },
  { key: 'prompt.other@system', role: 'prompt.other', in: 'system' },
] as const;
type Case = (typeof CASES)[number];

/**
 * What each door answers, today. One row per door, one column per case. The doors that cannot set a role or change a
 * memory (the parent-node door, the recovery undelete, `core`'s internal create) are asked with a row that already
 * carries the role, or with the role named on a create the door does not write.
 */
const ANSWERS: Record<string, Record<Case['key'], string>> = {
  'GraphQL createNode': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'GraphQL createNode over a tombstone with no role': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'GraphQL updateNode role onto a plain node': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'MCP amalit_create_node': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'MCP amalit_update_node role onto a plain node': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'MCP amalit_create_parent_node over a row with the role': { 'prompt.boot.source@knowledge': 'ADMITTED', 'prompt@knowledge': 'ADMITTED', 'chatbot.prompt@knowledge': 'ADMITTED', 'prompt.other@system': 'ADMITTED' },
  'GraphQL moveNode into the memory from the other class': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'MCP amalit_move_node into the memory from the other class': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'GraphQL restoreNodeRevision bringing the role back': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'GraphQL restoreNode (undelete) of a row with the role': { 'prompt.boot.source@knowledge': 'ADMITTED', 'prompt@knowledge': 'ADMITTED', 'chatbot.prompt@knowledge': 'ADMITTED', 'prompt.other@system': 'ADMITTED' },
  'MCP amalit_restore_node (undelete) of a row with the role': { 'prompt.boot.source@knowledge': 'ADMITTED', 'prompt@knowledge': 'ADMITTED', 'chatbot.prompt@knowledge': 'ADMITTED', 'prompt.other@system': 'ADMITTED' },
  "core's internal create naming the role": { 'prompt.boot.source@knowledge': 'BOOT_PROMPT_COMPILED_WRITE', 'prompt@knowledge': 'ADMITTED', 'chatbot.prompt@knowledge': 'ADMITTED', 'prompt.other@system': 'ADMITTED' },
};

let orgId: string;
let adminId: string;
type Mem = { id: string; urn: string; name: string };
let knowledge: Mem;
let otherKnowledge: Mem;
let system: Mem;
let otherSystem: Mem;
const ORG_URN = 'instr-place.example';

const ctx = (): Context => ({ db, userId: adminId, roles: [], clientId: `user:${adminId}` }) as unknown as Context;
const mcp = () => createTestableMcpServer({ workerCredential: null, userId: adminId, roles: [], clientId: `user:${adminId}` });
const memOf = (c: Case) => (c.in === 'knowledge' ? knowledge : system);
/** The memory of the other class, for a move INTO the case's memory. */
const otherClassOf = (c: Case) => (c.in === 'knowledge' ? otherSystem : otherKnowledge);
const nodeUrn = (m: Mem, loc: string) => `hrn:node:${m.urn}:${loc}`;
const stored = (m: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: m.id } } });
const seed = (m: Mem, loc: string, data: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc, content: `body of ${loc}`, ...data } });
const slug = (c: Case) => c.role.replace(/[^a-z]/g, '');

/** A GraphQL answer: ADMITTED, or the refusal's code. */
async function gqlAnswer(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ADMITTED'; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions?.code ?? 'NO_CODE');
    return `THROWN ${(e as Error).name}: ${(e as Error).message.slice(0, 120)}`;
  }
}
/** An MCP answer: ADMITTED, or the `[code]` of the refusal text (upper-cased), or the text itself. */
async function mcpAnswer(name: string, args: Record<string, unknown>): Promise<string> {
  let r: { content: Array<{ text: string }>; isError?: boolean };
  try { r = await mcp().callTool(name, args) as typeof r; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions?.code ?? 'NO_CODE');
    return `THROWN ${(e as Error).name}: ${(e as Error).message.slice(0, 120)}`;
  }
  const text = r.content.map((c) => c.text).join('\n');
  if (!r.isError) return 'ADMITTED';
  const code = /^\[([a-z_]+)\]/.exec(text)?.[1];
  return code ? code.toUpperCase() : `REFUSED ${text.slice(0, 120)}`;
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Instr Org', urn: ORG_URN, githubInstallationId: 12345 } });
  orgId = org.id;
  adminId = (await db.user.create({ data: { id: generateId(), githubId: 615361, githubUsername: 'ip-admin', handle: 'ip-admin', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const memory = async (name: string, cls: 'knowledge' | 'system'): Promise<Mem> => {
    const row = await db.memory.create({
      data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}`, name, class: cls },
    });
    if (cls === 'system') {
      await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}-agent`, name: `${name} agent`, systemMemoryId: row.id } });
    }
    return { id: row.id, urn: row.urn, name };
  };
  knowledge = await memory('know', 'knowledge');
  otherKnowledge = await memory('know2', 'knowledge');
  system = await memory('sys', 'system');
  otherSystem = await memory('sys2', 'system');
});
afterAll(async () => { await cleanDb(db); });

/** One door over every case, its answers compared with its row of the table. */
async function door(name: string, ask: (c: Case) => Promise<string>) {
  const seen: Record<string, string> = {};
  for (const c of CASES) seen[c.key] = await ask(c);
  expect({ [name]: seen }).toEqual({ [name]: ANSWERS[name] });
}

describe('#6153 what each door answers for an instruction role, by the memory it lands in', () => {
  it('GraphQL createNode', () => door('GraphQL createNode', async (c) =>
    gqlAnswer(M.createNode(null, { input: { memoryRef: memOf(c).id, loc: `c:${slug(c)}`, name: 'n', content: 'x', role: c.role } }, ctx()))));

  it('GraphQL createNode over a tombstone with no role', () => door('GraphQL createNode over a tombstone with no role', async (c) => {
    await seed(memOf(c), `t:${slug(c)}`, { deletedAt: new Date(), deletedBy: adminId });
    return gqlAnswer(M.createNode(null, { input: { memoryRef: memOf(c).id, loc: `t:${slug(c)}`, name: 'n', content: 'x', role: c.role } }, ctx()));
  }));

  it('GraphQL updateNode role onto a plain node', () => door('GraphQL updateNode role onto a plain node', async (c) => {
    const n = await seed(memOf(c), `u:${slug(c)}`);
    return gqlAnswer(M.updateNode(null, { input: { ref: n.id, role: c.role } }, ctx()));
  }));

  it('MCP amalit_create_node', () => door('MCP amalit_create_node', async (c) =>
    mcpAnswer('amalit_create_node', { urn: nodeUrn(memOf(c), `m:${slug(c)}`), name: 'n', content: 'x', role: c.role })));

  it('MCP amalit_update_node role onto a plain node', () => door('MCP amalit_update_node role onto a plain node', async (c) => {
    await seed(memOf(c), `mu:${slug(c)}`);
    return mcpAnswer('amalit_update_node', { urn: nodeUrn(memOf(c), `mu:${slug(c)}`), role: c.role });
  }));

  it('MCP amalit_create_parent_node over a row with the role', () => door('MCP amalit_create_parent_node over a row with the role', async (c) => {
    await seed(memOf(c), `p:${slug(c)}`, { role: c.role, nodeType: 'system' });
    const answer = await mcpAnswer('amalit_create_parent_node', { urn: nodeUrn(memOf(c), `p:${slug(c)}`), name: 'Section', description: 'resaved' });
    // The door never writes a role: the row keeps the one it had.
    expect((await stored(memOf(c), `p:${slug(c)}`))?.role).toBe(c.role);
    return answer;
  }));

  it('GraphQL moveNode into the memory from the other class', () => door('GraphQL moveNode into the memory from the other class', async (c) => {
    const n = await seed(otherClassOf(c), `mv:${slug(c)}`, { role: c.role, nodeType: 'system' });
    return gqlAnswer(M.moveNode(null, { sourceRef: n.id, targetUrn: nodeUrn(memOf(c), `mv:${slug(c)}`) }, ctx()));
  }));

  it('MCP amalit_move_node into the memory from the other class', () => door('MCP amalit_move_node into the memory from the other class', async (c) => {
    await seed(otherClassOf(c), `mm:${slug(c)}`, { role: c.role, nodeType: 'system' });
    return mcpAnswer('amalit_move_node', { urn: nodeUrn(otherClassOf(c), `mm:${slug(c)}`), targetUrn: nodeUrn(memOf(c), `mm:${slug(c)}`) });
  }));

  it('GraphQL restoreNodeRevision bringing the role back', () => door('GraphQL restoreNodeRevision bringing the role back', async (c) => {
    // A revision that captured the role, then the role taken off behind the doors' back.
    const n = await seed(memOf(c), `r:${slug(c)}`, { role: c.role, nodeType: 'system' });
    await M.updateNode(null, { input: { ref: n.id, content: 'second text' } }, ctx());
    await db.node.update({ where: { id: n.id }, data: { role: null } });
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id, role: c.role } });
    return gqlAnswer(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx()));
  }));

  it('GraphQL restoreNode (undelete) of a row with the role', () => door('GraphQL restoreNode (undelete) of a row with the role', async (c) => {
    const n = await seed(memOf(c), `d:${slug(c)}`, { role: c.role, nodeType: 'system', deletedAt: new Date(), deletedBy: adminId });
    return gqlAnswer(M.restoreNode(null, { nodeRef: n.id }, ctx()));
  }));

  it('MCP amalit_restore_node (undelete) of a row with the role', () => door('MCP amalit_restore_node (undelete) of a row with the role', async (c) => {
    const n = await seed(memOf(c), `md:${slug(c)}`, { role: c.role, nodeType: 'system', deletedAt: new Date(), deletedBy: adminId });
    return mcpAnswer('amalit_restore_node', { nodeRef: n.id });
  }));

  it("core's internal create naming the role", () => door("core's internal create naming the role", async (c) => {
    const answer = await gqlAnswer(internalCreateNode({ memoryId: memOf(c).id, loc: `i:${slug(c)}`, name: 'n', role: c.role } as Parameters<typeof internalCreateNode>[0]));
    // The internal create never writes a role: a row it makes has none.
    const row = await stored(memOf(c), `i:${slug(c)}`);
    if (row) expect(row.role).toBeNull();
    return answer;
  }));

});

/** The two refusals as each surface words them. */
const GQL_TEXT = { INSTRUCTION_NOT_IN_SYSTEM_MEMORY: INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE, INSTRUCTION_ROLE_INVALID: INSTRUCTION_ROLE_INVALID_MESSAGE };
async function gqlRefusal(p: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  try { await p; } catch (e) { return { code: (e as GraphQLError).extensions?.code ?? (e as Error).name, message: (e as Error).message }; }
  return { code: 'ADMITTED', message: '' };
}
async function mcpText(name: string, args: Record<string, unknown>): Promise<string> {
  const r = await mcp().callTool(name, args) as { content: Array<{ text: string }>; isError?: boolean };
  return `${r.isError ? 'ERROR ' : ''}${r.content.map((c) => c.text).join('\n')}`;
}

describe('#6153 GraphQL and MCP give the same answer, in the same words', () => {
  it('create, update and move: each refusal carries the fixed message on both surfaces', async () => {
    const cases: Array<[Mem, string, keyof typeof GQL_TEXT]> = [
      [knowledge, 'prompt.boot.source', 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY'],
      [system, 'chatbot', 'INSTRUCTION_ROLE_INVALID'],
    ];
    for (const [m, role, code] of cases) {
      const s = slug({ role } as Case);
      const mcpWords = `ERROR [${code.toLowerCase()}] ${GQL_TEXT[code]}`;
      expect(await gqlRefusal(M.createNode(null, { input: { memoryRef: m.id, loc: `pc:${s}`, name: 'n', role } }, ctx()))).toEqual({ code, message: GQL_TEXT[code] });
      expect(await mcpText('amalit_create_node', { urn: nodeUrn(m, `pm:${s}`), name: 'n', content: 'x', role })).toBe(mcpWords);
      const plain = await seed(m, `pu:${s}`);
      expect(await gqlRefusal(M.updateNode(null, { input: { ref: plain.id, role } }, ctx()))).toEqual({ code, message: GQL_TEXT[code] });
      expect(await mcpText('amalit_update_node', { urn: nodeUrn(m, `pu:${s}`), role })).toBe(mcpWords);
      expect((await stored(m, `pu:${s}`))?.role).toBeNull();
      expect(await stored(m, `pc:${s}`)).toBeNull();
      expect(await stored(m, `pm:${s}`)).toBeNull();
    }
    // A move: the knowledge refusal from a system memory, the invalid kind between two system memories.
    const src = await seed(system, 'mv:src', { role: 'prompt.boot.source', nodeType: 'system' });
    expect(await gqlRefusal(M.moveNode(null, { sourceRef: src.id, targetUrn: nodeUrn(knowledge, 'mv:dst') }, ctx())))
      .toEqual({ code: 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', message: INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE });
    expect(await mcpText('amalit_move_node', { urn: nodeUrn(system, 'mv:src'), targetUrn: nodeUrn(knowledge, 'mv:dst') }))
      .toBe(`ERROR [instruction_not_in_system_memory] ${INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE}`);
    const odd = await seed(system, 'mv:odd', { role: 'prompt.other', nodeType: 'system' });
    expect(await gqlRefusal(M.moveNode(null, { sourceRef: odd.id, targetUrn: nodeUrn(otherSystem, 'mv:odd') }, ctx())))
      .toEqual({ code: 'INSTRUCTION_ROLE_INVALID', message: INSTRUCTION_ROLE_INVALID_MESSAGE });
    expect(await mcpText('amalit_move_node', { urn: nodeUrn(system, 'mv:odd'), targetUrn: nodeUrn(otherSystem, 'mv:odd') }))
      .toBe(`ERROR [instruction_role_invalid] ${INSTRUCTION_ROLE_INVALID_MESSAGE}`);
    expect((await db.node.findUniqueOrThrow({ where: { id: src.id } })).memoryId).toBe(system.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: odd.id } })).memoryId).toBe(system.id);
  });

  it('a whole subtree is judged: one bound descendant refuses the move of an ordinary parent, and nothing moves', async () => {
    const parent = await seed(system, 'tree');
    await seed(system, 'tree:leaf', { role: 'chatbot.stage', nodeType: 'system' });
    expect((await gqlRefusal(M.moveNode(null, { sourceRef: parent.id, targetUrn: nodeUrn(knowledge, 'tree') }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    expect(await db.node.count({ where: { memoryId: system.id, loc: { startsWith: 'tree' } } })).toBe(2);
    // The same subtree into another system memory moves whole.
    await M.moveNode(null, { sourceRef: parent.id, targetUrn: nodeUrn(otherSystem, 'tree') }, ctx());
    expect(await db.node.count({ where: { memoryId: otherSystem.id, loc: { startsWith: 'tree' } } })).toBe(2);
  });

  it('a valid kind in a system memory is admitted on every door', async () => {
    for (const role of ['prompt', 'prompt.boot.source', 'prompt.boot.rule.house', 'chatbot.conversation', 'chatbot.stage', 'chatbot.prompt']) {
      const s = role.replace(/[^a-z]/g, '');
      await M.createNode(null, { input: { memoryRef: system.id, loc: `ok:${s}`, name: 'n', role } }, ctx());
      expect(await mcpText('amalit_create_node', { urn: nodeUrn(system, `okm:${s}`), name: 'n', content: 'x', role })).not.toMatch(/^ERROR/);
      expect([(await stored(system, `ok:${s}`))?.role, (await stored(system, `okm:${s}`))?.role]).toEqual([role, role]);
    }
  });
});

describe('#6153 the existing-row promise, door by door: a row that breaks the rule today', () => {
  // A boot-prompt source in a knowledge memory, as a row written before the rule (or by the #5453 backfill) is.
  const existing = (loc: string, extra: Record<string, unknown> = {}) => seed(knowledge, loc, { role: 'prompt.boot.source', nodeType: 'system', ...extra });

  it('an edit in place is admitted: GraphQL updateNode, MCP amalit_update_node, amalit_create_parent_node, a revision restore', async () => {
    const a = await existing('e:gql');
    await M.updateNode(null, { input: { ref: a.id, content: 'edited', tags: ['t'] } }, ctx());
    expect(await stored(knowledge, 'e:gql')).toMatchObject({ role: 'prompt.boot.source', content: 'edited' });
    // Naming the role it already has is no change of role.
    await M.updateNode(null, { input: { ref: a.id, role: 'prompt.boot.source', content: 'edited twice' } }, ctx());
    expect((await stored(knowledge, 'e:gql'))?.content).toBe('edited twice');

    await existing('e:mcp');
    expect(await mcpText('amalit_update_node', { urn: nodeUrn(knowledge, 'e:mcp'), content: 'edited' })).not.toMatch(/^ERROR/);
    expect(await stored(knowledge, 'e:mcp')).toMatchObject({ role: 'prompt.boot.source', content: 'edited' });

    await existing('e:parent');
    expect(await mcpText('amalit_create_parent_node', { urn: nodeUrn(knowledge, 'e:parent'), name: 'Section', description: 'resaved' })).not.toMatch(/^ERROR/);
    expect(await stored(knowledge, 'e:parent')).toMatchObject({ role: 'prompt.boot.source', content: 'resaved' });

    // A revision restore whose role is the row's own.
    const r = await existing('e:rev');
    await M.updateNode(null, { input: { ref: r.id, content: 'second' } }, ctx());
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: r.id } });
    await M.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx());
    expect(await stored(knowledge, 'e:rev')).toMatchObject({ role: 'prompt.boot.source', content: 'body of e:rev' });
  });

  it('a move inside its memory is admitted: GraphQL moveNode and MCP amalit_move_node', async () => {
    const a = await existing('w:gql');
    await M.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(knowledge, 'w:gql2') }, ctx());
    await existing('w:mcp');
    expect(await mcpText('amalit_move_node', { urn: nodeUrn(knowledge, 'w:mcp'), targetUrn: nodeUrn(knowledge, 'w:mcp2') })).not.toMatch(/^ERROR/);
    expect([(await stored(knowledge, 'w:gql2'))?.role, (await stored(knowledge, 'w:mcp2'))?.role]).toEqual(['prompt.boot.source', 'prompt.boot.source']);
  });

  it('an undelete as it was is admitted: GraphQL restoreNode, MCP amalit_restore_node, and a create over the tombstone that names no role', async () => {
    const gone = { deletedAt: new Date(), deletedBy: adminId };
    const a = await existing('u:gql', gone);
    await M.restoreNode(null, { nodeRef: a.id }, ctx());
    const b = await existing('u:mcp', gone);
    expect(await mcpText('amalit_restore_node', { nodeRef: b.id })).not.toMatch(/^ERROR/);
    await existing('u:create', gone);
    await M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'u:create', name: 'n', content: 'again' } }, ctx());
    await existing('u:mcpcreate', gone);
    expect(await mcpText('amalit_create_node', { urn: nodeUrn(knowledge, 'u:mcpcreate'), name: 'n', content: 'again' })).not.toMatch(/^ERROR/);
    for (const loc of ['u:gql', 'u:mcp', 'u:create', 'u:mcpcreate']) {
      expect([loc, await stored(knowledge, loc)]).toEqual([loc, expect.objectContaining({ role: 'prompt.boot.source', deletedAt: null })]);
    }
  });

  it('clearing the role is admitted: GraphQL updateNode and MCP amalit_update_node', async () => {
    const a = await existing('c:gql');
    await M.updateNode(null, { input: { ref: a.id, role: null } }, ctx());
    await existing('c:mcp');
    expect(await mcpText('amalit_update_node', { urn: nodeUrn(knowledge, 'c:mcp'), role: '' })).not.toMatch(/^ERROR/);
    expect([(await stored(knowledge, 'c:gql'))?.role, (await stored(knowledge, 'c:mcp'))?.role]).toEqual([null, null]);
  });

  it('a move into a system memory is admitted; a move into ANOTHER ordinary memory is refused, on both surfaces', async () => {
    const a = await existing('s:gql');
    await M.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(system, 's:gql') }, ctx());
    await existing('s:mcp');
    expect(await mcpText('amalit_move_node', { urn: nodeUrn(knowledge, 's:mcp'), targetUrn: nodeUrn(system, 's:mcp') })).not.toMatch(/^ERROR/);
    expect([(await stored(system, 's:gql'))?.role, (await stored(system, 's:mcp'))?.role]).toEqual(['prompt.boot.source', 'prompt.boot.source']);

    const b = await existing('o:gql');
    expect((await gqlRefusal(M.moveNode(null, { sourceRef: b.id, targetUrn: nodeUrn(otherKnowledge, 'o:gql') }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    await existing('o:mcp');
    expect(await mcpText('amalit_move_node', { urn: nodeUrn(knowledge, 'o:mcp'), targetUrn: nodeUrn(otherKnowledge, 'o:mcp') }))
      .toBe(`ERROR [instruction_not_in_system_memory] ${INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE}`);
    expect([(await stored(knowledge, 'o:gql'))?.role, (await stored(knowledge, 'o:mcp'))?.role]).toEqual(['prompt.boot.source', 'prompt.boot.source']);
  });

  it('a role changed in place to another bound role is refused: GraphQL updateNode, MCP amalit_update_node, a revision restore', async () => {
    const a = await existing('r:gql');
    expect((await gqlRefusal(M.updateNode(null, { input: { ref: a.id, role: 'prompt.boot.rule' } }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    await existing('r:mcp');
    expect(await mcpText('amalit_update_node', { urn: nodeUrn(knowledge, 'r:mcp'), role: 'prompt.boot.rule' }))
      .toBe(`ERROR [instruction_not_in_system_memory] ${INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE}`);
    // A revision captured with another bound role.
    const r = await existing('r:rev');
    await M.updateNode(null, { input: { ref: r.id, content: 'second' } }, ctx());
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: r.id } });
    await db.nodeRevision.update({ where: { id: rev.id }, data: { role: 'chatbot.prompt' } });
    expect((await gqlRefusal(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    for (const loc of ['r:gql', 'r:mcp', 'r:rev']) expect([loc, (await stored(knowledge, loc))?.role]).toEqual([loc, 'prompt.boot.source']);
  });

});

describe("#6153 an Agent's snapshot restore (restoreRevision): a node it makes anew is judged (LOCAL P2 on #6386)", () => {
  // The restore is its own door, apart from `restoreNodeRevision`: it rewrites an Agent's system memory from a saved
  // snapshot, and with no row at a snapshot address it creates one with the snapshot's role. A snapshot taken before
  // the rule can hold a made-up kind, so that create is a new write of the role and the rule is asked.
  const agentId = async () => (await db.agent.findFirstOrThrow({ where: { systemMemoryId: system.id } })).id;
  const save = async () => M.createRevision({}, { agentRef: await agentId() }, ctx()) as Promise<{ revisionLoc: string }>;
  const restore = async (revisionLoc: string) => gqlAnswer(M.restoreRevision({}, { agentRef: await agentId(), revisionLoc }, ctx()));
  const revisions = () => db.node.count({ where: { memoryId: system.id, loc: { startsWith: 'revisions:rev-' } } });
  const rows = (loc: string) => db.node.findMany({ where: { memoryId: system.id, loc } });
  /** A saved revision whose snapshot holds exactly `nodes`, as a snapshot published before the rule (or the rename) would. */
  async function savedWith(nodes: Array<Record<string, unknown>>) {
    const rev = await save();
    const row = await stored(system, rev.revisionLoc);
    const data = row!.data as { snapshot: { nodes: unknown[]; edges: unknown[] } };
    await db.node.update({ where: { id: row!.id }, data: { data: { ...data, snapshot: { ...data.snapshot, nodes, edges: [] } } as never } });
    return rev.revisionLoc;
  }

  it('a made-up kind at an address the node has since left is refused, and nothing is written (the review\'s reproduction)', async () => {
    const made = await seed(system, 's:made-up', { role: 'prompt.other', nodeType: 'system' }); // state from before the rule
    const rev = await save();
    await M.moveNode(null, { sourceRef: made.id, targetUrn: nodeUrn(system, 's:moved') }, ctx()); // the real door; admitted (same memory, same role)
    expect(await rows('s:made-up')).toEqual([]);
    const before = await revisions();
    expect(await restore(rev.revisionLoc)).toBe('INSTRUCTION_ROLE_INVALID');
    // Rolled back whole: no node at the old address, the moved row live as it was, and no auto-save revision.
    expect(await rows('s:made-up')).toEqual([]);
    expect(await stored(system, 's:moved')).toMatchObject({ id: made.id, role: 'prompt.other', deletedAt: null });
    expect(await revisions()).toBe(before);
  });

  it('a legacy spelling that reads as an unknown kind (boot-prompt.worker) is refused the same way; one that reads as a source is made', async () => {
    const legacy = await savedWith([{ loc: 's:legacy', name: 'legacy', nodeType: 'info', role: 'boot-prompt.worker', content: 'x' }]);
    expect(await restore(legacy)).toBe('INSTRUCTION_ROLE_INVALID');
    expect(await rows('s:legacy')).toEqual([]);
    const source = await savedWith([{ loc: 's:legacy', name: 'legacy', nodeType: 'info', role: 'boot-prompt', content: 'x' }]);
    expect(await restore(source)).toBe('ADMITTED');
    expect(await stored(system, 's:legacy')).toMatchObject({ role: BOOT_PROMPT_SOURCE_ROLE, nodeType: 'system', deletedAt: null });
  });

  it('a known kind, an ordinary role and no role are made anew as before', async () => {
    const rev = await savedWith([
      { loc: 's:known', name: 'known', nodeType: 'system', role: 'chatbot.prompt', content: 'k' },
      { loc: 's:ordinary', name: 'ordinary', nodeType: 'info', role: 'note.kind', content: 'o' },
      { loc: 's:plain', name: 'plain', nodeType: 'info', content: 'p' },
    ]);
    expect(await restore(rev)).toBe('ADMITTED');
    expect([(await stored(system, 's:known'))?.role, (await stored(system, 's:ordinary'))?.role, (await stored(system, 's:plain'))?.role])
      .toEqual(['chatbot.prompt', 'note.kind', null]);
  });

  it('the existing-row promise holds: over a live row or a tombstone of the made-up kind the restore is admitted and the row keeps its role', async () => {
    const live = await seed(system, 's:live', { role: 'prompt.other', nodeType: 'system' });
    const tomb = await seed(system, 's:tomb', { role: 'prompt.other', nodeType: 'system' });
    const rev = await save();
    await db.node.update({ where: { id: live.id }, data: { content: 'edited since' } });
    await db.node.update({ where: { id: tomb.id }, data: { deletedAt: new Date() } });
    expect(await restore(rev.revisionLoc)).toBe('ADMITTED');
    expect(await stored(system, 's:live')).toMatchObject({ id: live.id, role: 'prompt.other', content: 'body of s:live', deletedAt: null });
    expect(await stored(system, 's:tomb')).toMatchObject({ id: tomb.id, role: 'prompt.other', deletedAt: null });
  });
});

describe('#6153 a caller the write gate refuses gets the write gate\'s answer, never this one', () => {
  it('a stranger and a reader: GraphQL and MCP answer as before, for a write the placement rule would refuse', async () => {
    const stranger = (await db.user.create({ data: { id: generateId(), githubId: 615362, githubUsername: 'ip-stranger', handle: 'ip-stranger', roles: [] } })).id;
    const reader = (await db.user.create({ data: { id: generateId(), githubId: 615363, githubUsername: 'ip-reader', handle: 'ip-reader', roles: [] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: reader, role: 'READER' } });
    const plain = await seed(knowledge, 'g:plain');
    const seen: Record<string, unknown> = {};
    for (const [name, who] of [['stranger', stranger], ['reader', reader]] as const) {
      const as = { db, userId: who, roles: [], clientId: `user:${who}` } as unknown as Context;
      seen[`${name} createNode`] = (await gqlRefusal(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'g:new', name: 'n', role: 'prompt.other' } }, as))).code;
      seen[`${name} updateNode`] = (await gqlRefusal(M.updateNode(null, { input: { ref: plain.id, role: 'prompt.other' } }, as))).code;
      const text = await createTestableMcpServer({ workerCredential: null, userId: who, roles: [], clientId: `user:${who}` })
        .callToolText('amalit_create_node', { urn: nodeUrn(knowledge, 'g:mcp'), name: 'n', content: 'x', role: 'prompt.other' });
      expect(text).not.toContain('instruction_');
      expect(text).toMatch(/not found|denied|access/i);
    }
    expect(seen).toEqual({
      'stranger createNode': 'MemoryNotFoundError', 'stranger updateNode': 'NODE_NOT_FOUND',
      'reader createNode': 'FORBIDDEN', 'reader updateNode': 'FORBIDDEN',
    });
    expect(await db.node.count({ where: { memoryId: knowledge.id, loc: { in: ['g:new', 'g:mcp'] } } })).toBe(0);
  });
});

describe('#6153 the rule is core\'s own: a server composed without platform refuses the same way', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it('with the memory-only fillers and no node family, the doors still refuse, and still admit an ordinary role', async () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'memory-only', memoryOnlyAccessRules);
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    expect(await gqlRefusal(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'mo:a', name: 'n', role: 'prompt.boot.source' } }, ctx())))
      .toEqual({ code: 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', message: INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE });
    expect(await gqlRefusal(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'mo:b', name: 'n', role: 'prompt.other' } }, ctx())))
      .toEqual({ code: 'INSTRUCTION_ROLE_INVALID', message: INSTRUCTION_ROLE_INVALID_MESSAGE });
    const plain = await seed(knowledge, 'mo:plain');
    expect((await gqlRefusal(M.updateNode(null, { input: { ref: plain.id, role: 'chatbot.prompt' } }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    expect(await db.node.count({ where: { memoryId: knowledge.id, loc: { in: ['mo:a', 'mo:b'] } } })).toBe(0);
    expect((await stored(knowledge, 'mo:plain'))?.role).toBeNull();
    // The rule did not come from the boot family: a plain `prompt` is refused too, and nothing else refuses here.
    expect((await gqlRefusal(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'mo:c', name: 'n', role: 'prompt' } }, ctx()))).code).toBe('INSTRUCTION_NOT_IN_SYSTEM_MEMORY');
    expect((await gqlRefusal(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'mo:d', name: 'n', role: 'note' } }, ctx()))).code).toBe('ADMITTED');
  });
});

describe('#6153 the boot role names are defined once, in core', () => {
  it('platform re-exports the same four values', () => {
    expect([bootPrompt.BOOT_PROMPT_ROLE, bootPrompt.BOOT_PROMPT_COMPILED_ROLE, bootPrompt.BOOT_PROMPT_SOURCE_ROLE, bootPrompt.BOOT_PROMPT_RULE_ROLE])
      .toEqual([BOOT_PROMPT_ROLE, BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_SOURCE_ROLE, BOOT_PROMPT_RULE_ROLE]);
    expect([BOOT_PROMPT_ROLE, BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_SOURCE_ROLE, BOOT_PROMPT_RULE_ROLE])
      .toEqual(['prompt.boot', 'prompt.boot.compiled', 'prompt.boot.source', 'prompt.boot.rule']);
  });
});
