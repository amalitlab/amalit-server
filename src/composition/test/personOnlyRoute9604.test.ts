/**
 * #9604 (option b): the refusal of a person's own act names a route that works, not `--as-me`. A worker session's credential
 * that calls `createUserApiKey` is refused on GraphQL and an unlisted tool on MCP; both say to run it outside a worker
 * worktree or from a login session. The route named is run here and passes: the person's own token, with no session.
 * The door is unchanged: a request that carries the person's token AND a session (what `--as-me` sends from a bound
 * worktree) is still refused.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createSigningRequestInTransaction } from '../../modules/core/lib/signing/requests.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { withAuthorizedTx } from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { liveCaller } from '../../modules/auth/lib/auth/liveCaller.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { lapsedResumeDecision, markOwnTeamChatRead } from '../../modules/platform/lib/ownWorkerSessions.js';
import { ownsSession } from '../../modules/platform/lib/sessionOwnership.js';
import { acceptWorkerSessionCredential, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

let server: Server, baseUrl: string;
let holder: string, key: string, orgId: string, appId: string;
let a: { sessionId: string; workerId: string; raw: string; credentialId: string };
let b: { sessionId: string; workerId: string; raw: string; credentialId: string };

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  provideAuthNeeds();
});

async function bind(name: string, agentId: string) {
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), role: 'engineer' } })).id;
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, { db, userId: holder, roles: ['READER'] } as Context);
  // #1880 S4: the credential's row, which the reach rule reads the App and the holder from.
  const credentialId = (await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session.id } })).id;
  return { sessionId: session.id as string, workerId, raw: S.credential(session) as string, credentialId };
}

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  const s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `leo-${s}`, roles: ['READER', 'ADMIN'] } })).id;
  orgId = (await db.organization.create({ data: { name: 'wca', urn: `wca-${s}.test` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `wca-${s}.test:team` } })).id;
  await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:wca:${s}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  // The switch-on is recorded before either worker binds, as a server's start does.
  const { recordCredentialSwitchOn } = await import('../../modules/platform/lib/workerSessionCredential.js');
  await recordCredentialSwitchOn(db);
  a = await bind('Ann', agent.id);
  b = await bind('Ben', agent.id);
});

const http = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') => {
  const res = await fetch(baseUrl + path, {
    method, body: method === 'GET' ? undefined : JSON.stringify(body),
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

/** One tool call in each serving mode, on a connection opened with `token`. */
async function tool(mode: 'sessionless' | 'sessionful', token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } };
  if (mode === 'sessionless') { process.env.MCP_SERVING_MODE = 'sessionless'; return http('/mcp', token, call, headers); }
  delete process.env.MCP_SERVING_MODE;
  return http('/mcp', token, call, { ...headers, 'mcp-session-id': await open(token) });
}
async function open(token: string): Promise<string> {
  const r = await http('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  expect(r.status).toBe(200);
  return r.headers.get('mcp-session-id')!;
}
const said = (r: { json: any }): string => r.json?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';


const refusal = (r: { json: any }): string => r.json?.errors?.[0]?.message ?? '';

describe('#9604: a refusal of a person\'s own act names a route that works', () => {
  it('GraphQL: the credential\'s refusal names the route and never advises --as-me', async () => {
    const r = await gql(a.raw, 'mutation { createUserApiKey(label: "x") { __typename } }');
    expect(codeOf(r)).toBe('FORBIDDEN');
    expect(refusal(r)).toContain('may not call createUserApiKey. A person does this with their own credential.');
    expect(refusal(r)).toMatch(/outside a worker worktree/);
    expect(refusal(r)).toMatch(/login session/);
    expect(refusal(r)).not.toMatch(/--as-me/);
  });

  it('MCP: an unlisted tool\'s refusal names the same route, in both serving modes', async () => {
    for (const mode of ['sessionless', 'sessionful'] as const) {
      const text = said(await tool(mode, a.raw, 'amalit_set_active_app', { app: appId }));
      expect(text, mode).toContain('[worker_credential_surface]');
      expect(text, mode).toMatch(/outside a worker worktree.*login session/);
      expect(text, mode).not.toMatch(/--as-me/);
    }
  });

  it('a run as the holder says the same', async () => {
    const own = { db, userId: holder, roles: [], appId, sessionId: a.sessionId, workerCredential: { id: a.credentialId, sessionId: a.sessionId, workerId: a.workerId } } as unknown as Context;
    const person = { db, userId: holder, roles: ['READER'] } as unknown as Context;
    const memory = await M.createMemory(null, { orgRef: orgId, name: `m-${generateId().slice(-6)}`, visibility: 'ORGANIZATION' }, person);
    const node = await db.node.create({ data: { memoryId: memory.id, loc: 'tasks:t', name: 't', content: 'do it', isRunnable: true } });
    await expect(M.runTask({}, { nodeRef: node.id, appRef: appId, runAsSelf: true }, own)).rejects.toThrow(/may not start a run as its holder\. A person does this with their own credential\..*outside a worker worktree.*login session/);
    expect(await db.appRun.count()).toBe(0);
  });

  it('the named route works: the person\'s own token with no session mints, and the credential minted nothing', async () => {
    expect(await db.userApiKey.count()).toBe(1);
    expect(codeOf(await gql(a.raw, 'mutation { createUserApiKey(label: "x") { __typename } }'))).toBe('FORBIDDEN');
    expect(await db.userApiKey.count()).toBe(1);
    expect((await gql(key, 'mutation { createUserApiKey(label: "x") { __typename } }')).json.errors).toBeUndefined();
    expect(await db.userApiKey.count()).toBe(2);
  });

  it('the door is unchanged: the person\'s token that still carries the session is refused', async () => {
    const r = await gql(key, 'mutation { createUserApiKey(label: "x") { __typename } }', {}, { 'x-hadron-session': a.sessionId });
    expect(codeOf(r)).toBe('FORBIDDEN');
    expect(await db.userApiKey.count()).toBe(1);
  });
});
