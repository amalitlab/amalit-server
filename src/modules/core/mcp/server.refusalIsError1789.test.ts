/**
 * #1789 acceptance 2 (Vera): every MCP refusal or fault is `isError: true`, never a success-shaped text result.
 * Controls: the refusal keeps its text; a fault is the generic envelope; a success is not flagged.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { generateId } from '../../../shared/lib/id.js';

let userId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), urn: 'refusal1789.example', name: 'Refusal' } });
  const user = await db.user.create({ data: { githubId: 178901, githubUsername: 'refusal1789', roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  await db.memory.create({ data: { id: generateId(), urn: 'refusal1789.example:mem', name: 'mem', class: 'knowledge', organizationId: org.id } });
});
afterEach(() => vi.restoreAllMocks());

const server = () => createTestableMcpServer({ workerCredential: null, userId, roles: ['READER'] });
/** callTool's declared type omits isError; the field is on the wire. */
const call = async (tool: string, args: Record<string, unknown>) => (await server().callTool(tool, args)) as { isError?: boolean; content: { text: string }[] };

describe('MCP refusals are failed calls (#1789)', () => {
  it('a memory that does not exist: the refusal text is kept and isError is set', async () => {
    const result = await call('amalit_create_node', { urn: 'hrn:node:refusal1789.example:nosuchmemory:x', name: 'X', content: 'c' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not found/i);
  });

  it('a node that does not exist', async () => {
    const result = await call('amalit_get_node', { urn: 'hrn:node:refusal1789.example:mem:absent' });
    expect(result.isError).toBe(true);
  });

  it('an unauthenticated or impersonated caller is refused with isError', async () => {
    const impersonated = (await createTestableMcpServer({ userId, roles: ['READER'], impersonation: { orgId: 'org-1789' } } as never)
      .callTool('amalit_set_active_scope', { clear: true })) as { isError?: boolean; content: { text: string }[] };
    expect(impersonated.isError).toBe(true);
    expect(impersonated.content[0].text).toMatch(/impersonation/i);
    const anonymous = (await createTestableMcpServer({ appId: 'app-1789', roles: [] } as never)
      .callTool('amalit_set_active_scope', { clear: true })) as { isError?: boolean; content: { text: string }[] };
    expect(anonymous.isError).toBe(true);
    expect(anonymous.content[0].text).toMatch(/Not authenticated/);
  });

  it('an invalid move_node destination keeps its loc message (a refusal, not a fault)', async () => {
    await call('amalit_create_node', { urn: 'hrn:node:refusal1789.example:mem:src', name: 'Src', content: 'c' });
    const result = await call('amalit_move_node', { urn: 'hrn:node:refusal1789.example:mem:src', targetUrn: 'hrn:node:refusal1789.example:mem:bad loc!' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/toLoc is not a valid loc/);
    expect(result.content[0].text).not.toMatch(/Request id/i);
  });

  it('control: a success is not flagged', async () => {
    const created = await call('amalit_create_node', { urn: 'hrn:node:refusal1789.example:mem:fine', name: 'Fine', content: 'c' });
    expect(created.isError).toBeUndefined();
    const read = await call('amalit_get_node', { urn: 'hrn:node:refusal1789.example:mem:fine' });
    expect(read.isError).toBeUndefined();
  });
});

describe('#4461 loc write refusals', () => {
  const longLoc = Array.from({ length: 9 }, () => 'a'.repeat(60)).join(':');
  const tools = ['amalit_create_parent_node', 'amalit_create_node', 'amalit_create_task', 'amalit_update_task', 'amalit_create_review', 'amalit_update_review', 'amalit_move_node', 'amalit_create_edge'] as const;
  // amalit-server#8911: a derived loc is carried, as on GraphQL createEdge (it was refused here before); a loc the caller
  // SUPPLIES that is not valid is still refused, without echoing it.
  it('carries a derived loc from a legacy endpoint, refuses an invalid authored loc without echo, and accepts a valid one', async () => {
    const memory = await db.memory.findUniqueOrThrow({ where: { urn: 'refusal1789.example:mem' } });
    const source = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'private_marker$legacy', name: 'Source' } });
    const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'target', name: 'Target' } });
    const args = { sourceUrn: source.id, targetUrn: target.id, name: 'edge' };
    const before = await db.edge.count();
    const refused = await call('amalit_create_edge', { ...args, loc: 'authored$marker' });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).not.toContain('authored$marker');
    expect(await db.edge.count()).toBe(before);
    const derived = await call('amalit_create_edge', args);
    expect(derived.isError, JSON.stringify(derived)).toBeUndefined();
    expect(await db.edge.findFirst({ where: { sourceId: source.id, targetId: target.id } })).toMatchObject({ locAuthored: false });
    const created = await call('amalit_create_edge', { ...args, name: 'other', loc: 'authored:valid' });
    expect(created.isError, JSON.stringify(created)).toBeUndefined();
    expect(await db.edge.findFirst({ where: { memoryId: memory.id, sourceId: source.id, targetId: target.id, loc: 'authored:valid' } })).toMatchObject({ locAuthored: true });
  });
  it.each([undefined, ''])('derives an edge loc over 512 when optional loc is %s', async (loc) => {
    const memory = await db.memory.findUniqueOrThrow({ where: { urn: 'refusal1789.example:mem' } });
    const sourceLoc = Array.from({ length: 5 }, (_, i) => `s${i}` + 'x'.repeat(50)).join(':');
    const targetLoc = Array.from({ length: 5 }, (_, i) => `t${i}` + 'x'.repeat(50)).join(':');
    const source = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: sourceLoc, name: 'Source' } });
    const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: targetLoc, name: 'Target' } });
    const result = await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: target.id, name: 'edge', ...(loc === undefined ? {} : { loc }) });
    expect(result.isError, JSON.stringify(result)).toBeUndefined();
    const edge = await db.edge.findFirstOrThrow({ where: { sourceId: source.id, targetId: target.id } });
    expect(edge.loc.length).toBeGreaterThan(512);
    expect(edge.locAuthored).toBe(false);
  });
  it.each(['urn:node:refusal1789.example::mem::', 'urn:node:refusal1789.example::app::agent::mem::'])(
    'reports an empty loc for a legacy qualified memory address', async (urn) => {
      const result = await call('amalit_create_node', { urn, name: 'Test' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('loc is not a valid loc: it cannot be empty.');
    },
  );
  it.each(tools.flatMap(tool => (tool === 'amalit_create_edge' ? ['too-long', 'invalid-charset'] : ['too-long', 'invalid-charset', 'empty']).map(reason => [tool, reason] as const)))(
    '%s refuses %s without echo or writes', async (tool, reason) => {
      const marker = `secret_${tool}_4461`;
      const bad = reason === 'too-long' ? longLoc : reason === 'empty' ? '' : `${marker}$bad`;
      const memory = await db.memory.findUniqueOrThrow({ where: { urn: 'refusal1789.example:mem' } });
      const source = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'source', name: 'Source' } });
      const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'target', name: 'Target' } });
      const prefix = 'hrn:node:refusal1789.example:mem:';
      const args: Record<string, unknown> = tool === 'amalit_move_node'
        ? { urn: `${prefix}source`, targetUrn: `${prefix}${bad}` }
        : tool === 'amalit_create_edge'
          ? { sourceUrn: `${prefix}source`, targetUrn: `${prefix}target`, name: 'edge', loc: bad }
          : { urn: `${prefix}${bad}`, name: 'Test', content: 'Test' };
      const before = [await db.node.count(), await db.edge.count(), await db.pendingEdge.count()];
      const beforeNodes = await db.node.findMany({ orderBy: { id: 'asc' } });
      const result = await call(tool, args);
      const text = JSON.stringify(result);
      expect(result.isError).toBe(true);
      expect(text).toContain(tool === 'amalit_move_node' ? 'toLoc' : 'loc');
      expect(text).toMatch(reason === 'too-long' ? /512/ : reason === 'empty' ? /empty/i : /segments? must use/i);
      if (bad) expect(text).not.toContain(bad);
      expect(text).not.toContain(marker);
      expect([await db.node.count(), await db.edge.count(), await db.pendingEdge.count()]).toEqual(before);
      expect(await db.node.findMany({ orderBy: { id: 'asc' } })).toEqual(beforeNodes);
      expect(await db.node.findUnique({ where: { id: source.id } })).not.toBeNull();
      expect(await db.node.findUnique({ where: { id: target.id } })).not.toBeNull();
    },
  );
});
