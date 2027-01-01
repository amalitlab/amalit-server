/**
 * #8997 (S6 of #1880): a lost worker session credential issued again, over the real HTTP server, on GraphQL and on MCP in
 * both serving modes. The holder asks with their own token, as a person; the old credential is refused from then on and
 * the new one acts as its worker. A credential never asks for one (QMF: the old one cannot refresh itself), and a kept
 * credential still acts as its worker after a context reset, from wherever it is presented (the server half of #1880's
 * "recovery from any directory"; the handover is the CLI's).
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

let server: Server, baseUrl: string;
let holder: string, key: string, appId: string;
let a: { sessionId: string; workerId: string; raw: string };
let b: { sessionId: string; workerId: string; raw: string };

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

async function bind(name: string, agentId: string) {
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), role: 'engineer' } })).id;
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, { db, userId: holder, roles: ['READER'] } as Context);
  return { sessionId: session.id as string, workerId, raw: S.credential(session) as string };
}

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  const s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `rei-${s}`, roles: ['READER'] } })).id;
  const orgId = (await db.organization.create({ data: { name: 'rei', urn: `rei-${s}.test` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `rei-${s}.test:team` } })).id;
  await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:rei:${s}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  await recordCredentialSwitchOn(db);
  a = await bind('Ann', agent.id);
  b = await bind('Ben', agent.id);
});

const http = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
};
const gql = (token: string, query: string, variables: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  http('/graphql', token, { query, variables }, headers);
const codeOf = (r: { json: any }) => r.json?.errors?.[0]?.extensions?.code;
const STATUS = '{ authenticationStatus }';
const REISSUE = 'mutation($id: ID!) { reissueSessionCredential(sessionId: $id) { id credential } }';

async function tool(mode: 'sessionless' | 'sessionful', token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } };
  if (mode === 'sessionless') { process.env.MCP_SERVING_MODE = 'sessionless'; return http('/mcp', token, call, headers); }
  delete process.env.MCP_SERVING_MODE;
  const opened = await http('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  if (opened.status !== 200) return opened;
  return http('/mcp', token, call, { ...headers, 'mcp-session-id': opened.headers.get('mcp-session-id')! });
}
const said = (r: { json: any }): string => r.json?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';
const liveRows = (sessionId: string) => db.workerSessionCredential.count({ where: { sessionId, revokedAt: null } });

describe('#8997: after a re-issue the old credential is refused and the new one works (QMF)', () => {
  it('the holder re-issues on GraphQL with their own token; the new credential is its worker on GraphQL and MCP', async () => {
    const r = await gql(key, REISSUE, { id: a.sessionId });
    expect(r.json.errors).toBeUndefined();
    const fresh = r.json.data.reissueSessionCredential.credential as string;
    expect(fresh).toMatch(/^hdr_wsc_[0-9a-f]{64}$/);
    expect(fresh).not.toBe(a.raw);
    expect(await liveRows(a.sessionId)).toBe(1);

    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
    expect((await gql(fresh, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    for (const mode of ['sessionless', 'sessionful'] as const) {
      expect((await tool(mode, a.raw, 'amalit_whoami')).status, mode).toBe(401);
      expect(said(await tool(mode, fresh, 'amalit_whoami')), mode).toContain('Ann');
    }
    // Any other read of the session answers no credential.
    expect((await gql(key, 'query($id: ID!) { session(id: $id) { credential } }', { id: a.sessionId })).json.data.session.credential).toBeNull();
  });

  it('a resume that says the credential was lost answers a new one on GraphQL', async () => {
    const r = await gql(key, 'mutation($w: ID!) { resumeSession(input: { expectedWorkerRef: $w, credentialLost: true }) { outcome session { id credential } } }', { w: a.workerId });
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.resumeSession).toMatchObject({ outcome: 'RESUMED', session: { id: a.sessionId } });
    const fresh = r.json.data.resumeSession.session.credential as string;
    expect((await gql(fresh, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
  });
});

describe('#8997: a credential never earns a new one (person-only)', () => {
  it('the old credential asking for its own session, and a live one asking for another session, are refused; nothing rotates', async () => {
    for (const [token, sessionId] of [[a.raw, a.sessionId], [b.raw, a.sessionId], [b.raw, b.sessionId]] as const) {
      const r = await gql(token, REISSUE, { id: sessionId });
      expect(r.json.data?.reissueSessionCredential ?? null).toBeNull();
      expect(codeOf(r)).toBeTruthy();
    }
    expect(await db.workerSessionCredential.count({ where: { sessionId: { in: [a.sessionId, b.sessionId] } } })).toBe(2);
    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
  });

  it('a credential cannot ask through resumeSession either', async () => {
    const r = await gql(a.raw, 'mutation($w: ID!) { resumeSession(input: { expectedWorkerRef: $w, credentialLost: true }) { outcome } }', { w: a.workerId });
    expect(r.json.data?.resumeSession ?? null).toBeNull();
    expect(await db.workerSessionCredential.count({ where: { sessionId: a.sessionId } })).toBe(1);
  });
});

describe('#8997: the kept credential survives a context reset', () => {
  it('acts as its worker after the reset, from wherever it is presented, and is refused as another worker', async () => {
    // The reset protocol keeps the session and its binding (cor:agt:050:27): nothing ends the credential.
    // A reset clears the conversation in the same process (D-2026-12-19-002), and no host carries out a server-requested
    // reset today (cor:agt:050:27): the record a reset leaves now is HOST_UNSUPPORTED. The session goes on either way.
    const t = new Date();
    await db.contextReset.create({
      data: { id: generateId(), appId, workerId: a.workerId, sessionId: a.sessionId, cause: 'context-cap', phase: 'failed', reason: 'HOST_UNSUPPORTED', requestedAt: t, endedAt: t } as never,
    });
    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    expect(codeOf(await gql(a.raw, STATUS, {}, { 'x-hadron-session': b.sessionId }))).toBe('WORKER_CREDENTIAL_OTHER_SESSION');
    for (const mode of ['sessionless', 'sessionful'] as const) {
      expect(said(await tool(mode, a.raw, 'amalit_whoami')), mode).toContain('Ann');
      expect((await tool(mode, a.raw, 'amalit_whoami', {}, { 'x-hadron-session': b.sessionId })).status, mode).toBe(403);
    }
  });
});
