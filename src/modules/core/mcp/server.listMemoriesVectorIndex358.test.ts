/**
 * #358: `amalit_list_memories` carries `Vector index: N indexed, N waiting, N failed` for a manager of the memory and
 * nothing for anyone else (a contributor who may write, a reader), so the line says nothing about a memory the caller
 * may not manage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestableMcpServer } from '../../../composition/memoryOnly/testable.js';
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

afterEach(() => vi.restoreAllMocks());

const list = (who: string) => createTestableMcpServer({ workerCredential: null, userId: users[who], roles: ['READER'] }).callToolText('amalit_list_memories', {});

describe('#358 amalit_list_memories vector index line', () => {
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
  it('a failing scan leaves the memories without the line and does not fail the listing', async () => {
    vi.spyOn(db, '$queryRaw').mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const text = await list('admin');
    expect(text).toContain(memoryUrn);
    expect(text).not.toContain('Vector index');
  });
  it('a manager of more than 50 indexed memories gets a line on every one, and a memory they may only write gets none', async () => {
    const orgRow = await db.organization.findFirstOrThrow({ where: { urn: 'w358.example' } });
    const both = await db.user.create({ data: { id: generateId(), githubId: 358900, githubUsername: 'w358-both', handle: 'w358-both', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgRow.id, userId: both.id, role: 'CONTRIBUTOR' } }); // writes, does not manage, w358.example
    const second = await db.organization.create({ data: { id: generateId(), name: 'w358b', urn: 'w358b.example' } });
    await db.orgMember.create({ data: { organizationId: second.id, userId: both.id, role: 'ADMIN' } });
    await db.memory.createMany({
      data: Array.from({ length: 51 }, (_, i) => ({ id: generateId(), urn: `w358b.example:m${String(i).padStart(2, '0')}`, name: `m${i}`, class: 'knowledge', organizationId: second.id, visibility: 'ORGANIZATION', vectorIndexEnabled: true })) as never,
    });
    const raw = vi.spyOn(db, '$queryRaw');
    const text = await createTestableMcpServer({ workerCredential: null, userId: both.id, roles: ['READER'] }).callToolText('amalit_list_memories', { limit: 200 });
    expect((text.match(/Vector index: 0 indexed, 0 waiting, 0 failed/g) ?? []).length).toBe(51);
    // the 51 are one batch of 50 and one of 1; the memory the user only writes ('w358.example:km') has no line.
    expect(raw.mock.calls.filter((c) => JSON.stringify(c).includes('node_embeddings'))).toHaveLength(2);
    const km = text.split('\n').findIndex((l) => l.includes('w358.example:km'));
    expect(km).toBeGreaterThanOrEqual(0);
    expect(text.split('\n')[km + 1] ?? '').not.toContain('Vector index');
  });
});
