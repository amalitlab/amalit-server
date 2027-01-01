/** #332 — the `amalit_update_nodes` MCP tool end to end: argument mapping, dry-run default, counts, line format, refusals. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createMcpServerInstance, createTestableMcpServer } from '../../../composition/mcp/server.js';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { AuthContext } from '../../auth/middleware/auth.js';

let userId: string, memoryId: string, memoryUrn: string;
const mcp = () => createTestableMcpServer({ userId, roles: ['CONTRIBUTOR'], clientId: `user:${userId}` } as AuthContext);
const mk = (loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `c ${loc}`, nodeType: 'note', ...extra } as never });
const urn = (loc: string) => `hrn:node:${memoryUrn}:${loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcp332', urn: 'mcp332.example' } });
  userId = (await db.user.create({ data: { handle: 'mcp332', email: 'mcp332@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  memoryUrn = 'mcp332.example:mem';
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: memoryUrn, name: 'mem', class: 'knowledge' } })).id;
});

describe('amalit_update_nodes', () => {
  it('a dry run (the default is a real run, so dryRun:true is explicit) reports WOULD_UPDATE and writes nothing', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('amalit_update_nodes', { urns: [urn('a')], nodeType: 'info', reason: 'retype', dryRun: true });
    expect(text).toContain('Dry run, nothing written: 1 would update, 0 unchanged, 0 skipped, 0 unavailable (of 1).');
    expect(text).toContain(`  - WOULD_UPDATE ${urn('a')}`);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('note');
    expect(await db.nodeRevision.count({ where: { nodeId: a.id } })).toBe(0);
  });

  it('a real run with mixed outcomes maps urns to nodes and null objectType and seq to clears', async () => {
    const a = await mk('a', { objectType: 'thing', seq: 4 });
    await mk('same', { nodeType: 'info' });
    const text = await mcp().callToolText('amalit_update_nodes', {
      urns: [urn('a'), urn('same'), urn('missing')], nodeType: 'info', objectType: null, seq: null, reason: 'clear',
    });
    expect(text).toContain('1 updated, 1 unchanged, 0 skipped, 1 unavailable (of 3).');
    expect(text).toMatch(new RegExp(`- UPDATED ${urn('a').replace(/[.]/g, '\\.')} \\(revision \\d+\\)`));
    expect(text).toContain(`  - UNCHANGED ${urn('same')}`);
    expect(text).toContain(`  - UNAVAILABLE ${urn('missing')}`);
    const row = await db.node.findUniqueOrThrow({ where: { id: a.id } });
    expect(row).toMatchObject({ nodeType: 'info', objectType: null, seq: null });
    expect((await db.nodeRevision.findFirstOrThrow({ where: { nodeId: a.id } })).revLabel).toBe('clear');
  });

  it('a gate refusal is a SKIPPED line carrying the single update\'s code', async () => {
    await mk('rev', { role: 'review' });
    const text = await mcp().callToolText('amalit_update_nodes', { urns: [urn('rev')], nodeType: 'info', reason: 'r' });
    expect(text).toContain('0 updated, 0 unchanged, 1 skipped, 0 unavailable (of 1).');
    expect(text).toMatch(/- SKIPPED .* \[[A-Z_]+\]/);
  });

  it('a refused request (duplicate reference) returns an error and writes nothing', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('amalit_update_nodes', { urns: [urn('a'), urn('a')], nodeType: 'info', reason: 'r' });
    expect(text).not.toContain('updated,');
    expect(text).toMatch(/duplicate|twice|same reference/i);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('note');
  });
});

describe('amalit_update_nodes refuses an argument it does not declare (acceptance 6, over the wire)', () => {
  const withClient = async <T>(fn: (c: Client) => Promise<T>): Promise<T> => {
    const server = createMcpServerInstance({ userId, roles: ['CONTRIBUTOR'], clientId: `user:${userId}` } as never, () => undefined, { kind: 'multi-app' });
    const client = new Client({ name: 'strict-332', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try { return await fn(client); } finally { await client.close(); await server.close(); }
  };

  it.each([
    ['a field outside the closed list (content)', { content: 'NEW' }],
    ['a misspelt dry run (dry_run)', { dry_run: true }],
  ])('%s is an error and nothing is written', async (_n, extra) => {
    const a = await mk('a');
    const res = await withClient((c) => c.callTool({ name: 'amalit_update_nodes', arguments: { urns: [urn('a')], nodeType: 'info', reason: 'r', ...extra } }));
    expect(res.isError).toBe(true);
    const row = await db.node.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.nodeType).toBe('note');
    expect(row.content).toBe('c a');
    expect(await db.nodeRevision.count({ where: { nodeId: a.id } })).toBe(0);
  });

  it('the declared arguments still work through the client', async () => {
    const a = await mk('a');
    const res = await withClient((c) => c.callTool({ name: 'amalit_update_nodes', arguments: { urns: [urn('a')], nodeType: 'info', reason: 'r' } }));
    expect(res.isError).toBeFalsy();
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('info');
  });
});
