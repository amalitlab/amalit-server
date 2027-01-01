/**
 * #7110: a page import names the portal this server is configured with, and no address at all when none is.
 * The target is a public address literal, so nothing is resolved, and `fetch` is stubbed, so nothing is sent.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchWebPage } from './webFetch.js';

async function sentUserAgent(): Promise<string> {
  const fetchSpy = vi.fn().mockResolvedValue(
    new Response('<html><body>hi</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  vi.stubGlobal('fetch', fetchSpy);
  await fetchWebPage('http://93.184.216.34/page');
  return fetchSpy.mock.calls[0]![1].headers['user-agent'];
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the import user agent (#7110)', () => {
  it('links the configured portal', async () => {
    vi.stubEnv('FRONTEND_URL', 'https://portal.example.test/');
    expect(await sentUserAgent()).toBe('amalit-server-import/1.0 (+https://portal.example.test)');
  });

  it('names no address when no portal is configured', async () => {
    vi.stubEnv('FRONTEND_URL', '');
    expect(await sentUserAgent()).toBe('amalit-server-import/1.0');
  });
});
