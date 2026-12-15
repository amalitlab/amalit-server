/**
 * #2808 R2 (Refs #1789): an MCP refusal is a tool failure, so it sets `isError: true`; its text is unchanged.
 *
 * One pin per site the spec FIT on #2808 lists (it replaces the issue body's list), each asked through the real tool:
 *   - `Edge target:` on hadron_create_node `edges`, hadron_update_node `edges` and hadron_update_node `addEdges`;
 *   - `"name" is required` on a governed create door (hadron_create_task);
 *   - the writer-level refusal of hadron_delete_node (cor:acl:130:07);
 *   - `CrossMemoryMoveUnsupportedError` of hadron_move_node;
 *   - `[comment_not_found]` of hadron_get_comment and `[signing_request_not_found]` of hadron_get_signing_request.
 * The move door's `SubtreeMoveSchemaViolationError` shares its branch with the cross-memory refusal: one pin holds both.
 * The FIT's `Worker not found` site in hadron_change_worker_agent is fixed too, but has no pin: #3082 registers that tool
 * through `offTeamTool`, so it is unknown on the wire, and its ruling R4 allows no test-only path back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';

vi.mock('../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

type Result = { content: Array<{ type: string; text: string }>; isError?: boolean };

let adminId: string;
let contribId: string;
let memoryUrn: string;
let memoryId: string;
let otherUrn: string;

const call = async (userId: string, tool: string, args: Record<string, unknown>) => {
  const server = createTestableMcpServer({ userId, roles: [], clientId: `user:${userId}` });
  const r = await server.callTool(tool, args) as Result;
  return { isError: r.isError === true, text: r.content.map((c) => c.text).join('\n') };
};
const node = (loc: string, extra: Record<string, unknown> = {}, memId = memoryId) =>
  db.node.create({ data: { id: generateId(), memoryId: memId, loc, name: loc, content: 'body', ...extra } as never });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'r2808-org', urn: 'r2808-org' } });
  const admin = await db.user.create({ data: { githubId: 280800, githubUsername: 'r2808-admin', handle: 'r2808-admin' } });
  const contrib = await db.user.create({ data: { githubId: 280801, githubUsername: 'r2808-contrib', handle: 'r2808-contrib' } });
  adminId = admin.id;
  contribId = contrib.id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: contrib.id, role: 'CONTRIBUTOR' },
  ] });
  memoryUrn = `${org.urn}:mem`;
  otherUrn = `${org.urn}:other`;
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: memoryUrn, name: 'mem', class: 'knowledge' } })).id;
  await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: otherUrn, name: 'other', class: 'knowledge' } });
});

describe('#2808 R2: each listed refusal sets isError and keeps its text', () => {
  it('hadron_create_node: an unqualified edge target', async () => {
    const r = await call(adminId, 'hadron_create_node', {
      urn: `hrn:node:${memoryUrn}:a`, name: 'a', content: 'x', edges: [{ targetUrn: 'just-a-loc' }],
    });
    expect(r.text).toMatch(/^Edge target: /);
    expect(r.isError).toBe(true);
  });

  it('hadron_update_node: an unqualified edge target in edges', async () => {
    await node('a');
    const r = await call(adminId, 'hadron_update_node', { urn: `hrn:node:${memoryUrn}:a`, edges: [{ targetUrn: 'just-a-loc' }] });
    expect(r.text).toMatch(/^Edge target: /);
    expect(r.isError).toBe(true);
  });

  it('hadron_update_node: an unqualified edge target in addEdges', async () => {
    await node('a');
    const r = await call(adminId, 'hadron_update_node', { urn: `hrn:node:${memoryUrn}:a`, addEdges: [{ targetUrn: 'just-a-loc' }] });
    expect(r.text).toMatch(/^Edge target: /);
    expect(r.isError).toBe(true);
  });

  it('hadron_create_task: "name" is required', async () => {
    const r = await call(adminId, 'hadron_create_task', { urn: `hrn:node:${memoryUrn}:t1`, content: 'x' });
    expect(r.text).toBe('hadron_create_task: "name" is required when creating a node.');
    expect(r.isError).toBe(true);
  });

  it('hadron_delete_node: the writer-level refusal (cor:acl:130:07)', async () => {
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'policy', writers: 'ADMIN' } });
    await node('p', { role: 'policy' });
    const r = await call(contribId, 'hadron_delete_node', { urn: `hrn:node:${memoryUrn}:p` });
    expect(r.text).toContain('[role_writer_level_required]');
    expect(r.isError).toBe(true);
    expect((await db.node.findFirst({ where: { memoryId, loc: 'p' } }))?.deletedAt).toBeNull();
  });

  it('hadron_move_node: a cross-memory move the mover does not support', async () => {
    await node('c', { nodeType: 'chat' });
    const r = await call(adminId, 'hadron_move_node', { urn: `hrn:node:${memoryUrn}:c`, targetUrn: `hrn:node:${otherUrn}:c` });
    expect(r.text).toMatch(/^Cannot move .* across memories: it is a chat, and a chat is bound to the memory that hosts it\./);
    expect(r.isError).toBe(true);
  });

  it('hadron_get_comment: [comment_not_found]', async () => {
    const r = await call(adminId, 'hadron_get_comment', { commentRef: generateId() });
    expect(r.text).toBe('[comment_not_found] No readable comment.');
    expect(r.isError).toBe(true);
  });

  it('hadron_get_signing_request: [signing_request_not_found] (the signing switch on, as in a deployment that serves it)', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    const r = await call(adminId, 'hadron_get_signing_request', { id: generateId() }).finally(() => vi.unstubAllEnvs());
    expect(r.text).toBe('[signing_request_not_found] Signing request not found');
    expect(r.isError).toBe(true);
  });
});
