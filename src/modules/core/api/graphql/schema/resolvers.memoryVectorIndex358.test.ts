/**
 * #358 (QJF answer A): `Memory.vectorIndex`, a memory's vector-index health for its managers.
 *
 * Counts are checked against direct SQL over `nodes` / `node_embeddings`, so the field and the tables cannot drift.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { validateMemoryNodes } from '../../../lib/memoryValidation.js';
import { vectorIndexErrorCode } from '../../../lib/embedding/vectorIndexHealth.js';
import { embeddingEligibleSql } from '../../../services/embedding/rawChat.js';
import { FRESH_PLAINTEXT_REQUIRED } from '../../../services/embedding/obligation.js';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { Prisma } from '../../../../../generated/prisma/index.js';

const DIM = 768;
const UNIT = `[1,${Array(DIM - 1).fill(0).join(',')}]`;

let org: { id: string; urn: string };
let manager: { id: string };
let reader: { id: string };
let outsider: { id: string };

const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const vectorIndex = (memoryId: string, userId = manager.id) =>
  resolvers.Memory.vectorIndex({ id: memoryId }, {}, ctxOf(userId));

async function memoryOf(name: string, data: Record<string, unknown> = {}) {
  return db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge', vectorIndexEnabled: true, ...data } as never,
  });
}
let seq = 0;
async function nodeOf(memoryId: string, data: Record<string, unknown> = {}, opts: { vector?: boolean } = {}) {
  const id = generateId();
  seq += 1;
  const node = await db.node.create({ data: { id, memoryId, loc: `n${seq}`, name: `n${seq}`, content: 'body', ...data } as never });
  if (opts.vector) {
    await db.$executeRawUnsafe(
      `INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
       VALUES ($1, $2, $3, 'chunk', 'test', 'stub', ${DIM}, 0, 0, 4, 'body', '${UNIT}'::vector, now())`,
      generateId(), id, memoryId,
    );
  }
  return node;
}
const past = (ms: number) => new Date(Date.now() - ms);

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'vi-org', urn: `vi-org-${generateId()}` } });
  manager = await db.user.create({ data: { githubId: 35801, githubUsername: 'vi-manager', roles: ['READER'] } });
  reader = await db.user.create({ data: { githubId: 35802, githubUsername: 'vi-reader', roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 35803, githubUsername: 'vi-outsider', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
});
afterEach(() => vi.restoreAllMocks());

describe('#358 counts', () => {
  it('1. indexed, waiting and failed match the tables, and lastError comes from the most recent failure', async () => {
    const m = await memoryOf('counts');
    await nodeOf(m.id, {}, { vector: true });
    await nodeOf(m.id, {}, { vector: true });
    await nodeOf(m.id, { embeddingPendingAt: new Date() });
    await nodeOf(m.id, { embeddingFailedAt: past(60_000), embeddingError: 'EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: HTTP 500 from http://tei.internal:8080/embed' });
    const newest = past(1_000);
    await nodeOf(m.id, { embeddingFailedAt: newest, embeddingPendingAt: new Date(Date.now() + 60_000), embeddingError: 'EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: query embed timed out after 5000ms' });
    await nodeOf(m.id); // nothing to index yet: counted nowhere

    const v = await vectorIndex(m.id);
    expect(v).toEqual({ indexed: 2, waiting: 1, failed: 2, lastError: 'timeout', lastErrorAt: newest });

    const [sql] = await db.$queryRaw<Array<{ indexed: bigint; waiting: bigint; failed: bigint }>>`
      SELECT count(*) FILTER (WHERE n.embedding_failed_at IS NULL AND n.embedding_pending_at IS NULL AND EXISTS (SELECT 1 FROM node_embeddings e WHERE e.node_id = n.id)) AS indexed,
             count(*) FILTER (WHERE n.embedding_failed_at IS NULL AND n.embedding_pending_at IS NOT NULL) AS waiting,
             count(*) FILTER (WHERE n.embedding_failed_at IS NOT NULL) AS failed
      FROM nodes n WHERE n.memory_id = ${m.id} AND n.deleted_at IS NULL`;
    expect([Number(sql.indexed), Number(sql.waiting), Number(sql.failed)]).toEqual([v!.indexed, v!.waiting, v!.failed]);
  });

  it('9. the counts are disjoint: failed beats waiting beats indexed; a truncated node is indexed; a node with nothing to index is in none', async () => {
    const m = await memoryOf('disjoint');
    // failed AND pending AND with a vector: counted once, as failed.
    await nodeOf(m.id, { embeddingFailedAt: new Date(), embeddingPendingAt: new Date(), embeddingError: 'x' }, { vector: true });
    // pending AND with a vector (an edited node keeps its old vector): waiting only.
    await nodeOf(m.id, { embeddingPendingAt: new Date() }, { vector: true });
    // truncated: some passages omitted, still indexed.
    await nodeOf(m.id, { embeddingTruncatedChunks: 3 }, { vector: true });
    await nodeOf(m.id);
    expect(await vectorIndex(m.id)).toMatchObject({ indexed: 1, waiting: 1, failed: 1 });
  });

  it('5. soft-deleted nodes are left out of all three counts', async () => {
    const m = await memoryOf('softdel');
    const gone = { deletedAt: new Date() };
    await nodeOf(m.id, gone, { vector: true });
    await nodeOf(m.id, { ...gone, embeddingPendingAt: new Date() });
    await nodeOf(m.id, { ...gone, embeddingFailedAt: new Date(), embeddingError: 'x' });
    expect(await vectorIndex(m.id)).toEqual({ indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null });
  });

  it('8. the count rule is the embedding queue\'s eligibility rule: a raw chat turn is in none', async () => {
    const m = await memoryOf('eligibility');
    await nodeOf(m.id, { nodeType: 'chat-message', embeddingPendingAt: new Date() });
    await nodeOf(m.id, { embeddingPendingAt: new Date() });
    expect(await vectorIndex(m.id)).toMatchObject({ waiting: 1 });
    // the same predicate the queue uses, read straight from the tables
    const [r] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n FROM nodes WHERE memory_id = ${m.id} AND deleted_at IS NULL AND embedding_pending_at IS NOT NULL AND ${embeddingEligibleSql()}`);
    expect(Number(r.n)).toBe(1);
  });

  it('10. failed equals the uncapped EMBED_FAILED count of validateMemory', async () => {
    const m = await memoryOf('parity');
    for (let i = 0; i < 4; i++) await nodeOf(m.id, { embeddingFailedAt: new Date(), embeddingPendingAt: i % 2 ? new Date() : null, embeddingError: i ? `e${i}` : '' });
    await nodeOf(m.id, { embeddingFailedAt: new Date(), embeddingError: 'x', deletedAt: new Date() });
    // A failure marker on a node the queue never embeds (a raw chat turn) is still an EMBED_FAILED finding, so it is counted (#6771 local F1).
    await nodeOf(m.id, { nodeType: 'chat-message', embeddingFailedAt: new Date(), embeddingError: 'stale' });
    const report = await validateMemoryNodes(db, m.id, 100_000);
    const failedFindings = report.findings.filter((f) => f.kind === 'EMBED_FAILED').length;
    expect(failedFindings).toBe(5);
    expect((await vectorIndex(m.id))!.failed).toBe(failedFindings);
  });
});

describe('#358 which memories report', () => {
  it('2. a memory with the flag off is zeros for a manager; a system-class memory without the flag reports real counts', async () => {
    const off = await memoryOf('off', { vectorIndexEnabled: false });
    await nodeOf(off.id, { embeddingPendingAt: new Date() }); // stale marker on a memory that is not indexed
    expect(await vectorIndex(off.id)).toEqual({ indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null });

    const sys = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:sys`, name: 'sys', class: 'system', vectorIndexEnabled: false } as never,
    });
    await nodeOf(sys.id, {}, { vector: true });
    await nodeOf(sys.id, { embeddingPendingAt: new Date() });
    expect(await vectorIndex(sys.id)).toMatchObject({ indexed: 1, waiting: 1, failed: 0 });
  });

  it('3. an encrypted memory returns counts, and its error is a code, never node text', async () => {
    const m = await memoryOf('encrypted', { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() });
    await nodeOf(m.id, { embeddingPendingAt: new Date(), embeddingFailedAt: new Date(), embeddingError: FRESH_PLAINTEXT_REQUIRED });
    await nodeOf(m.id, { embeddingFailedAt: new Date(), embeddingError: 'PrismaClientKnownRequestError: Invalid `prisma.x()` invocation: secret node text' });
    const v = await vectorIndex(m.id);
    expect(v).toMatchObject({ waiting: 0, failed: 2 });
    expect(['encrypted-no-plaintext', 'unknown']).toContain(v!.lastError);
    expect(JSON.stringify(v)).not.toMatch(/secret node text|Prisma/);
  });

  it('4. a manager gets the object; a plain reader and an outsider get null, whatever the indexing state', async () => {
    const indexed = await memoryOf('gate-on');
    const off = await memoryOf('gate-off', { vectorIndexEnabled: false });
    await nodeOf(indexed.id, { embeddingFailedAt: new Date(), embeddingError: 'x' });
    for (const m of [indexed, off]) {
      expect(await vectorIndex(m.id, manager.id)).not.toBeNull();
      expect(await vectorIndex(m.id, reader.id)).toBeNull();
      expect(await vectorIndex(m.id, outsider.id)).toBeNull();
    }
  });

  it('a user-owned personal memory is managed by its owner alone', async () => {
    const p = await db.memory.create({
      data: { id: generateId(), urn: `personal-${generateId()}`, name: 'p', class: 'personal', userId: reader.id, ownerUserId: reader.id, vectorIndexEnabled: true } as never,
    });
    expect(await vectorIndex(p.id, reader.id)).not.toBeNull();
    expect(await vectorIndex(p.id, manager.id)).toBeNull();
  });

  it('an impersonated session never speaks for the owner of a personal memory', async () => {
    const p = await db.memory.create({
      data: { id: generateId(), urn: `personal-imp-${generateId()}`, name: 'pi', class: 'personal', userId: reader.id, ownerUserId: reader.id, vectorIndexEnabled: true } as never,
    });
    const impersonated = { ...ctxOf(reader.id), impersonation: { actorUserId: manager.id } } as unknown as Context;
    expect(await resolvers.Memory.vectorIndex({ id: p.id }, {}, impersonated)).toBeNull();
  });

  it('through GraphQL the field is null without an error for a reader', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers: resolvers as never });
    const m = await memoryOf('gql');
    const query = 'query($r: ID!) { memory(ref: $r) { vectorIndex { indexed waiting failed lastError } } }';
    const run = async (userId: string) => {
      const res = await server.executeOperation({ query, variables: { r: m.id } }, { contextValue: ctxOf(userId) });
      if (res.body.kind !== 'single') throw new Error('expected a single response');
      return res.body.singleResult;
    };
    const asReader = await run(reader.id);
    expect(asReader.errors).toBeUndefined();
    expect(asReader.data).toEqual({ memory: { vectorIndex: null } });
    const asManager = await run(manager.id);
    expect(asManager.errors).toBeUndefined();
    expect(asManager.data).toEqual({ memory: { vectorIndex: { indexed: 0, waiting: 0, failed: 0, lastError: null } } });
  });
});

describe('#358 one grouped query per page', () => {
  it('the gate runs before the scan: a caller who manages none of the page costs no vector scan', async () => {
    const ms = [await memoryOf('g1'), await memoryOf('g2')];
    for (const m of ms) await nodeOf(m.id, { embeddingPendingAt: new Date() });
    const raw = vi.spyOn(db, '$queryRaw');
    const ctx = ctxOf(reader.id);
    const out = await Promise.all(ms.map((m) => resolvers.Memory.vectorIndex({ id: m.id }, {}, ctx)));
    expect(out).toEqual([null, null]);
    expect(raw.mock.calls.filter((c) => JSON.stringify(c).includes('node_embeddings'))).toHaveLength(0);
  });

  it('an operational failure of the gate on one memory fails that memory\'s field only, and never admits it', async () => {
    const second = await db.organization.create({ data: { id: generateId(), name: 'vi-org-b', urn: `vi-org-b-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: second.id, userId: manager.id, role: 'ADMIN' } });
    const good = await memoryOf('gate-ok');
    const broken = await db.memory.create({ data: { id: generateId(), organizationId: second.id, urn: `${second.urn}:gate-broken`, name: 'gate-broken', class: 'knowledge', vectorIndexEnabled: true } as never });
    await nodeOf(broken.id, { embeddingPendingAt: new Date() });
    const real = db.orgMember.findFirst.bind(db.orgMember) as (a: any) => Promise<unknown>;
    vi.spyOn(db.orgMember, 'findFirst').mockImplementation(((args: any) =>
      args?.where?.organizationId === second.id ? Promise.reject(new Error('membership lookup timed out')) : real(args)) as never);
    const ctx = ctxOf(manager.id);
    const [a, b] = await Promise.allSettled([good.id, broken.id].map((id) => resolvers.Memory.vectorIndex({ id }, {}, ctx)));
    expect(a.status).toBe('fulfilled');
    expect((a as PromiseFulfilledResult<unknown>).value).not.toBeNull();
    expect(b.status).toBe('rejected');
  });

  it('a failing scan fails the field of the memories it served, not another caller\'s null', async () => {
    const m = await memoryOf('boom');
    vi.spyOn(db, '$queryRaw').mockRejectedValueOnce(new Error('scan failed'));
    await expect(resolvers.Memory.vectorIndex({ id: m.id }, {}, ctxOf(manager.id))).rejects.toThrow('scan failed');
    expect(await vectorIndex(m.id, reader.id)).toBeNull();
  });

  it('6. a page of memories reads the memory rows once and the nodes once', async () => {
    const ms = [await memoryOf('p1'), await memoryOf('p2'), await memoryOf('p3')];
    for (const m of ms) await nodeOf(m.id, { embeddingPendingAt: new Date() });
    const raw = vi.spyOn(db, '$queryRaw');
    const mem = vi.spyOn(db.memory, 'findMany');
    const nodes = vi.spyOn(db.node, 'findMany');
    const ctx = ctxOf(manager.id);
    const out = await Promise.all(ms.map((m) => resolvers.Memory.vectorIndex({ id: m.id }, {}, ctx)));
    expect(out.map((v) => v!.waiting)).toEqual([1, 1, 1]);
    const vectorStatements = raw.mock.calls.filter((c) => JSON.stringify(c).includes('node_embeddings'));
    expect(vectorStatements).toHaveLength(1);
    expect(mem.mock.calls.filter((c) => JSON.stringify(c).includes('vectorIndexEnabled'))).toHaveLength(1);
    expect(nodes).not.toHaveBeenCalled();
  });
});

describe('#358 lastError is a code from a closed list', () => {
  const FIXTURES: Array<[string, string]> = [
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: HTTP 502 from https://user:hunter2@tei.internal:8080/embed?key=sk-abc123', 'http-5xx'],
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: HTTP 413 from http://10.0.3.7:8080/embed', 'http-4xx'],
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: query embed timed out after 5000ms', 'timeout'],
    ['EmbeddingDimensionMismatchError: EMBEDDING_DIMENSION_MISMATCH: expected 768, got 1024', 'dimension-mismatch'],
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: response was not valid JSON', 'bad-response'],
    [FRESH_PLAINTEXT_REQUIRED, 'encrypted-no-plaintext'],
    // fetch / AWS / database text that can hold an endpoint, a header, a key or node text
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: connect ECONNREFUSED 10.0.3.7:8080 https://tei.internal/embed', 'unknown'],
    ['EmbeddingRequestError: EMBEDDING_REQUEST_FAILED: ValidationException: arn:aws:sagemaker:us-east-1:123456789012:endpoint/x Authorization: AWS4-HMAC-SHA256 Credential=AKIA', 'unknown'],
    ['PrismaClientKnownRequestError: INSERT ... VALUES ($1) -- node text: the quarterly numbers', 'unknown'],
    ['   ', 'unknown'],
  ];
  it('7. no fixture reaches the field as text, and the field is never longer than the longest code', async () => {
    const m = await memoryOf('codes');
    for (const [i, [text]] of FIXTURES.entries()) {
      await db.node.deleteMany({ where: { memoryId: m.id } });
      await nodeOf(m.id, { embeddingFailedAt: past(1000 - i), embeddingError: text });
      const v = await vectorIndex(m.id);
      const expected = FIXTURES[i][1];
      expect(v!.lastError).toBe(expected);
      expect(v!.lastError!.length).toBeLessThanOrEqual(22);
      expect(JSON.stringify(v)).not.toMatch(/https?:|hunter2|sk-abc123|AKIA|Authorization|quarterly|10\.0\.3\.7|arn:aws/);
    }
  });
  it('the classifier alone gives the same answers', () => {
    for (const [text, code] of FIXTURES) expect(vectorIndexErrorCode(text) ?? 'unknown').toBe(code);
    expect(vectorIndexErrorCode(null)).toBeNull();
  });
});
