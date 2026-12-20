/**
 * #7459 (cor:api:140:01, ruling #5225): a NUL byte or a lone UTF-16 surrogate in a URN argument of ANY MCP tool is a malformed
 * reference. It answers a typed refusal (`[bad_user_input]` text and `structuredContent.error.code` URN_NOT_QUALIFIED) before
 * the tool reads anything, never `INTERNAL_SERVER_ERROR`, and the refusal quotes nothing the caller sent. One check at the tool
 * boundary (`withToolErrorBoundary`), so these tests sample tools and arguments instead of naming each handler.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { withToolErrorBoundary } from '../../modules/core/mcp/toolError.js';

type ToolResult = { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { error?: { code?: string; message?: string } } };

let userId: string;
const mcp = () => createTestableMcpServer({ userId, roles: ['ADMIN'], clientId: `user:${userId}` });
const call = (tool: string, args: Record<string, unknown>) => mcp().callTool(tool, args) as Promise<ToolResult>;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' } });
  await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'acme.com:gates', name: 'gates', class: 'knowledge', visibility: 'ORGANIZATION' } });
  userId = (await db.user.create({ data: { githubId: 7459001, githubUsername: 'urn-gate', handle: 'urn-gate', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
});

// The two values the issue names, each placed inside an otherwise well-formed URN of the argument's own kind.
const BAD = [['a NUL byte', '\u0000'], ['a lone high surrogate', '\ud800'], ['a lone low surrogate', '\udc00']] as const;
const URN_OF = {
  mem: (bad: string) => `hrn:mem:acme.com:gates${bad}`,
  node: (bad: string) => `hrn:node:acme.com:gates:a${bad}b`,
  org: (bad: string) => `acme${bad}.com`,
  app: (bad: string) => `hrn:app:acme.com:site${bad}`,
};

/** [tool, arguments with `$` where the bad URN goes, the kind of URN that argument takes, the sampled argument's name] */
const SAMPLES: Array<[tool: string, args: Record<string, unknown>, kind: keyof typeof URN_OF, arg: string]> = [
  ['hadron_match_paths', { memoryUrn: '$', paths: ['a.dart'] }, 'mem', 'memoryUrn'],
  ['hadron_match_paths', { memoryUrn: 'hrn:mem:acme.com:gates', paths: ['a.dart'], parentRel: '$' }, 'node', 'parentRel'],
  ['hadron_find_nodes', { memoryUrn: '$', query: 'x' }, 'mem', 'memoryUrn'],
  ['hadron_list_nodes', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['hadron_validate', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['hadron_sync_graph', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['hadron_set_active_memory', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['hadron_set_active_app', { app: '$' }, 'app', 'app'],
  ['hadron_set_active_org', { org: '$' }, 'org', 'org'],
  ['hadron_create_edge', { sourceUrn: '$', targetUrn: 'hrn:node:acme.com:gates:b', name: 'documents' }, 'node', 'sourceUrn'],
  ['hadron_create_edge', { sourceUrn: 'hrn:node:acme.com:gates:a', targetUrn: '$', name: 'documents' }, 'node', 'targetUrn'],
  ['hadron_move_node', { urn: 'hrn:node:acme.com:gates:a', targetUrn: '$' }, 'node', 'targetUrn'],
  ['hadron_update_nodes', { urns: ['hrn:node:acme.com:gates:a', '$'], reason: 'r', nodeType: 'info' }, 'node', 'urns'],
  ['hadron_get_nodes', { refs: ['$'] }, 'node', 'refs'],
  ['hadron_run_task', { memory: '$' }, 'mem', 'memory'],
  // One level down, where a URN sits inside an object the tool declares.
  ['hadron_update_node', { urn: 'hrn:node:acme.com:gates:a', reason: 'r', addEdges: [{ targetUrn: '$', name: 'documents' }] }, 'node', 'targetUrn (in addEdges)'],
  ['hadron_update_node', { urn: 'hrn:node:acme.com:gates:a', reason: 'r', install: { app: '$', agent: 'x' } }, 'app', 'app (in install)'],
];

describe('#7459 a malformed URN argument answers a typed refusal, on every MCP tool', () => {
  for (const [what, bad] of BAD) {
    it.each(SAMPLES)(`${what} in %s %j`, async (tool, args, kind) => {
      const value = URN_OF[kind](bad);
      const filled = JSON.parse(JSON.stringify(args).replaceAll('"$"', JSON.stringify(value)));
      const res = await call(tool, filled);
      const text = res.content[0].text;
      expect(res.isError, text).toBe(true);
      expect(text).toMatch(/^\[bad_user_input\] /);
      expect(text).not.toContain('INTERNAL_SERVER_ERROR');
      expect(res.structuredContent?.error?.code).toBe('URN_NOT_QUALIFIED');
      // Nothing the caller sent comes back: not the bad character, nor any part of the URN around it.
      const wire = JSON.stringify(res);
      expect(wire).not.toContain(bad);
      expect(wire).not.toContain(JSON.stringify(bad).slice(1, -1));
      for (const part of ['gates', 'acme', 'site']) expect(wire, part).not.toContain(part);
    });
  }

  it('the tool never runs: the refusal comes from the boundary, before the callback', async () => {
    const callback = vi.fn();
    const guarded = withToolErrorBoundary('hadron_find_nodes', callback);
    const res = await guarded({ memoryUrn: 'hrn:mem:acme.com:gates\u0000', query: 'x' }, {}) as ToolResult;
    expect(res.isError).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });

  it('only URN arguments are judged here: the same character in free text keeps its own refusal', async () => {
    const callback = vi.fn(async () => ({ content: [{ type: 'text', text: 'ran' }] }));
    const guarded = withToolErrorBoundary('hadron_find_nodes', callback);
    await guarded({ memoryUrn: 'hrn:mem:acme.com:gates', query: 'x\u0000' }, {});
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('a valid surrogate pair (an emoji) is not a malformed URN: the normal not-found answers', async () => {
    const res = await call('hadron_find_nodes', { memoryUrn: 'hrn:mem:acme.com:gates\u{1F600}', query: 'x' });
    expect(res.content[0].text).toMatch(/^Memory not found or invalid/);
    expect(res.structuredContent?.error?.code).toBeUndefined();
  });

  it('a well-formed URN still reads', async () => {
    const res = await call('hadron_list_nodes', { memoryUrn: 'hrn:mem:acme.com:gates' });
    expect(res.isError).not.toBe(true);
  });
});
