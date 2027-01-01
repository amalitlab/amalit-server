/**
 * #1880 (S3): a worker session's credential at the token step, over the real HTTP server, on GraphQL and on MCP in both
 * serving modes. One holder has two workers of the SAME role in one App, so nothing but the credential tells them apart
 * (QMC), and is a platform ADMIN, so a role that leaks back shows (QMD).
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
import { WORKER_CREDENTIAL_SURFACE } from '../workerCredentialSurface.js';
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

describe('#1880 S3: who the credential is', () => {
  it('is its worker, for its holder, with no platform role and no header', async () => {
    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    const own = await gql(a.raw, 'mutation($id: ID!) { updateSession(id: $id, branch: "x") { id } }', { id: a.sessionId });
    expect(own.json.data?.updateSession).toEqual({ id: a.sessionId });
    // The holder is a platform ADMIN; the worker is not.
    expect((await http('/reload', a.raw, {})).status).toBe(403);
  });

  it('gets no platform role back where the user row is read again', async () => {
    // #7701 item 2: the credential is judged again inside the transaction, so this is a's real one (a made-up id is refused there).
    const ctx = { db, userId: holder, roles: [], workerCredential: { id: a.credentialId, sessionId: a.sessionId, workerId: a.workerId } } as unknown as Context;
    expect((await liveCaller(ctx))!.roles).toEqual([]);
    let inside: unknown;
    await withAuthorizedTx(ctx, [{ kind: 'user', id: holder }], async (txCtx) => { inside = txCtx.roles; }, async () => {});
    expect(inside).toEqual([]);
  });

  it('is refused, with the same answer as a made-up one, when it is unknown, ended or not accepted here', async () => {
    const answers = [`hdr_wsc_${'0'.repeat(64)}`, 'hdr_wsc_a.b.c'];
    await db.session.update({ where: { id: a.sessionId }, data: { endedAt: new Date() } });
    answers.push(a.raw);
    for (const raw of answers) expect((await gql(raw, STATUS)).json.data.authenticationStatus, raw.slice(0, 12)).toBe('REFUSED');
    process.env[SWITCH] = 'TRUE';
    expect((await gql(b.raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
    process.env[SWITCH] = 'true';
    expect((await gql(b.raw, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
  });

  it('is refused, and does not go on unbound as its holder, when its session ends between the token step and the binding', async () => {
    authNeeds.provide('checkWorkerSessionCredential', 'platform', async (client, raw) => {
      const answer = await acceptWorkerSessionCredential(client, raw);
      await db.session.update({ where: { id: a.sessionId }, data: { endedAt: new Date() } });
      return answer;
    });
    expect(codeOf(await gql(a.raw, '{ sessions { id } }'))).toBe('UNAUTHENTICATED');
  });

  it('answers 503 AUTH_STORE_BUSY when the switch-on transaction expired, and records nothing (#8088)', async () => {
    await db.workerSessionCredentialSwitchOn.deleteMany({});
    resetCredentialSwitchOnMemo();
    const expired = vi.spyOn(db, '$transaction').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 't' }) as never,
    );
    const r = await gql(a.raw, STATUS);
    expect([r.status, codeOf(r)]).toEqual([503, 'AUTH_STORE_BUSY']);
    expect(expired).toHaveBeenCalledTimes(1);
    expired.mockRestore();
    expect(await db.workerSessionCredentialSwitchOn.count()).toBe(0);
  });

  it('is not called bad when the store cannot answer', async () => {
    authNeeds.provide('checkWorkerSessionCredential', 'platform', async () => { throw new Prisma.PrismaClientKnownRequestError('pool', { code: 'P2024', clientVersion: 't' }); });
    const r = await gql(a.raw, STATUS);
    expect(r.json.data?.authenticationStatus).toBeUndefined();
    expect(codeOf(r)).toBe('AUTH_STORE_BUSY');
  });
});

describe('#1880 S3: never another session (QMC)', () => {
  it('GraphQL refuses another session in the header and in an argument; naming its own changes nothing', async () => {
    const other = await gql(a.raw, STATUS, {}, { 'x-hadron-session': b.sessionId });
    expect([other.status, codeOf(other)]).toEqual([403, 'WORKER_CREDENTIAL_OTHER_SESSION']);
    expect((await gql(a.raw, STATUS, {}, { 'x-amalit-session': b.sessionId })).status).toBe(403); // the header's current name (#4534)
    expect((await gql(a.raw, STATUS, {}, { 'x-hadron-session': a.sessionId })).json.data.authenticationStatus).toBe('AUTHENTICATED');

    const end = 'mutation($id: ID!) { endSession(id: $id) { id } }';
    for (const [query, variables] of [
      [end, { id: b.sessionId }],
      [`mutation { x: endSession(id: "${b.sessionId}") { id } }`, {}],
      [`mutation { ...F } fragment F on Mutation { updateSession(id: "${b.sessionId}", branch: "x") { id } }`, {}],
    ] as const) expect(codeOf(await gql(a.raw, query, variables)), query).toBe('WORKER_CREDENTIAL_OTHER_SESSION');
    expect((await db.session.findUniqueOrThrow({ where: { id: b.sessionId } })).endedAt).toBeNull();
    // The person's own token still ends either.
    expect((await gql(key, end, { id: b.sessionId })).json.data.endSession).toEqual({ id: b.sessionId });
  });

  it('the REST route answers the same refusals', async () => {
    const other = await http(`/sessions/${a.sessionId}/outcome`, a.raw, { outcome: 1 }, { 'x-hadron-session': b.sessionId });
    expect([other.status, other.json.code]).toEqual([403, 'WORKER_CREDENTIAL_OTHER_SESSION']);
    expect((await http(`/sessions/${b.sessionId}/outcome`, a.raw, { outcome: 1 })).status).toBe(403);
    expect((await http(`/sessions/${a.sessionId}/outcome`, a.raw, { outcome: 1 })).status).toBeLessThan(300);
  });

  for (const mode of ['sessionless', 'sessionful'] as const) {
    it(`MCP (${mode}) refuses another session in the header and in an argument, and acts as its own worker`, async () => {
      const whoami = await tool(mode, a.raw, 'amalit_whoami');
      expect(said(whoami)).toContain('Ann');
      expect(said(await tool(mode, a.raw, 'amalit_whoami', {}, { 'x-hadron-session': a.sessionId }))).toContain('Ann');
      expect((await tool(mode, a.raw, 'amalit_whoami', {}, { 'x-hadron-session': b.sessionId })).status).toBe(403);
      expect((await tool(mode, a.raw, 'amalit_whoami', {}, { 'x-amalit-session': b.sessionId })).status).toBe(403);
      const ended = await tool(mode, a.raw, 'amalit_end_session', { id: b.sessionId });
      expect(said(ended)).toContain('[worker_credential_other_session]');
      // The `session` argument most tools take. The arguments are valid, so the refusal is the guard's and not the schema's.
      const node = { urn: 'hrn:node:wca.test:none:x', name: 'x' };
      const named = await tool(mode, a.raw, 'amalit_create_node', { ...node, session: b.sessionId });
      if (mode === 'sessionless') expect([named.status, named.json.code]).toEqual([403, 'WORKER_CREDENTIAL_OTHER_SESSION']);
      else expect(said(named)).toContain('[worker_credential_other_session]');
      expect(said(await tool(mode, a.raw, 'amalit_create_node', { ...node, session: a.sessionId }))).toContain('Memory not found');
      expect((await db.session.findUniqueOrThrow({ where: { id: b.sessionId } })).endedAt).toBeNull();
    });
  }

  it.each(['sessionless', 'sessionful'] as const)('MCP (%s) refuses to write a resume claim, a person\'s act, and leaves the session open, as GraphQL does', async (mode) => {
    const byTool = await tool(mode, a.raw, 'amalit_end_session', { id: a.sessionId, resumeClaim: true });
    expect(said(byTool)).toContain('[worker_credential_surface]');
    const byField = await gql(a.raw, 'mutation($id: ID!) { endSession(id: $id, resumeClaim: true) { id } }', { id: a.sessionId });
    expect(byField.json.errors[0].extensions).toMatchObject({ code: 'FORBIDDEN', reason: 'WORKER_CREDENTIAL_SURFACE' });
    expect(await db.resumeClaim.count({ where: { sessionId: a.sessionId } })).toBe(0);
    expect((await db.session.findUniqueOrThrow({ where: { id: a.sessionId } })).endedAt).toBeNull();
  });

  it('an MCP connection belongs to the one credential that opened it, in both directions', async () => {
    delete process.env.MCP_SERVING_MODE;
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const [byA, byPerson] = [await open(a.raw), await open(key)];
    for (const [id, token] of [[byA, key], [byA, b.raw], [byPerson, a.raw]] as const) {
      expect((await http('/mcp', token, list, { 'mcp-session-id': id })).status).toBe(404);
    }
    expect((await http('/mcp', a.raw, list, { 'mcp-session-id': byA })).status).toBe(200);
    // An open connection ends with its session.
    await db.session.update({ where: { id: a.sessionId }, data: { endedAt: new Date() } });
    expect((await http('/mcp', a.raw, list, { 'mcp-session-id': byA })).status).toBe(401);
  });
});

describe('#1880 S3: only what a worker may do (deny by default)', () => {
  it('GraphQL refuses a person\'s acts whole, before any of the operation runs', async () => {
    for (const query of [
      'mutation { createUserApiKey(label: "x") { __typename } }',
      `mutation { updateSession(id: "${a.sessionId}", branch: "ran") { id } createUserApiKey(label: "x") { __typename } }`,
      `mutation { startSession(input: { id: "${generateId()}" }) { id } }`,
      `mutation { createResumeClaim(sessionId: "${a.sessionId}") { __typename } }`,
      `mutation { endSession(id: "${a.sessionId}", resumeClaim: true) { id } }`,
      `mutation { createTeamChatMessage(appRef: "${appId}", body: "as the person") { __typename } }`,
      '{ myUserApiKeys { __typename } }',
    ]) expect(codeOf(await gql(a.raw, query)), query).toBe('FORBIDDEN');
    expect(await db.userApiKey.count()).toBe(1);
    expect(await db.session.findUniqueOrThrow({ where: { id: a.sessionId } })).toMatchObject({ branch: null, endedAt: null });
  });

  it('MCP refuses an unlisted tool, in both serving modes', async () => {
    for (const mode of ['sessionless', 'sessionful'] as const) {
      expect(said(await tool(mode, a.raw, 'amalit_set_active_app', { app: appId })), mode).toContain('[worker_credential_surface]');
    }
  });

  it('the table names only tools this server has, and none of a person\'s', async () => {
    delete process.env.MCP_SERVING_MODE;
    const r = await http('/mcp', key, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': await open(key) });
    const tools: string[] = r.json.result.tools.map((x: { name: string }) => x.name);
    expect(Object.keys(WORKER_CREDENTIAL_SURFACE.tool).filter((t) => !tools.includes(t))).toEqual([]);
    const persons = ['amalit_start_session', 'amalit_set_active_app', 'amalit_answer_question', 'amalit_create_memory'];
    expect(persons.filter((t) => !tools.includes(t) || t in WORKER_CREDENTIAL_SURFACE.tool)).toEqual([]);
  });

  it('an instructed act stays open with its claim, and closed without one and to a session a host launched (ruling 0096)', async () => {
    const mk = () => db.appKey.create({ data: { appId, keyHash: generateId(), keyPreview: 'abcd' } });
    const revoke = 'mutation($id: ID!, $i: ActInstructionInput) { revokeAppKey(id: $id, instruction: $i) }';
    const claim = { kind: 'LIVE_CHAT', ref: 'chat-1' };
    const revoked = async (id: string) => (await db.appKey.findUniqueOrThrow({ where: { id } })).revokedAt !== null;
    const [one, two] = [await mk(), await mk()];
    await gql(a.raw, revoke, { id: one.id });
    expect(await revoked(one.id)).toBe(false);
    expect((await gql(a.raw, revoke, { id: one.id, i: claim })).json.errors).toBeUndefined();
    expect(await revoked(one.id)).toBe(true);
    await db.session.update({ where: { id: a.sessionId }, data: { launchOperationId: generateId(), launchHostId: generateId(), launchIssuedBy: 'manager' } });
    await gql(a.raw, revoke, { id: two.id, i: claim });
    expect(await revoked(two.id)).toBe(false);
  });

  it('the person\'s own token is judged as before', async () => {
    expect((await gql(key, 'mutation { createUserApiKey(label: "x") { __typename } }')).json.errors).toBeUndefined();
    expect((await gql(key, '{ myUserApiKeys { __typename } }', {}, { 'x-hadron-session': a.sessionId })).json.errors).toBeUndefined();
  });
});

describe('#1880 S3: a listed door gives the credential no more than its worker has (Ralion\'s security seat)', () => {
  const own = () => ({ db, userId: holder, roles: [], appId, sessionId: a.sessionId, workerCredential: { id: a.credentialId, sessionId: a.sessionId, workerId: a.workerId } }) as unknown as Context;
  const person = () => ({ db, userId: holder, roles: [] }) as unknown as Context;
  const runnable = async () => {
    const memory = await M.createMemory(null, { orgRef: orgId, name: `m-${generateId().slice(-6)}`, visibility: 'ORGANIZATION' }, person());
    const node = await db.node.create({ data: { memoryId: memory.id, loc: 'tasks:t', name: 't', content: 'do it', isRunnable: true } });
    return { id: node.id, urn: `hrn:node:${memory.urn.replace(/^(?:ama|hrn):mem:/, '')}:tasks:t` };
  };
  const RUN = 'mutation($n: String!, $a: ID!, $s: Boolean) { runTask(nodeRef: $n, appRef: $a, runAsSelf: $s) }';

  it('launches a manual run only where its holder may', async () => {
    const task = await runnable();
    expect((await gql(a.raw, RUN, { n: task.id, a: appId })).json.errors).toBeUndefined();
    expect(await db.appRun.count()).toBe(1);
    // Now a holder with no right to run the App: an organization contributor, no App member, no platform role.
    await db.user.update({ where: { id: holder }, data: { roles: ['READER'] } });
    await db.appMember.deleteMany({ where: { appId, userId: holder } });
    await db.orgMember.updateMany({ where: { userId: holder }, data: { role: 'CONTRIBUTOR' } });
    expect((await gql(a.raw, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    for (const token of [key, a.raw]) expect(codeOf(await gql(token, RUN, { n: task.id, a: appId }))).toBe('FORBIDDEN');
    expect(await db.appRun.count()).toBe(1);
  });

  it('never starts a run as its holder, at the table and behind it', async () => {
    const task = await runnable();
    const refused = await gql(a.raw, RUN, { n: task.id, a: appId, s: true });
    expect(refused.json.errors[0].extensions).toMatchObject({ code: 'FORBIDDEN', reason: 'WORKER_CREDENTIAL_SURFACE' });
    for (const mode of ['sessionless', 'sessionful'] as const) {
      expect(said(await tool(mode, a.raw, 'amalit_run_task', { urn: task.urn, appRef: appId, runAsSelf: true })), mode).toContain('[worker_credential_surface]');
    }
    // A door that sets it by itself (`importNode` into a personal memory) meets the resolver's own refusal.
    await expect(M.runTask({}, { nodeRef: task.id, appRef: appId, runAsSelf: true }, own())).rejects.toThrow(/may not start a run as its holder/);
    expect(await db.appRun.count()).toBe(0);
    expect((await gql(key, RUN, { n: task.id, a: appId, s: true })).json.errors).toBeUndefined();
    expect((await db.appRun.findFirstOrThrow()).userId).toBe(holder);
  });

  it('withdraws its own worker\'s question, never another worker\'s or the person\'s', async () => {
    const decider = (await db.user.create({ data: { handle: `dec-${generateId().slice(-6)}`, roles: [] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: decider, role: 'CONTRIBUTOR' } });
    const memory = await M.createMemory(null, { orgRef: orgId, name: `q-${generateId().slice(-6)}` }, person());
    const log = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', defaultDeciders: [decider] }, person())).row.id as string;
    const input = { title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } };
    const ask = async (token: string) => (await gql(token, 'mutation($l: ID!, $i: AskQuestionInput!) { askQuestion(logRef: $l, input: $i) { id } }', { l: log, i: input })).json.data.askQuestion.id as string;
    const row = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
    const withdraw = async (token: string, id: string) =>
      gql(token, 'mutation($r: ID!, $e: Int!) { withdrawQuestion(ref: $r, reason: "x", expectedRevision: $e) { id } }', { r: id, e: (await row(id)).revSeq });
    for (const other of [await ask(b.raw), await ask(key)]) {
      expect(codeOf(await withdraw(a.raw, other))).toBe('QUESTION_NOT_ASKER');
      for (const mode of ['sessionless', 'sessionful'] as const) {
        const r = await tool(mode, a.raw, 'amalit_withdraw_question', { ref: other, reason: 'x', expectedRevision: (await row(other)).revSeq });
        expect(said(r), mode).toContain('Only the asker of');
      }
      expect((await row(other)).data).toMatchObject({ status: 'open' });
      expect((await withdraw(key, other)).json.errors).toBeUndefined(); // the person's own token, as before
    }
    expect((await withdraw(a.raw, await ask(a.raw))).json.errors).toBeUndefined();
  }, 30_000); // some twenty requests over HTTP, near the default limit on a busy host

  it('withdraws its own worker\'s signing request, never another worker\'s or the person\'s', async () => {
    // By the resolver: the signing fields are served only where PASSKEY_SIGNING_ENABLED is on, and the table lists this one.
    const task = await runnable();
    const { memoryId } = await db.node.findUniqueOrThrow({ where: { id: task.id } });
    const request = async (by: { workerId: string; sessionId: string } | null) => (await db.$transaction((tx) => createSigningRequestInTransaction(tx, task.id, {
      memoryId, requester: { userId: holder, appId: null, workerId: by?.workerId ?? null, sessionId: by?.sessionId ?? null }, mayWrite: async () => true,
    }))).id;
    const state = async (id: string) => (await db.signingRequest.findUniqueOrThrow({ where: { id } })).state;
    for (const other of [await request(b), await request(null)]) {
      await expect(M.withdrawSigningRequest({}, { id: other }, own())).rejects.toMatchObject({ extensions: { code: 'SIGNING_REQUEST_NOT_REQUESTER' } });
      expect(await state(other)).toBe('open');
      await M.withdrawSigningRequest({}, { id: other }, person()); // the person's own token, as before
      expect(await state(other)).toBe('withdrawn');
    }
    const mine = await request(a);
    await M.withdrawSigningRequest({}, { id: mine }, own());
    expect(await state(mine)).toBe('withdrawn');
  });

  it('lists the memories its holder lists in that session, narrowed to its reach (S4)', async () => {
    await runnable();
    // #7701 item 13 (N2): memories that tell the two callers apart, which the holder lists and the credential must not: one
    // of another organization the holder belongs to, and the holder's own personal memory.
    const otherOrg = (await db.organization.create({ data: { name: 'elsewhere', urn: `wca-else-${generateId().slice(-6)}.test` } })).id;
    await db.orgMember.create({ data: { organizationId: otherOrg, userId: holder, role: 'ADMIN' } });
    const away = await M.createMemory(null, { orgRef: otherOrg, name: `away-${generateId().slice(-6)}`, visibility: 'ORGANIZATION' }, person());
    const mine = await db.memory.create({ data: { name: 'mine', urn: `wca-mine-${generateId().slice(-6)}.test:mine`, class: 'personal', userId: holder, ownerUserId: holder } });
    // #7999 item 6: PUBLIC knowledge of another organization is in the credential's reach to list (the rule admits it), so the
    // expected set below counts it; one is seeded so the expectation is not met by an empty case.
    const open = await db.memory.create({ data: { name: 'open', urn: `wca-open-${generateId().slice(-6)}.test:open`, organizationId: otherOrg, class: 'knowledge', visibility: 'PUBLIC' } });
    const list = async (token: string, headers = {}) => {
      const r = await gql(token, '{ memories { items { id } } }', {}, headers);
      expect(r.json.errors).toBeUndefined();
      // Sorted here, so the comparisons below do not depend on the order the list happens to come in (#7999 item 6).
      return r.json.data.memories.items.map((m: { id: string }) => m.id).sort();
    };
    const holders = await list(key, { 'x-amalit-session': a.sessionId });
    expect(holders.length).toBeGreaterThan(0);
    // #1880 S4 (QMG A): what the holder lists in the App's organization, without the holder's personal or private ones.
    const rows = await db.memory.findMany({ where: { id: { in: holders } }, select: { id: true, organizationId: true, class: true, userId: true, visibility: true } });
    const inReach = rows
      .filter((m) => (m.organizationId === orgId && !((m.class === 'personal' || m.class === 'private') && m.userId === holder))
        || (m.class === 'knowledge' && m.visibility === 'PUBLIC'))
      .map((m) => m.id).sort();
    expect(inReach.length).toBeGreaterThan(0);
    expect(holders).toEqual(expect.arrayContaining([away.id, mine.id, open.id]));
    const credentials = await list(a.raw);
    expect(credentials).toEqual(inReach);
    expect(credentials).toContain(open.id);
    expect(credentials).not.toContain(away.id);
    expect(credentials).not.toContain(mine.id);
  });

  it('owns its own session, not another of the same holder (behind the table)', () => {
    const session = (id: string) => ({ id, userId: holder, appId });
    expect([ownsSession(own(), session(a.sessionId)), ownsSession(own(), session(b.sessionId))]).toEqual([true, false]);
  });

  it('lists its holder\'s sessions of the App, not every person\'s', async () => {
    const stranger = (await db.user.create({ data: { handle: `str-${generateId().slice(-6)}`, roles: [] } })).id;
    const theirs = await db.session.create({ data: { id: generateId(), appId, userId: stranger, type: 'DEVELOPER' } });
    const ids = (await gql(a.raw, '{ sessions { id } }')).json.data.sessions.map((x: { id: string }) => x.id);
    expect(ids).toContain(a.sessionId);
    expect(ids).not.toContain(theirs.id);
  });

  it('resumes and drives its own session, not another of its holder\'s', async () => {
    expect(await lapsedResumeDecision(own(), b.sessionId)).toEqual({ verdict: 'REFUSED', reason: 'NOT_OWNER' });
    // #7701 item 13 (N2): the exact answer for its own session, which is live and the only one of its worker.
    expect(await lapsedResumeDecision(own(), a.sessionId)).toEqual({ verdict: 'OK' });
    const mark = (sessionRef: string) => markOwnTeamChatRead(own(), { appRef: appId, sessionRef, seq: 0 }).then(() => 'read', (e: Error) => e.message);
    const [mine, others] = [await mark(a.sessionId), await mark(b.sessionId)];
    expect(others).toMatch(/session/i);
    // Its own session passes the session gate and stops only at the Channel, which this call does not name.
    expect(mine).toBe('No readable registered Channel matches.');
  });

  it('starts an MCP connection without its holder\'s stored selection', async () => {
    const memory = await M.createMemory(null, { orgRef: orgId, name: 'chosen by the person' }, person());
    for (const clientKey of ['client-1', '']) await db.mcpSessionState.create({ data: { userId: holder, clientKey, memoryId: memory.id } });
    const whoami = async (token: string) => {
      delete process.env.MCP_SERVING_MODE;
      const init = await http('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { 'x-amalit-client-id': 'client-1' });
      const id = init.headers.get('mcp-session-id')!;
      return said(await http('/mcp', token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'amalit_whoami', arguments: {} } }, { 'x-amalit-client-id': 'client-1', 'mcp-session-id': id }));
    };
    expect(await whoami(key)).toContain('chosen by the person');
    expect(await whoami(a.raw)).toContain('active memory: none');
  });
});
