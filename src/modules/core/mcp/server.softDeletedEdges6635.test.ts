/**
 * hadron-server#6635 (cor:dmo:010:04): the MCP node reads print, and a move counts, no edge whose own row is soft-deleted.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/memoryOnly/testable.js';

let userId: string, mem: string;
const urn = (loc: string) => `hrn:node:sd6635m:m:${loc}`;
const call = (name: string, args: Record<string, unknown>): Promise<string> =>
  createTestableMcpServer({ workerCredential: null, userId, roles: [], clientId: `user:${userId}` }).callToolText(name, args);

beforeEach(async () => {
  await cleanDb(db);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'sd6635m', urn: 'sd6635m' } })).id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'sd6635m-u', email: 'sd6635m-u@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  mem = (await db.memory.create({ data: { id: generateId(), name: 'm', urn: 'sd6635m:m', class: 'knowledge', organizationId: orgId, vectorIndexEnabled: false } })).id;
  const node = async (loc: string, extra: Record<string, unknown> = {}) =>
    (await db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, ...extra } })).id;
  await node('p');
  const near = await node('p:near', { seq: 1, content: 'nearprobe' });
  const far = await node('far');
  const edge = (name: string, sourceId: string, targetId: string, deletedAt: Date | null) =>
    db.edge.create({ data: { id: generateId(), loc: `e:${name}`, name, memoryId: mem, sourceId, targetId, deletedAt } as never });
  await edge('live-out', near, far, null);
  await edge('live-in', far, near, null);
  await edge('dead-out', near, far, new Date());
  await edge('dead-in', far, near, new Date());
});

it.each([
  ['amalit_get_node', { urn: urn('p:near') }, ['live-out', 'live-in']],
  ['amalit_get_nodes', { refs: [urn('p:near')] }, ['live-out', 'live-in']],
  // These two print outgoing edges only.
  ['amalit_get_next_node', { parent: urn('p') }, ['live-out']],
  ['amalit_find_nodes', { query: 'nearprobe', brief: true, memoryUrn: 'hrn:mem:sd6635m:m' }, ['live-out']],
] as const)('#6635 %s prints live edges only', async (tool, args, live) => {
  const text = await call(tool, args);
  for (const name of live) expect(text).toContain(name);
  expect(text).not.toContain('dead-');
});

it('#6635 amalit_move_node counts live edges only', async () => {
  expect(await call('amalit_move_node', { urn: urn('p:near'), targetUrn: urn('p:moved') })).toContain('Edges: 1 outgoing, 1 incoming.');
});
