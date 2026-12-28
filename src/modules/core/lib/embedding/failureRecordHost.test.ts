/**
 * The code and the log line, driven through the real clients (not hand-built errors): the HTTP client's status, host
 * and tags, and the SageMaker client's status and exception name. The log line names the endpoint by host and port
 * only, never userinfo, path or query.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpEmbeddingClient } from './client.js';
import { SageMakerEmbeddingClient } from './client-sagemaker.js';
import { embedErrorCode, logEmbedFailure } from './failureRecord.js';
import { urlHostOnly } from './errorCode.js';

const URL_FULL = 'https://user:pass@host.example:8443/path?key=x';
const asFetch = (f: unknown) => f as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function http(fetchImpl: typeof fetch, extra: { queryTimeoutMs?: number; dim?: number } = {}) {
  return new HttpEmbeddingClient({ url: URL_FULL, model: 'm', dim: extra.dim ?? 2, fetchImpl, ...extra });
}
async function thrown(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error('did not throw');
}
function logged(err: unknown): { line: string; fields: Record<string, unknown> } {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  logEmbedFailure(err, { nodeId: 'n', memoryId: 'm', code: embedErrorCode(err) });
  const line = warn.mock.calls.map((c) => c.join(' ')).join('\n');
  warn.mockRestore();
  return { line, fields: JSON.parse(line.slice(line.indexOf('{'))) };
}

afterEach(() => vi.restoreAllMocks());

describe('urlHostOnly', () => {
  it('reduces a URL to host and port', () => {
    expect(urlHostOnly(URL_FULL)).toBe('host.example:8443');
    expect(urlHostOnly('https://host.example/p?k=v')).toBe('host.example');
  });
  it('is undefined for text that is not a URL', () => {
    expect(urlHostOnly('not a url')).toBeUndefined();
    expect(urlHostOnly('')).toBeUndefined();
  });
});

describe('HttpEmbeddingClient failures', () => {
  it.each([
    ['502', 502, 'http-5xx'],
    ['413', 413, 'http-4xx'],
  ])('an HTTP %s: code, status and host only in the log', async (_n, status, code) => {
    const err = await thrown(http(asFetch(async () => new Response('x', { status }))).embed(['a'], 'document'));
    expect(embedErrorCode(err)).toBe(code);
    const { line, fields } = logged(err);
    expect(fields).toMatchObject({ code, status, host: 'host.example:8443' });
    expect(line).not.toMatch(/user|pass|\/path|key=x|https?:/);
  });

  it('a thrown fetch: unknown, host only, and the message (which names the URL) is not logged', async () => {
    const err = await thrown(http(asFetch(async () => { throw new Error(`connect failed ${URL_FULL}`); })).embed(['a'], 'document'));
    expect(embedErrorCode(err)).toBe('unknown');
    const { line, fields } = logged(err);
    expect(fields).toMatchObject({ code: 'unknown', host: 'host.example:8443' });
    expect(line).not.toMatch(/user|pass|\/path|key=x|https?:|connect failed/);
  });

  it('a query timeout is `timeout`', async () => {
    const hang = asFetch((_u: unknown, init?: { signal?: AbortSignal }) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    const err = await thrown(http(hang, { queryTimeoutMs: 5 }).embed(['a'], 'query'));
    expect(embedErrorCode(err)).toBe('timeout');
  });

  it.each([
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
    ['a body with no embeddings', async () => json({ nothing: true })],
    ['a wrong vector count', async () => json({ embeddings: [[1, 2], [3, 4]] })],
  ])('%s is `bad-response`', async (_n, f) => {
    const err = await thrown(http(asFetch(f)).embed(['a'], 'document'));
    expect(embedErrorCode(err)).toBe('bad-response');
  });

  it('a wrong vector size is `dimension-mismatch`', async () => {
    const err = await thrown(http(asFetch(async () => json({ embeddings: [[1, 2, 3]] }))).embed(['a'], 'document'));
    expect(embedErrorCode(err)).toBe('dimension-mismatch');
  });
});

describe('SageMakerEmbeddingClient failures', () => {
  const sm = (send: (c: unknown, o?: { abortSignal?: AbortSignal }) => unknown, extra: { queryTimeoutMs?: number } = {}) =>
    new SageMakerEmbeddingClient({ endpointName: 'ep', region: 'us-east-1', model: 'm', dim: 2, sdkClient: { send } as never, ...extra });
  const body = (b: unknown) => ({ Body: { transformToString: async () => (typeof b === 'string' ? b : JSON.stringify(b)) } });

  it('an AWS error: status and exception name in the log, the message (an ARN) is not', async () => {
    const aws = Object.assign(new Error('arn:aws:sagemaker:us-east-1:123456789012:endpoint/x denied'), {
      name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 },
    });
    const err = await thrown(sm(async () => { throw aws; }).embed(['a'], 'document'));
    expect(embedErrorCode(err)).toBe('http-4xx');
    const { line, fields } = logged(err);
    expect(fields).toMatchObject({ code: 'http-4xx', status: 403, exception: 'AccessDeniedException' });
    expect(line).not.toMatch(/arn:aws|123456789012|denied/);
  });

  it('a 5xx AWS error is `http-5xx`; one with no status is `unknown`', async () => {
    const e5 = Object.assign(new Error('x'), { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } });
    expect(embedErrorCode(await thrown(sm(async () => { throw e5; }).embed(['a'], 'document')))).toBe('http-5xx');
    expect(embedErrorCode(await thrown(sm(async () => { throw new Error('socket'); }).embed(['a'], 'document')))).toBe('unknown');
  });

  it('a query timeout is `timeout`', async () => {
    const hang = (_c: unknown, o?: { abortSignal?: AbortSignal }) => new Promise((_res, rej) => {
      o?.abortSignal?.addEventListener('abort', () => rej(new Error('aborted')));
    });
    const err = await thrown(sm(hang, { queryTimeoutMs: 5 }).embed(['a'], 'query'));
    expect(embedErrorCode(err)).toBe('timeout');
  });

  it.each([
    ['no Body', async () => ({})],
    ['a body that is not JSON', async () => body('<html>')],
    ['a body with no embeddings', async () => body({ nothing: true })],
  ])('%s is `bad-response`', async (_n, send) => {
    expect(embedErrorCode(await thrown(sm(send).embed(['a'], 'document')))).toBe('bad-response');
  });
});
