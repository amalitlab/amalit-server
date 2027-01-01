/**
 * hadron-internal#48, MCP side (cor:api:140:03): the MCP twin of the GraphQL node resolver, `resolveNodeRefForAuth`, returns a unique node
 * in a memory the caller cannot read, so each MCP surface that uses it judges the resolved node itself. These pins drive the surfaces that
 * do and require an unreadable node to answer exactly as a missing one: `amalit_get_node` and the inline `edges` target of
 * `amalit_update_node` (a target the caller cannot read is "Edge target not found", the same text a missing target gives, and no edge is written).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

vi.setConfig({ testTimeout: 120_000 });

let auth: AuthContext;
let hiddenId: string;
let hiddenUrn: string;
let missingUrn: string;
let sourceUrn: string;
let sourceId: string;

const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(auth).callToolText(tool, args);

beforeEach(async () => {
  await cleanDb(db);
  const orgA = await db.organization.create({ data: { id: generateId(), name: 'm48-a', urn: `m48-a-${generateId().slice(-6)}` } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'm48-b', urn: `m48-b-${generateId().slice(-6)}` } });
  const me = await db.user.create({ data: { githubId: 48101, githubUsername: 'm48-me', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgA.id, userId: me.id, role: 'OWNER' } });
  const memA = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:a`, name: 'a', class: 'knowledge' } });
  const memB = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b`, name: 'b', class: 'knowledge' } });
  const mk = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'body48' } as never });
  const source = await mk(memA.id, 'src');
  sourceId = source.id;
  sourceUrn = emitNodeUrnV2(memA.urn, 'src');
  const hidden = await mk(memB.id, 'secret');
  hiddenId = hidden.id;
  hiddenUrn = emitNodeUrnV2(memB.urn, 'secret');
  missingUrn = emitNodeUrnV2(memB.urn, 'never-existed');
  auth = { userId: me.id, roles: ['READER'], clientId: `user:${me.id}` } as unknown as AuthContext;
});

const norm = (text: string, ...refs: string[]) => refs.reduce((t, r) => t.replaceAll(r, 'REF'), text);

describe('#48 MCP: an unreadable node answers as a missing one', () => {
  it('amalit_get_node: the unreadable node\'s answer equals a missing node\'s, by URN and by id', async () => {
    const missing = norm(await call('amalit_get_node', { urn: missingUrn }), missingUrn);
    expect(missing).not.toContain('body48');
    expect(norm(await call('amalit_get_node', { urn: hiddenUrn }), hiddenUrn)).toBe(missing);
    const byId = await call('amalit_get_node', { urn: hiddenId });
    expect(byId).not.toContain('body48');
    const missingId = generateId();
    expect(norm(byId, hiddenId)).toBe(norm(await call('amalit_get_node', { urn: missingId }), missingId));
  });

  it('amalit_get_node: a node the caller reads is served by URN (the control for the pin above); an id is refused by its shape alone', async () => {
    expect(await call('amalit_get_node', { urn: sourceUrn })).toContain('body48');
    // The tool takes a URN only, so the by-id comparison above meets the shape refusal before any lookup, for a readable node too.
    expect(norm(await call('amalit_get_node', { urn: sourceId }), sourceId)).toBe(norm(await call('amalit_get_node', { urn: hiddenId }), hiddenId));
  });

  it('amalit_update_node inline edges: an unreadable target gives "Edge target not found", as a missing one does, and writes no edge', async () => {
    const run = (targetUrn: string) => call('amalit_update_node', { urn: sourceUrn, content: 'x48', edges: [{ targetUrn, name: 'relates_to' }] });
    const missing = await run(missingUrn);
    expect(missing).toContain('Edge target not found');
    for (const ref of [hiddenUrn, hiddenId]) {
      expect(norm(await run(ref), ref, missingUrn)).toBe(norm(missing, missingUrn));
    }
    expect(await db.edge.count({ where: { sourceId, targetId: hiddenId } })).toBe(0);
  });
});
