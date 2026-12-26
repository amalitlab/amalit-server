/**
 * hadron-internal#250 item 3: what a real request charges, per URN text it supplies, on the real resolvers (measured 2026-12-25).
 *
 * The count follows what the server reads, not only what the client sent: a resolver that parses one ref and then runs the
 * result through a second reader charges the text again. Measured margins, charged / supplied, on the first run of this test:
 * `memory(ref)` 2.7-3.0x, `node(ref)` 5.7-7.0x (the long form is the worst), `amalit_get_node` 3.7-5.0x, `amalit_find_nodes` 2.7x,
 * `amalit_run_task` 2.4x. The margin is recorded, not removed: the budget sits at megabytes (8 MiB against a 20 KB longest valid
 * URN), so a factor below ten leaves two orders of magnitude over any real request, and charging request input only would need
 * every reader to know which text came from the client. The ceiling below is the pin: a change that makes a resolver read a ref
 * more often than this fails here and gets looked at.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { withUrnTextBudget, urnTextUsed } from '../../shared/lib/urnTextBudget.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

/** Charged text may be at most this many times the text supplied. Measured worst: 7.03 (node(ref), a long node URN). */
const CEILING = 8;

let user: { id: string };
let memUrn: string;
let nodeUrn: string;
let ctx: Context;
let auth: AuthContext;

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { githubId: 250250, githubUsername: 'm250', handle: 'm250', roles: ['ADMIN'] } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'm250-org', urn: 'm250-org.example' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  ctx = { workerCredential: null, db, roles: ['ADMIN'], userId: user.id } as Context;
  auth = { workerCredential: null, userId: user.id, roles: ['ADMIN'], clientId: `user:${user.id}` } as AuthContext;
  const made = (await (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<{ id: string }>>).createMemory!({}, { orgRef: org.id, name: 'M' }, ctx));
  const mem = await db.memory.findUniqueOrThrow({ where: { id: made.id }, select: { id: true, urn: true } });
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'a:b', name: 'B', nodeType: 'task', content: 'x', tags: [] } });
  memUrn = `hrn:mem:${mem.urn}`;
  nodeUrn = `hrn:node:${mem.urn}:a:b`;
});

async function charged(fn: () => Promise<unknown>): Promise<number> {
  let used = -1;
  await withUrnTextBudget(1e9, async () => {
    try { await fn(); } catch { /* the answer is not the point; the charge is */ }
    used = urnTextUsed() ?? -1;
  });
  return used;
}

describe('what a request charges per ref it supplies (#250 item 3)', () => {
  const q = resolvers.Query as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const longNode = (): string => `${nodeUrn}:${'z'.repeat(5000)}`;
  const cases: Array<[string, () => string, (ref: string) => Promise<unknown>]> = [
    ['GraphQL memory(ref), a memory URN', () => memUrn, (ref) => q.memory!({}, { ref }, ctx)],
    ['GraphQL node(ref), a node URN', () => nodeUrn, (ref) => q.node!({}, { ref }, ctx)],
    ['GraphQL node(ref), a 5 KB node URN', longNode, (ref) => q.node!({}, { ref }, ctx)],
    ['MCP amalit_get_node', () => nodeUrn, (urn) => createTestableMcpServer(auth).callToolText('amalit_get_node', { urn })],
    ['MCP amalit_get_node, a 5 KB node URN', longNode, (urn) => createTestableMcpServer(auth).callToolText('amalit_get_node', { urn })],
    ['MCP amalit_find_nodes memoryUrn', () => memUrn, (memoryUrn) => createTestableMcpServer(auth).callToolText('amalit_find_nodes', { query: '*', memoryUrn })],
    ['MCP amalit_run_task memory hint', () => memUrn, (memory) => createTestableMcpServer(auth).callToolText('amalit_run_task', { task: 'x', memory })],
  ];
  for (const [label, ref, call] of cases) {
    it(`${label}: charges at least what it reads and at most ${CEILING}x`, async () => {
      const text = ref();
      const used = await charged(() => call(text));
      expect(used).toBeGreaterThanOrEqual(text.length);
      expect(used / text.length).toBeLessThanOrEqual(CEILING);
    });
  }
});
