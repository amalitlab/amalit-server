/** #7040 — `amalit_update_nodes` takes the batch's one `authoredWith` and hands it to the `updateNodes` door. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let userId: string, memoryId: string;
const mcp = () => createTestableMcpServer({ userId, roles: ['CONTRIBUTOR'], clientId: `user:${userId}` } as AuthContext);
const mk = (loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `c ${loc}`, nodeType: 'note', ...extra } as never });
const urn = (loc: string) => `hrn:node:mcp7040.example:mem:${loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcp7040', urn: 'mcp7040.example' } });
  userId = (await db.user.create({ data: { handle: 'mcp7040', email: 'mcp7040@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'mcp7040.example:mem', name: 'mem', class: 'knowledge' } })).id;
});

describe('amalit_update_nodes authoredWith (#7040)', () => {
  it('passes the claim through: it is recorded on every node it writes', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('amalit_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith: { task: 'none', reason: 'triage by hand' },
    });
    expect(text).toContain('1 updated');
    expect(await db.node.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ nodeType: 'info', updatedUsingReason: 'triage by hand' });
  });

  it('a claim the door refuses refuses the whole call and writes nothing', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('amalit_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith: { task: generateId(), revision: 1 },
    });
    expect(text).not.toContain('updated,');
    expect(text).toMatch(/authoredWith names no role task/);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('note');
  });

  // #7267 item 3 — clients branch on the code, so it is pinned beside the message.
  it('the refusal carries the TASK_USED_NOT_IN_LIST code, not only its message', async () => {
    await mk('a');
    const res = await mcp().callTool('amalit_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith: { task: generateId(), revision: 1 },
    }) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { error?: { code?: string } } };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/^\[task_used_not_in_list\]/);
    expect(res.structuredContent?.error?.code).toBe('TASK_USED_NOT_IN_LIST');
  });

  // #7267 item 5 — a NUL byte in the claim is the caller's malformed text: a typed refusal on both tools, nothing written.
  // `amalit_update_nodes` answers an error result naming the fault; `amalit_update_node` throws the resolver's BAD_USER_INPUT.
  const NUL_CLAIMS = [
    [{ task: 'none', reason: 'triage\u0000' }, 'authoredWith.reason'],
    [{ task: 'x\u0000y', revision: 1 }, 'authoredWith.task'],
  ] as const;

  it.each(NUL_CLAIMS)('amalit_update_nodes refuses a NUL byte in %j as a shape fault, naming %s', async (authoredWith, field) => {
    const a = await mk('a');
    const res = await mcp().callTool('amalit_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith,
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe(`Error: ${field} holds no NUL byte.`);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('note');
  });

  it.each(NUL_CLAIMS)('amalit_update_node refuses a NUL byte in %j with BAD_USER_INPUT (%s)', async (authoredWith) => {
    const a = await mk('a');
    await expect(mcp().callTool('amalit_update_node', { urn: urn('a'), content: 'changed', reason: 'edit', authoredWith }))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('c a');
  });
});
