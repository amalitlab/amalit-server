/**
 * #10032 — `amalit_start_session` accepts any well-formed family and, for one the platform does not know, ends its
 * result with a `Note:` line that says so and lists the known families. A known family, and none, add no line.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../test/startServerFixture.js';

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
afterEach(() => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE;
  else process.env.MCP_SERVING_MODE = savedMode;
});

let appA: { id: string; urn: string };
let user: { id: string };

const sessionless = () => { process.env.MCP_SERVING_MODE = 'sessionless'; };
const mintKey = async (userId = user.id) =>
  (await mintUserApiKey(db, { userId, label: 'test', createdBy: userId, issuedVia: 'portal' })).rawKey;
const call = (name: string, args: Record<string, unknown> = {}, id = 7) =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const start = (args: Record<string, unknown> = {}) => call('amalit_start_session', { description: 'x', type: 'DEVELOPER', ...args });

async function post(body: unknown, opts: { key?: string; headers?: Record<string, string>; path?: string } = {}) {
  const res = await fetch(`${baseUrl}${opts.path ?? '/mcp'}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}), ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
const resultText = (result: any): string => result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';
const toolText = (r: { json: any }): string => resultText(r.json?.result);
const isToolError = (r: { json: any }): boolean => r.json?.result?.isError === true;
const startedId = (text: string): string | null => /Session started: (\S+)/.exec(text)?.[1] ?? null;


beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'fam-org', urn: `fam-${suffix}.com` } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 100322, githubUsername: `fam-${suffix}`, roles: ['READER'] } });
  await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'owner' } });
});

describe('#10032 amalit_start_session says when the family is not a known one', () => {
  it('an unknown family (a typo) is accepted, stored, and followed by a Note line listing the known families', async () => {
    sessionless();
    const r = await post(start({ app: appA.urn, family: 'claud' }), { key: await mintKey() });
    expect(isToolError(r)).toBe(false);
    const text = toolText(r);
    expect(text).toContain('Session started:');
    expect(text).toMatch(/\nNote: This family is not one the platform knows/);
    expect(text).toContain('claude, codex, gemini, glm');
    const row = await db.session.findUniqueOrThrow({ where: { id: startedId(text)! } });
    expect(row.family).toBe('claud');
  });

  it('a known family, a provider alias and no family add no Note line', async () => {
    sessionless();
    const key = await mintKey();
    for (const args of [{ family: 'claude' }, { family: 'Anthropic' }, {}]) {
      const r = await post(start({ app: appA.urn, ...args }), { key });
      expect(isToolError(r)).toBe(false);
      expect(toolText(r)).not.toContain('Note:');
    }
  });
});
