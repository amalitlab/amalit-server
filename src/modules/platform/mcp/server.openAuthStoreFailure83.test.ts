/**
 * hadron-internal#83: opening a connection (a new session, sessionful serving) while the credential store cannot answer.
 *
 * Over the real HTTP boundary and the real Express app. The credential lookup of a new connection used to sit outside any
 * catch, so a failing store left the request unanswered (Express 4 never answers a rejected async handler). It now answers
 * the same fixed 503 the sessionless path and an open connection give, which tells a client "retry" from a refused
 * credential, and carries no driver text. A JWT is not wrapped by the credential middleware (#3532: its own catch rules a
 * fault incomplete and returns the anonymous identity), so its answer is the unchanged authentication challenge; it is
 * pinned here as unchanged, not as a 503.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { signJwt } from '../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { mcpTransportStateForTests } from '../../../composition/mcp/server.js';
import { Prisma } from '../../../generated/prisma/index.js';
import { CredentialBindingRefusal } from '../lib/sessionSuperseded.js';

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;

beforeAll(async () => {
  delete process.env.MCP_SERVING_MODE;
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE; else process.env.MCP_SERVING_MODE = savedMode;
  await closeServerIfStarted(server);
});

let userId: string;
let orgId: string;
beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'open-org', urn: `open-${suffix}.com` } });
  orgId = org.id;
  const user = await db.user.create({ data: { id: generateId(), githubId: 83001, githubUsername: `open-${suffix}`, roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
});

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'open-83', version: '1' } },
};

/** The request is answered within the deadline, or the test says it was left open. */
async function open(key: string, body: unknown = initializeBody, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  }).catch((e: unknown) => { throw new Error(`the open was left unanswered: ${(e as Error).name}`); });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, wwwAuthenticate: res.headers.get('www-authenticate'), sessionHeader: res.headers.get('mcp-session-id') };
}

const SENTINEL = 'open-83-driver-text';
const poolTimeout = () => new Prisma.PrismaClientKnownRequestError(`${SENTINEL} Timed out fetching a new connection from the pool.`, { code: 'P2024', clientVersion: '6.0.0' });
const unreachable = () => new Prisma.PrismaClientInitializationError(`${SENTINEL} Can't reach database server`, '6.0.0', 'P1001');
const FAULTS: Array<[string, () => Error]> = [
  ['a busy pool (P2024, the typed AuthStoreBusyError)', poolTimeout],
  ['an unreachable store (P1001)', unreachable],
  ['an error the credential middleware does not name', () => new Error(`${SENTINEL} connection terminated unexpectedly`)],
];

async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; payloads: Array<Record<string, any>>; lines: string[] }> {
  const payloads: Array<Record<string, any>> = [];
  const lines: string[] = [];
  const sink = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v)))).join(' '));
    for (const a of args) if (a && typeof a === 'object' && !(a instanceof Error)) payloads.push(a as Record<string, any>);
  };
  const spies = (['error', 'warn', 'log', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(sink));
  try { return { result: await fn(), payloads, lines }; } finally { spies.forEach((s) => s.mockRestore()); }
}

