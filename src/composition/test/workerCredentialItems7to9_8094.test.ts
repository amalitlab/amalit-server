/**
 * #8094 (items 7 and 9 of #7702): a worker session's credential shows the roles it acts with, and a session argument that
 * names its own session by handle is its own. Same fixture as workerCredentialAccepted1880.test.ts: one holder who is a
 * platform ADMIN, two workers in one App.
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
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

let server: Server, baseUrl: string;
let holder: string, key: string, appId: string;
type Bound = { sessionId: string; handle: string; raw: string };
let a: Bound, b: Bound;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  provideAuthNeeds();
});

async function bind(name: string, agentId: string): Promise<Bound> {
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), role: 'engineer' } })).id;
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, { db, userId: holder, roles: ['READER'] } as Context);
  const row = await db.session.findUniqueOrThrow({ where: { id: session.id }, select: { handle: true } });
  expect(row.handle, 'the fixture needs a session with a handle').toBeTruthy();
  return { sessionId: session.id as string, handle: row.handle!, raw: S.credential(session) as string };
}

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  const s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `ivy-${s}`, roles: ['READER', 'ADMIN'] } })).id;
  const orgId = (await db.organization.create({ data: { name: 'wci', urn: `wci-${s}.test` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `wci-${s}.test:team` } })).id;
  await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:wci:${s}` } });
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
  return { status: res.status, headers: res.headers, json };
};
const gql = (token: string, query: string) => http('/graphql', token, { query });
const said = (r: { json: any }): string => r.json?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';

async function tool(mode: 'sessionless' | 'sessionful', token: string, name: string, args: Record<string, unknown>) {
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } };
  if (mode === 'sessionless') { process.env.MCP_SERVING_MODE = 'sessionless'; return http('/mcp', token, call); }
  delete process.env.MCP_SERVING_MODE;
  const init = await http('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  return http('/mcp', token, call, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
}

describe('#8094 item 7: the roles a worker session shows are the ones it acts with', () => {
  it('me and authContext.user show no platform role for the credential, and the holder\'s own token still shows them', async () => {
    const asWorker = await gql(a.raw, '{ me { id roles } authContext { user { id roles } } }');
    expect(asWorker.json.errors).toBeUndefined();
    expect(asWorker.json.data.me).toEqual({ id: holder, roles: [] });
    expect(asWorker.json.data.authContext.user).toEqual({ id: holder, roles: [] });
    const asPerson = await gql(key, '{ me { roles } }');
    expect([...asPerson.json.data.me.roles].sort()).toEqual(['ADMIN', 'READER']);
  });
});

describe('#8094 item 9: a session argument naming its own session by handle is its own', () => {
  for (const mode of ['sessionless', 'sessionful'] as const) {
    it(`MCP (${mode}): the handle of its own session is accepted, the handle of another is refused`, async () => {
      const node = { urn: 'hrn:node:wci.test:none:x', name: 'x' };
      expect(said(await tool(mode, a.raw, 'hadron_create_node', { ...node, session: a.handle }))).toContain('Memory not found');
      const other = await tool(mode, a.raw, 'hadron_create_node', { ...node, session: b.handle });
      if (mode === 'sessionless') expect([other.status, other.json.code]).toEqual([403, 'WORKER_CREDENTIAL_OTHER_SESSION']);
      else expect(said(other)).toContain('[worker_credential_other_session]');
    });
  }
});

describe('#8094 item 9, the other branches (BLIND P2/P3 at c5e336b0)', () => {
  const open = async (id: string) => (await db.session.findUniqueOrThrow({ where: { id }, select: { endedAt: true } })).endedAt === null;

  for (const mode of ['sessionless', 'sessionful'] as const) {
    it(`MCP (${mode}): a tool whose own argument is \`id\` (hadron_end_session) judges a handle by the id it resolves to`, async () => {
      const other = await tool(mode, a.raw, 'hadron_end_session', { id: b.handle });
      // Both modes answer this one as a tool result: the id is the tool's own argument, not the request's session name.
      expect(said(other), JSON.stringify(other.json).slice(0, 300)).toContain('[worker_credential_other_session]');
      expect(await open(b.sessionId)).toBe(true);
      // Its own handle is its own: not refused as another session (it ends the credential's own session, so this goes last).
      const own = await tool(mode, a.raw, 'hadron_end_session', { id: a.handle });
      expect(said(own)).not.toContain('[worker_credential_other_session]');
      expect(own.status).toBe(200);
    });

    it(`MCP (${mode}): a handle that names no session is refused as another session, not accepted`, async () => {
      const node = { urn: 'hrn:node:wci.test:none:x', name: 'x' };
      const unknown = await tool(mode, a.raw, 'hadron_create_node', { ...node, session: 'no-such-handle-00' });
      if (mode === 'sessionless') expect(unknown.status).toBeGreaterThanOrEqual(400);
      else expect(said(unknown)).toContain('[worker_credential_other_session]');
    });
  }
});

describe('#8094 item 7: another user\'s row is judged as before', () => {
  it('a colleague\'s roles are not rewritten by the credential rule; only the holder\'s own row is', async () => {
    const orgId = (await db.orgMember.findFirstOrThrow({ where: { userId: holder } })).organizationId;
    const mate = await db.user.create({ data: { handle: `mate-${generateId().slice(-6)}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: mate.id, role: 'CONTRIBUTOR' } });
    // `user(ref:)` is not on a credential's surface, so the field resolver is asked directly, as the credential's request holds it.
    const roles = (resolvers as any).User.roles;
    const ctx = () => ({ db, userId: holder, roles: [], workerCredential: { id: 'c', sessionId: a.sessionId, workerId: 'w' } }) as unknown as Context;
    expect(await roles({ id: mate.id, roles: ['READER'] }, {}, ctx())).toEqual(['READER']);
    expect(await roles({ id: holder, roles: ['READER', 'ADMIN'] }, {}, ctx())).toEqual([]);
    // The person's own request is untouched.
    expect(await roles({ id: holder, roles: ['READER', 'ADMIN'] }, {}, { db, userId: holder, roles: ['READER', 'ADMIN'] } as unknown as Context)).toEqual(['READER', 'ADMIN']);
  });
});
