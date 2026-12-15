/**
 * #358: `hadron_list_memories` carries `Vector index: N indexed, N waiting, N failed` for a manager of the memory and
 * nothing for anyone else (a contributor who may write, a reader), so the line says nothing about a memory the caller
 * may not manage.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

const users: Record<string, string> = {};
let memoryUrn: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'w358', urn: 'w358.example' } });
  const memory = await db.memory.create({
    data: { id: generateId(), urn: 'w358.example:km', name: 'km', class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION', vectorIndexEnabled: true },
  });
  memoryUrn = memory.urn;
  for (const [i, [name, role]] of ([['admin', 'ADMIN'], ['contrib', 'CONTRIBUTOR'], ['reader', 'READER']] as const).entries()) {
    const u = await db.user.create({ data: { id: generateId(), githubId: 358000 + i, githubUsername: `w358-${name}`, handle: `w358-${name}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role } });
    users[name] = u.id;
  }
  const node = (data: Record<string, unknown>) => db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `n${generateId().slice(-6)}`, name: 'n', content: 'b', ...data } as never });
  await node({ embeddingPendingAt: new Date() });
  await node({ embeddingPendingAt: new Date() });
  await node({ embeddingFailedAt: new Date(), embeddingError: 'EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: HTTP 500 from http://tei.internal/embed' });
});

const list = (who: string) => createTestableMcpServer({ userId: users[who], roles: ['READER'] }).callToolText('hadron_list_memories', {});

describe('#358 hadron_list_memories vector index line', () => {
  it('a manager sees the counts, and never the error text', async () => {
    const text = await list('admin');
    expect(text).toContain(memoryUrn);
    expect(text).toContain('Vector index: 0 indexed, 2 waiting, 1 failed');
    expect(text).not.toMatch(/tei\.internal|EMBEDDING_REQUEST_FAILED/);
  });
  it('a contributor who may write, and a reader, see the memory without the line', async () => {
    for (const who of ['contrib', 'reader']) {
      const text = await list(who);
      expect(text).toContain(memoryUrn);
      expect(text).not.toContain('Vector index');
    }
  });
  it('a failing field leaves that memory without the line and does not fail the listing', async () => {
    vi.spyOn(resolvers.Memory, 'vectorIndex').mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const text = await list('admin');
    expect(text).toContain(memoryUrn);
    expect(text).not.toContain('Vector index');
    vi.restoreAllMocks();
  });
});
