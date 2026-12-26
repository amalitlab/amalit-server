/**
 * An embedding failure stores a CODE, and every reader gets the code (cor:api:260:01): never the error's own text.
 *
 * Fixtures are what a failed attempt can throw: a URL with userinfo and query, an AWS ARN, a host:port network message.
 * Fixtures take the retryable path (a 5xx or an unclassified error) or the permanent one (a 4xx or a dimension
 * mismatch), and the URL fixture runs on both. Each is then read through all three surfaces
 * (`Node.embeddingError`, the EMBED_FAILED finding of `validateMemory`, `Memory.vectorIndex.lastError`) as a plain
 * reader, a reader of a PUBLIC memory and a manager. The log line is pinned too: code and names, no message text.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../api/graphql/schema/resolvers.js';
import {
  EmbeddingDimensionMismatchError,
  EmbeddingRequestError,
  setEmbeddingClientForTests,
  resetEmbeddingClientForTests,
} from '../../../modules/core/lib/embedding/index.js';
import { embedErrorCode } from '../../../modules/core/lib/embedding/failureRecord.js';
import { loadVectorIndexHealth } from '../../../modules/core/lib/embedding/vectorIndexHealth.js';
import { drainEmbeddingQueue, embedNode, embeddingDispatcher } from '../../../modules/core/jobs/embedNodes.js';
import { stampEmbeddingObligation } from '../../../modules/core/services/embedding/obligation.js';

const Q = resolvers.Query as any;
const N = resolvers.Node as any;
const SECRET = /hunter2|sk-abc123|123456789012|arn:aws|10\.0\.3\.7|tei\.internal|https?:|quarterly/;

const URL_WITH_USERINFO = 'https://user:hunter2@tei.internal:8080/embed?key=sk-abc123';
const FIXTURES: Array<{ name: string; err: () => unknown; code: string; logged: Record<string, unknown> }> = [
  {
    name: 'a URL with userinfo and query',
    err: () => new EmbeddingRequestError(`HTTP 502 from ${URL_WITH_USERINFO}`, { status: 502, host: 'tei.internal:8080' }),
    code: 'http-5xx',
    logged: { status: 502, host: 'tei.internal:8080' },
  },
  {
    name: 'a URL with userinfo and query on the permanent path',
    err: () => new EmbeddingRequestError(`HTTP 404 from ${URL_WITH_USERINFO}`, { retryable: false, status: 404, host: 'tei.internal:8080' }),
    code: 'http-4xx',
    logged: { status: 404, host: 'tei.internal:8080' },
  },
  {
    name: 'an AWS ARN',
    err: () => new EmbeddingRequestError('ValidationException: arn:aws:sagemaker:us-east-1:123456789012:endpoint/x', {
      retryable: false, status: 400, exception: 'ValidationException',
    }),
    code: 'http-4xx',
    logged: { status: 400, exception: 'ValidationException' },
  },
  {
    name: 'a host:port network message',
    err: () => new EmbeddingRequestError('connect ECONNREFUSED 10.0.3.7:8080'),
    code: 'unknown',
    logged: {},
  },
  {
    name: 'a database error quoting node text',
    err: () => new Error('Invalid `prisma.x()` invocation: the quarterly numbers'),
    code: 'unknown',
    logged: { errorClass: 'Error' },
  },
  {
    name: 'a dimension mismatch',
    err: () => new EmbeddingDimensionMismatchError(768, 1024),
    code: 'dimension-mismatch',
    logged: { errorClass: 'EmbeddingDimensionMismatchError' },
  },
];

let orgId: string;
let memId: string;
let reader: string;
let manager: string;
let stranger: string;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

beforeEach(async () => {
  await cleanDb(db);
  process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o136', urn: `o136-${generateId()}` } })).id;
  const user = async (n: number, role?: 'READER' | 'ADMIN') => {
    const u = await db.user.create({ data: { id: generateId(), githubId: 136100 + n, githubUsername: `u136-${n}` } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  reader = await user(1, 'READER');
  manager = await user(2, 'ADMIN');
  stranger = await user(3);
  memId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: `o136:${generateId()}`, name: 'm136', class: 'knowledge', visibility: 'PUBLIC', vectorIndexEnabled: true },
  })).id;
});

afterAll(() => {
  resetEmbeddingClientForTests();
  delete process.env.EMBEDDING_API_URL;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await vi.waitFor(() => {
    const state = embeddingDispatcher(db).state();
    expect(state.active).toBe(0);
    expect(state.selecting || state.scheduled).toBe(false);
  });
});

async function failedNode(err: unknown) {
  const n = await db.node.create({ data: { id: generateId(), memoryId: memId, loc: `n-${generateId().slice(-6)}`, name: 'n', abstract: 'a', content: 'body' } });
  await db.$transaction((tx) => stampEmbeddingObligation(tx, n.id, memId));
  setEmbeddingClientForTests({ provider: 'test', model: 'stub', dim: 768, async embed() { throw err; } });
  await drainEmbeddingQueue(db, { batchSize: 10 });
  return db.node.findUniqueOrThrow({ where: { id: n.id } });
}

describe('#136 the stored value is a code', () => {
  it.each(FIXTURES)('$name: stored as its code, on whichever path the failure takes', async ({ err, code }) => {
    const node = await failedNode(err());
    expect(node.embeddingFailedAt).not.toBeNull();
    expect(node.embeddingError).toBe(code);
  });

  it('classifies the thrown value, not its text', () => {
    expect(embedErrorCode(new EmbeddingRequestError('query embed timed out after 5ms', { code: 'timeout' }))).toBe('timeout');
    expect(embedErrorCode(new EmbeddingRequestError('response was not valid JSON', { code: 'bad-response' }))).toBe('bad-response');
    expect(embedErrorCode(new Error('HTTP 502 from http://x'))).toBe('unknown');
    expect(embedErrorCode('HTTP 502')).toBe('unknown');
  });
});

describe('#136 every surface returns the code, for every reader class', () => {
  it.each(FIXTURES)('$name: absent from Node.embeddingError, EMBED_FAILED and vectorIndex.lastError', async ({ err, code }) => {
    const node = await failedNode(err());
    // Rows written before the column held codes carry the text; they must not reach a reader either.
    const legacy = await db.node.create({
      data: { id: generateId(), memoryId: memId, loc: 'legacy', name: 'l', content: 'b', embeddingFailedAt: new Date(), embeddingError: String(err()) },
    });
    const blank = await db.node.create({
      data: { id: generateId(), memoryId: memId, loc: 'blank', name: 'b', content: 'b', embeddingFailedAt: new Date(), embeddingError: null },
    });

    expect(N.embeddingError(node)).toBe(code);
    expect(N.embeddingError(legacy)).toBe('unknown');
    expect(N.embeddingError(blank)).toBe('unknown');
    expect(N.embeddingError({ embeddingError: null, embeddingFailedAt: null })).toBeNull();

    for (const who of [reader, stranger, manager]) {
      const r = await Q.validateMemory(null, { memoryRef: memId }, ctx(who));
      const details = r.findings.filter((f: { kind: string }) => f.kind === 'EMBED_FAILED').map((f: { nodeId: string; detail: string }) => [f.nodeId, f.detail]);
      expect(Object.fromEntries(details)).toEqual({ [node.id]: code, [legacy.id]: 'unknown', [blank.id]: 'unknown' });
      expect(JSON.stringify(r)).not.toMatch(SECRET);
    }

    const health = (await loadVectorIndexHealth(db, [memId])).get(memId)!;
    expect(health.failed).toBe(3);
    expect(JSON.stringify(health)).not.toMatch(SECRET);
    // The legacy and blank rows are the newest failures and read `unknown`; with only the fresh node, lastError is its code.
    await db.node.deleteMany({ where: { id: { in: [legacy.id, blank.id] } } });
    const fresh = (await loadVectorIndexHealth(db, [memId])).get(memId)!;
    expect(fresh.failed).toBe(1);
    expect(fresh.lastError).toBe(code);
  });

  it.each([
    // The retryable path keeps the fixed marker for an encrypted memory; the permanent path (as before) records why.
    ['retryable', new EmbeddingRequestError(`HTTP 502 from ${URL_WITH_USERINFO}`, { status: 502 }), 'encrypted-no-plaintext'],
    ['permanent', new EmbeddingRequestError(`HTTP 404 from ${URL_WITH_USERINFO}`, { retryable: false, status: 404 }), 'http-4xx'],
  ])('an encrypted memory, %s path, with plaintext in hand: the stored value is a code', async (_p, err, expected) => {
    await db.memory.update({ where: { id: memId }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });
    const n = await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'enc', name: 'n', abstract: 'a', content: 'body' } });
    await db.$transaction((tx) => stampEmbeddingObligation(tx, n.id, memId));
    const embed = vi.fn(async () => { throw err; });
    const client = { provider: 'test', model: 'stub', dim: 768, embed };
    await embedNode(db, n.id, { abstract: 'a', content: 'body' }, client);
    expect(embed).toHaveBeenCalled(); // the catch is really reached
    const node = await db.node.findUniqueOrThrow({ where: { id: n.id } });
    expect(node.embeddingFailedAt).not.toBeNull();
    expect(N.embeddingError(node)).toBe(expected);
    expect(JSON.stringify(N.embeddingError(node))).not.toMatch(SECRET);
  });
});

describe('#136 the server log line', () => {
  it.each(FIXTURES)('$name: carries the code and the names, and no message text', async ({ err, code, logged }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const node = await failedNode(err());
    const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('embed failed'));
    expect(lines).toHaveLength(1);
    const fields = JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{')));
    expect(fields).toMatchObject({ nodeId: node.id, memoryId: memId, code, ...logged });
    // the host (and port) is the one endpoint detail the line may carry
    expect(lines[0]).not.toMatch(/hunter2|sk-abc123|123456789012|arn:aws|10\.0\.3\.7|https?:|quarterly|\/embed/);
  });
});
