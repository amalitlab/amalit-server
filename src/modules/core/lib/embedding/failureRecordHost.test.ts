/** The log line names the endpoint by host and port only: never userinfo, path or query. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpEmbeddingClient } from './client.js';
import { embedErrorCode, logEmbedFailure } from './failureRecord.js';
import { urlHostOnly } from './errorCode.js';

const URL_FULL = 'https://user:pass@host.example:8443/path?key=x';

async function thrownBy(fetchImpl: typeof fetch): Promise<unknown> {
  const client = new HttpEmbeddingClient({ url: URL_FULL, model: 'm', dim: 4, fetchImpl });
  try { await client.embed(['a'], 'document'); } catch (e) { return e; }
  throw new Error('did not throw');
}

afterEach(() => vi.restoreAllMocks());

describe('the logged host', () => {
  it('reduces a URL to host and port', () => {
    expect(urlHostOnly(URL_FULL)).toBe('host.example:8443');
    expect(urlHostOnly('not a url')).toBeUndefined();
  });

  it.each([
    ['an HTTP 502', (async () => new Response('x', { status: 502 })) as unknown as typeof fetch],
    ['a thrown fetch', (async () => { throw new Error(`connect failed ${URL_FULL}`); }) as unknown as typeof fetch],
  ])('%s logs host.example:8443 and nothing else from the URL', async (_n, fetchImpl) => {
    const err = await thrownBy(fetchImpl);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logEmbedFailure(err, { nodeId: 'n', memoryId: 'm', code: embedErrorCode(err) });
    const line = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(line).toContain('"host":"host.example:8443"');
    expect(line).not.toMatch(/user|pass|\/path|key=x|https?:/);
  });
});
