/**
 * hadron-internal#160 — where importNode's article extraction runs, and what an import stores when it is not finished.
 * Real extraction (Readability over linkedom); only the network fetch is replaced, and a local server stands in for the
 * converter service.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const page = vi.hoisted(() => ({ html: '' }));

vi.mock('../../../lib/webFetch.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchWebPage: vi.fn(async (url: string) => ({ html: page.html, finalUrl: url })),
}));
// The real extraction with a shorter limit, so the suite does not wait out the production one.
vi.mock('../../../lib/articleExtract.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/articleExtract.js')>();
  return { ...real, extractArticle: (html: string, url: string) => real.extractArticle(html, url, { timeLimitMs: 1_500 }) };
});

/** Not finished within the limit used here. */
const LARGE_STRUCTURE = `<!doctype html><html><head><title>T</title></head><body>${'<div>'.repeat(3_000)}x${'</div>'.repeat(3_000)}</body></html>`;

/** Answers `md:` and the HTML it was sent, so a test reads what reached the converter. */
let converter: Server;
beforeAll(async () => {
  converter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const { html } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { html: string };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ markdown: `md:${html}` }));
    });
  });
  await new Promise<void>((resolve) => converter.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('PDF_SERVICE_URL', `http://127.0.0.1:${(converter.address() as AddressInfo).port}`);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  converter.closeAllConnections();
  await new Promise((resolve) => converter.close(resolve));
});

let ctx: Context;
let memoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'ext-org', urn: 'ext-org' } });
  const admin = await db.user.create({ data: { githubId: 16001, githubUsername: 'ext-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  ctx = { workerCredential: null, db, roles: ['ADMIN'], userId: admin.id, clientId: `user:${admin.id}` };
  memoryId = (await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'extmem' }, ctx)).id;
});

/** Runs `act` beside a 20 ms timer and reports the timer's longest gap. */
async function longestTimerGap<T>(act: () => Promise<T>): Promise<{ result: T; gapMs: number }> {
  let last = performance.now();
  let gapMs = 0;
  const tick = (): void => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
  };
  const timer = setInterval(tick, 20);
  try {
    const result = await act();
    tick();
    return { result, gapMs };
  } finally {
    clearInterval(timer);
  }
}

const importNode = async (input: Record<string, unknown>) =>
  (await resolvers.Mutation.importNode({}, { input: { memoryRef: memoryId, ...input } as never }, ctx)) as {
    status: string;
    node: { name: string; content: string | null };
  };

describe('importNode: article extraction', () => {
  it('url: an unfinished extraction stores the whole page', async () => {
    page.html = LARGE_STRUCTURE;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result, gapMs } = await longestTimerGap(() => importNode({ loc: 'clips:whole', url: 'https://example.com/p' }));
    expect(gapMs).toBeLessThan(1_000);
    expect(result.status).toBe('STORED');
    expect(result.node.content).toBe(`md:${LARGE_STRUCTURE}`);
    expect(result.node.name).toBe('whole');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('time limit reached'));
    warn.mockRestore();
  }, 30_000);

  it('content: the same page goes to the converter as sent', async () => {
    const { result, gapMs } = await longestTimerGap(() => importNode({ loc: 'clips:inline', content: LARGE_STRUCTURE }));
    expect(gapMs).toBeLessThan(1_000);
    expect(result.node.content).toBe(`md:${LARGE_STRUCTURE}`);
  }, 30_000);
});