describe('hadron-internal#83: a new connection while the credential store fails', () => {
  it.each(FAULTS)('a user API key: %s answers the fixed 503, no driver text, no session', async (_n, fault) => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: 'open', createdBy: userId, issuedVia: 'portal' });
    const sessionsBefore = mcpTransportStateForTests().sessionIds.length;
    const failing = vi.spyOn(db.userApiKey, 'findUnique').mockRejectedValue(fault());
    try {
      const { result, lines } = await logged(() => open(rawKey));
      expect(result.status).toBe(503);
      expect(result.json).toEqual({ error: 'Authentication temporarily unavailable' });
      expect(result.sessionHeader).toBeNull();
      expect(result.text).not.toMatch(new RegExp(`${SENTINEL}|P2024|P1001|AUTH_STORE_BUSY|Timed out|reach database`, 'i'));
      expect(lines.join('\n')).not.toContain(SENTINEL);
    } finally { failing.mockRestore(); }
    expect(mcpTransportStateForTests().sessionIds).toHaveLength(sessionsBefore);
  }, 15_000);

  it.each(FAULTS)('an App key: %s answers the same 503', async (_n, fault) => {
    const { rawKey } = await createDbAppWithKey(db, 'Open App', orgId);
    const failing = vi.spyOn(db.appKey, 'findUnique').mockRejectedValue(fault());
    try {
      const result = await open(rawKey);
      expect(result.status).toBe(503);
      expect(result.json).toEqual({ error: 'Authentication temporarily unavailable' });
      expect(result.text).not.toMatch(new RegExp(`${SENTINEL}|P2024|P1001|AUTH_STORE_BUSY`, 'i'));
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('a JWT: the credential middleware rules the fault incomplete and returns the anonymous identity, so the open answers the unchanged authentication challenge (not a 503, not a hang)', async () => {
    const token = await signJwt({ sub: userId, roles: ['READER'] });
    const failing = vi.spyOn(db.user, 'findFirst').mockRejectedValue(unreachable());
    try {
      const result = await open(token);
      expect(result.status).toBe(401);
      expect(result.wwwAuthenticate).toMatch(/Bearer/);
      expect(result.text).not.toMatch(new RegExp(`${SENTINEL}|P1001`, 'i'));
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('the fault is logged like the sessionless path logs its own: an event with kind outage, no driver text, no key', async () => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: 'open', createdBy: userId, issuedVia: 'portal' });
    const failing = vi.spyOn(db.userApiKey, 'findUnique').mockRejectedValue(poolTimeout());
    try {
      const { result, payloads, lines } = await logged(() => open(rawKey));
      expect(result.status).toBe(503);
      const line = payloads.find((p) => p.event === 'mcp_open_auth_failed');
      expect(line?.kind).toBe('outage');
      const all = lines.join('\n');
      expect(all).not.toContain(SENTINEL);
      expect(all).not.toContain(rawKey);
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('the process stays up, and the same key opens a connection once the store answers again', async () => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: 'open', createdBy: userId, issuedVia: 'portal' });
    const failing = vi.spyOn(db.userApiKey, 'findUnique').mockRejectedValue(unreachable());
    try {
      for (let i = 0; i < 3; i += 1) expect((await open(rawKey)).status).toBe(503);
    } finally { failing.mockRestore(); }
    const ok = await open(rawKey);
    expect(ok.status).toBe(200);
    expect(ok.sessionHeader).toBeTruthy();
  }, 30_000);

  it('a refused credential is still a refusal, not a 503: the two stay apart', async () => {
    const result = await open(`hdr_user_${'0'.repeat(64)}`);
    expect(result.status).toBe(401);
    expect(result.status).not.toBe(503);
  }, 15_000);
  it('a worker session credential: the same fixed 503 for a store fault of its lookup', async () => {
    // The credential kind is off unless its switch is on; with it off the answer would be the plain refusal and say nothing here.
    vi.stubEnv('WORKER_SESSION_CREDENTIAL_ENABLED', 'true');
    const failing = vi.spyOn(db.workerSessionCredential, 'findUnique').mockRejectedValue(poolTimeout());
    try {
      const result = await open(`hdr_wsc_${'0'.repeat(64)}`);
      expect(result.status).toBe(503);
      expect(result.json).toEqual({ error: 'Authentication temporarily unavailable' });
      expect(result.text).not.toMatch(new RegExp(`${SENTINEL}|P2024|AUTH_STORE_BUSY`, 'i'));
    } finally { failing.mockRestore(); vi.unstubAllEnvs(); }
  }, 15_000);

  it('the reads below the credential: a fault of the session the request names, or of the principal\'s App and stored selections, answers the same 503 and holds no capacity', async () => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: 'open', createdBy: userId, issuedVia: 'portal' });
    const sessionsBefore = mcpTransportStateForTests().sessionIds.length;
    for (const [what, make] of [
      ['a named session', () => vi.spyOn(db.session, 'findUnique').mockRejectedValue(unreachable())],
      ['the principal\'s App and selections', () => vi.spyOn(db.appMember, 'findMany').mockRejectedValue(unreachable())],
    ] as const) {
      const failing = make();
      try {
        const { result, payloads } = await logged(() => open(rawKey, initializeBody, what === 'a named session' ? { 'x-amalit-session': 'some-session' } : {}));
        expect(result.status, what).toBe(503);
        expect(result.json, what).toEqual({ error: 'Authentication temporarily unavailable' });
        expect(result.text).not.toMatch(new RegExp(`${SENTINEL}|P1001`, 'i'));
        expect(payloads.some((p) => p.event === 'mcp_open_auth_failed' && p.kind === 'outage'), what).toBe(true);
      } finally { failing.mockRestore(); }
    }
    expect(mcpTransportStateForTests().sessionIds).toHaveLength(sessionsBefore);
    // The capacity a refused open reserved is given back: opens keep working past the per-principal cap's worth of faults.
    const failing = vi.spyOn(db.appMember, 'findMany').mockRejectedValue(unreachable());
    try { for (let i = 0; i < 12; i += 1) expect((await open(rawKey)).status).toBe(503); } finally { failing.mockRestore(); }
    expect((await open(rawKey)).status).toBe(200);
  }, 60_000);
  it('a typed refusal of the session binding keeps its own answer; it is not turned into the 503', async () => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: 'open', createdBy: userId, issuedVia: 'portal' });
    const failing = vi.spyOn(db.session, 'findUnique').mockRejectedValue(new CredentialBindingRefusal('This credential is bound elsewhere.', 'BOUND_ELSEWHERE_83', 403));
    try {
      const result = await open(rawKey, initializeBody, { 'x-amalit-session': 'some-session' });
      expect(result.status).toBe(403);
      expect(result.text).toContain('BOUND_ELSEWHERE_83');
    } finally { failing.mockRestore(); }
  }, 15_000);
});
