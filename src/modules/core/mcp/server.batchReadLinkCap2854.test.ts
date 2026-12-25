/**
 * hadron-server#2854 (cor:api:040:02, :01) — MCP amalit_get_nodes shares nodeBatch's link cap.
 *
 * The links one batch result shows share ONE cap, BATCH_READ_MAX_EDGES, on both transports. Over it the MCP tool
 * refuses (isError, no node returned) before any body is hydrated; at it, the answer is unchanged. Links the caller
 * could not be shown are not counted, so the refusal reveals none (cor:api:140:03).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { BATCH_READ_MAX_EDGES } from '../lib/batchRead.js';


const schema = buildSchema(typeDefs);
let adminId: string;
let memoryId: string;
let hiddenMemoryId: string;
const urn = (loc: string) => `cap-org::capmem::${loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cap-org', urn: 'cap-org' } });
  const admin = await db.user.create({ data: { githubId: 2854, githubUsername: 'cap-admin', roles: ['ADMIN'] } });
  const other = await db.user.create({ data: { githubId: 2855, githubUsername: 'cap-other', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: other.id, role: 'ADMIN' } });
  adminId = admin.id;
  const ctx = (id: string, roles: Context['roles']) => ({ db, roles, userId: id }) as Context;
  const mem = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'capmem' }, ctx(admin.id, ['ADMIN']));
  // A personal memory of another user: an ADMIN does not read it.
  const hidden = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'caphidden', memoryClass: 'personal' }, ctx(other.id, ['READER']));
  memoryId = mem.id;
  hiddenMemoryId = hidden.id;
});

const auth = (): AuthContext => ({ workerCredential: null, userId: adminId, roles: ['ADMIN'], clientId: `user:${adminId}` });
const mcp = (refs: string[]) => createTestableMcpServer(auth()).callToolText('amalit_get_nodes', { refs });
type ToolResult = { isError?: boolean; content: Array<{ text?: string }> };
const mcpRaw = (refs: string[]) =>
  createTestableMcpServer(auth()).callTool('amalit_get_nodes', { refs }) as Promise<ToolResult>;

async function node(loc: string, inMemory = memoryId) {
  return db.node.create({ data: { id: generateId(), memoryId: inMemory, loc, name: `N ${loc}` } });
}
/** `count` links from `from` to `to`, stored in the source's memory. */
async function links(from: { id: string; memoryId: string }, to: { id: string }, count: number, tag: string) {
  await db.edge.createMany({ data: Array.from({ length: count }, (_, i) =>
    ({ id: generateId(), loc: `${from.id}:${tag}-${i}`, name: `${tag}-${i}`, memoryId: from.memoryId, sourceId: from.id, targetId: to.id })) as never });
}
async function graphqlBatch(locs: string[]) {
  const source = `{ nodeBatch(refs: [${locs.map((l) => `"${urn(l)}"`).join(',')}]) { nodes { id outgoingEdges { id } incomingEdges { id } } } }`;
  return graphql({
    schema, source, contextValue: { db, roles: ['ADMIN'], userId: adminId } as Context,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const fn = fields?.[info.fieldName];
      return typeof fn === 'function' ? fn(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
}

describe('amalit_get_nodes — link cap (#2854)', () => {
  it('refuses one node with cap+1 links: isError, names the cap, points to the paged read, returns no node', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, BATCH_READ_MAX_EDGES + 1, 'l');
    const res = await mcpRaw([urn('a')]);
    expect(res.isError).toBe(true);
    const text = res.content.map((c: { text?: string }) => c.text ?? '').join('');
    expect(text).toContain('[bad_user_input]');
    expect(text).toContain(String(BATCH_READ_MAX_EDGES));
    expect(text).toContain('amalit_get_node');
    expect(text).toContain('amalit edge');
    expect(text).not.toContain('Batch read');
    expect(text).not.toContain('N a');
  });

  it('the cap is per result, not per node: two nodes of 1,001 links each are refused', async () => {
    const a = await node('a'); const b = await node('b'); const t = await node('t');
    await links(a, t, 1001, 'l'); await links(b, t, 1001, 'l');
    const res = await mcpRaw([urn('a'), urn('b')]);
    expect(res.isError).toBe(true);
    // Each alone is answered.
    expect(await mcp([urn('a')])).toContain('returned 1 node(s)');
  });

  it('exactly the cap is answered in full, and in the shape a single read gives', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, BATCH_READ_MAX_EDGES, 'l');
    const out = await mcp([urn('a')]);
    expect(out).toContain('returned 1 node(s)');
    expect(out).toContain('l-0');
    expect(out).toContain(`l-${BATCH_READ_MAX_EDGES - 1}`);
    const single = await createTestableMcpServer(auth()).callToolText('amalit_get_node', { urn: urn('a'), contentScope: 'content' });
    expect(out).toContain(single);
  });

  it('counts incoming and outgoing links together', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, 1000, 'o'); await links(t, a, 1001, 'i');
    expect((await mcpRaw([urn('a')])).isError).toBe(true);
  });

  it('does not count links the caller cannot be shown, and reveals none in a refusal', async () => {
    const a = await node('a'); const hidden = await node('h', hiddenMemoryId);
    await links(a, hidden, 50, 'hid');
    await links(a, await node('t'), BATCH_READ_MAX_EDGES - 10, 'vis');
    const out = await mcp([urn('a')]);
    expect(out).toContain('returned 1 node(s)');
    expect(out).not.toContain('hid-0');
    // One more shown link tips it over; the refusal says nothing of the 50 hidden ones.
    await links(a, await node('t2'), 11, 'more');
    const res = await mcpRaw([urn('a')]);
    expect(res.isError).toBe(true);
    const text = res.content.map((c: { text?: string }) => c.text ?? '').join('');
    expect(text).not.toContain('hid-');
    expect(text).not.toContain('2051'); // the stored total, hidden links included
    expect(text).not.toContain('2001'); // the shown total
  });

  it('a node with 1,990 readable links and 50 to an unreadable memory is answered in full', async () => {
    const a = await node('a'); const hidden = await node('h', hiddenMemoryId);
    await links(a, hidden, 50, 'hid');
    await links(a, await node('t'), 1990, 'vis');
    expect(await mcp([urn('a')])).toContain('returned 1 node(s)');
  });

  it('does no body work for an over-cap call', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, BATCH_READ_MAX_EDGES + 1, 'l');
    const spy = vi.spyOn(db.nodeContentValidationReport, 'findMany');
    try {
      expect((await mcpRaw([urn('a')])).isError).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('parity with nodeBatch on one fixture: both answer at the cap, both refuse above it', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, BATCH_READ_MAX_EDGES, 'l');
    expect((await graphqlBatch(['a'])).errors).toBeUndefined();
    expect((await mcpRaw([urn('a')])).isError).toBeFalsy();
    await links(a, t, 1, 'extra');
    expect((await graphqlBatch(['a'])).errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect((await mcpRaw([urn('a')])).isError).toBe(true);
  });

  const shown = (out: string, tag: string) => out.split(`${tag}-`).length - 1;

  it('count = rendered links: stored, outgoing and incoming together, and the answer shows exactly that many', async () => {
    const a = await node('a'); const t = await node('t');
    await links(a, t, 7, 'out'); await links(t, a, 5, 'inc');
    const out = await mcp([urn('a')]);
    expect(shown(out, 'out')).toBe(7);
    expect(shown(out, 'inc')).toBe(5);
    // The cap judges that same total: 12 shown, so a cap-sized remainder tips it over.
    await links(a, t, BATCH_READ_MAX_EDGES - 12 + 1, 'rest');
    expect((await mcpRaw([urn('a')])).isError).toBe(true);
  });

  it('the memoryUrn + locPrefix form is held to the same cap', async () => {
    const a = await node('pre:a'); const t = await node('t');
    await links(a, t, BATCH_READ_MAX_EDGES + 1, 'l');
    const memUrn = (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true } })).urn;
    const res = await createTestableMcpServer(auth()).callTool('amalit_get_nodes', { memoryUrn: `hrn:mem:${memUrn}`, locPrefix: 'pre:' }) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content.map((c) => c.text ?? '').join('')).toContain('[bad_user_input]');
  });

  it('a link stored in a memory the caller cannot read, pointing at a readable node, is not counted and not shown', async () => {
    const a = await node('a'); const hidden = await node('h', hiddenMemoryId);
    await links(hidden, a, 50, 'rev'); // stored in the unreadable memory, incoming to a
    await links(a, await node('t'), BATCH_READ_MAX_EDGES - 10, 'vis');
    const out = await mcp([urn('a')]);
    expect(out).toContain('returned 1 node(s)');
    expect(shown(out, 'rev')).toBe(0);
    await links(a, await node('t2'), 11, 'more');
    const res = await mcpRaw([urn('a')]);
    expect(res.isError).toBe(true);
    expect(res.content.map((c) => c.text ?? '').join('')).not.toContain('rev-');
  });
});
