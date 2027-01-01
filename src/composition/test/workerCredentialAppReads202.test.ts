/**
 * hadron-internal#202 (cor:dmo:050:12): a worker session's credential reads and lists only the Apps and Agents of the
 * organization (or person) that owns its own App, even when its holder reads more. Over the real HTTP server, on GraphQL
 * and on MCP.
 *
 * Holder Leo is ADMIN of "home" and of "away", and a member of each organization's App. His worker Ann's credential is for
 * the App of "home". "elsewhere" is an organization Leo is not in: what Leo's own key gets there is the outsider's answer.
 * - `app(ref:)` and `canReadApp`: the credential on the App of "away" answers as Leo's key on the App of "elsewhere";
 *   Leo's key reads it; the credential reads its own App.
 * - `apps` (with and without `orgRef`) and MCP `amalit_list_apps`: the credential lists the App of "home" only, and
 *   counts only it; Leo's key lists both.
 * - `agent(ref:)`: the credential gets null for the Agent of "away", as for an Agent that does not exist; a PUBLIC Agent
 *   of "away" is read, as every caller reads it; Leo's key reads both.
 * - A credential for a person's App (Pia's) reads and lists Pia's App, and not the organization App Pia is a member of.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { canReadApp } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { sessionCredentialAppWhere, sessionCredentialAppsReached } from '../../modules/platform/lib/auth/sessionCredentialReach.js';
import { personalApp } from '../../modules/platform/test/personalAppFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

type Org = { orgId: string; appId: string; agentId: string; publicAgentId: string };

let server: Server, baseUrl: string;
let s: string, holder: string, key: string, cred: string;
let home: Org, away: Org, elsewhere: Org;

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

/** An organization with Leo as ADMIN (unless `outsider`), its App (Leo a member), an Agent of it and a PUBLIC one. */
async function org(name: string, outsider = false): Promise<Org> {
  const urn = `${name}-${s}.test`;
  const orgId = (await db.organization.create({ data: { name, urn } })).id;
  if (!outsider) await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  const appId = (await db.app.create({ data: { organizationId: orgId, name: `${name} app`, urn: `${urn}:app` } })).id;
  if (!outsider) await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: `${name} eng`, urn: `${urn}:eng` } });
  await serveAgentBootPrompt(db, agent.id, 'Boot.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  const publicAgentId = (await db.agent.create({ data: { organizationId: orgId, name: `${name} pub`, urn: `${urn}:pub`, visibility: 'PUBLIC' } })).id;
  await db.appAgent.create({ data: { appId, agentId: publicAgentId } });
  return { orgId, appId, agentId: agent.id, publicAgentId };
}

/** A worker session's credential for a worker of `appId` held by `userId`. */
async function credentialFor(appId: string, agentId: string, userId: string, name: string): Promise<string> {
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: userId },
  });
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: worker.id, appRef: appId } }, { db, userId, roles: ['READER'] } as Context);
  return S.credential(session) as string;
}

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  delete process.env.MCP_SERVING_MODE;
  await cleanDb(db);
  s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `leo-${s}`, roles: ['READER'] } })).id;
  home = await org('home');
  away = await org('away');
  elsewhere = await org('elsewhere', true);
  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  const { recordCredentialSwitchOn } = await import('../../modules/platform/lib/workerSessionCredential.js');
  await recordCredentialSwitchOn(db);
  cred = await credentialFor(home.appId, home.agentId, holder, 'Ann');
});

const http = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  try { return JSON.parse(data.length ? data[data.length - 1] : text); } catch { return null; }
};

/** A GraphQL answer as a caller can tell it apart: the first error's code and message, or the data. */
const graphql = async (token: string, query: string, variables: Record<string, unknown> = {}): Promise<string> => {
  const r = await http('/graphql', token, { query, variables });
  return r?.errors?.length ? `${r.errors[0].extensions?.code}: ${r.errors[0].message}` : `OK ${JSON.stringify(r?.data)}`;
};

/** An MCP tool's text, in a fresh MCP session of `token`. */
const mcp = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<string> => {
  const init = await fetch(baseUrl + '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
  });
  await init.text();
  const r = await http('/mcp', token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, { 'mcp-session-id': init.headers.get('mcp-session-id')! });
  return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
};

const APP = 'query($a:ID!){app(ref:$a){id name}}';
const APPS = 'query{apps(limit:50){total items{id}}}';
const APPS_OF = 'query($o:ID!){apps(orgRef:$o,limit:50){total items{id}}}';
const AGENT = 'query($a:ID!){agent(ref:$a){id name}}';
const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
/** The credential's request context as a direct gate call sees it: the holder, and the credential's row. */
const credentialCtx = async (): Promise<Context> => {
  const row = await db.workerSessionCredential.findFirstOrThrow({ where: { holderUserId: holder }, select: { id: true, sessionId: true, holderUserId: true, workerId: true } });
  return { db, userId: row.holderUserId, roles: ['READER'], workerCredential: { id: row.id, sessionId: row.sessionId, workerId: row.workerId } } as unknown as Context;
};

describe('hadron-internal#202: the App and Agent reads ask the credential\'s owner bound', () => {
  it('app(ref:): the App of "away" answers the credential as "elsewhere" answers Leo\'s key; Leo\'s key reads it; the credential reads its own', async () => {
    const outsider = await graphql(key, APP, { a: elsewhere.appId });
    expect(outsider).toBe('OK {"app":null}'); // hadron-internal#110: an App the caller may not read answers as missing
    expect(await graphql(cred, APP, { a: away.appId })).toBe(outsider);
    expect(await graphql(key, APP, { a: away.appId })).toBe(`OK {"app":{"id":"${away.appId}","name":"away app"}}`);
    expect(await graphql(cred, APP, { a: home.appId })).toBe(`OK {"app":{"id":"${home.appId}","name":"home app"}}`);
  }, 60_000);

  it('canReadApp: false for the credential on the App of "away", true on its own; the holder without it reads both', async () => {
    const ctx = await credentialCtx();
    const asHolder = { db, userId: holder, roles: ['READER'] } as unknown as Context;
    expect(await canReadApp(ctx, await appRow(away.appId))).toBe(false);
    expect(await canReadApp(ctx, await appRow(home.appId))).toBe(true);
    expect(await canReadApp(asHolder, await appRow(away.appId))).toBe(true);
    expect(await canReadApp(asHolder, await appRow(home.appId))).toBe(true);
  }, 60_000);

  it('apps: the credential lists and counts the App of "home" only; by orgRef "away" it gets the empty page; Leo\'s key lists both', async () => {
    expect(await graphql(cred, APPS)).toBe(`OK {"apps":{"total":1,"items":[{"id":"${home.appId}"}]}}`);
    expect(await graphql(cred, APPS_OF, { o: away.orgId })).toBe('OK {"apps":{"total":0,"items":[]}}');
    expect(await graphql(cred, APPS_OF, { o: home.orgId })).toBe(`OK {"apps":{"total":1,"items":[{"id":"${home.appId}"}]}}`);
    const both = await graphql(key, APPS);
    expect(both).toContain(away.appId);
    expect(both).toContain(home.appId);
    expect(await graphql(key, APPS_OF, { o: away.orgId })).toBe(`OK {"apps":{"total":1,"items":[{"id":"${away.appId}"}]}}`);
  }, 60_000);

  it('MCP amalit_list_apps: the credential lists the App of "home" only; Leo\'s key lists both', async () => {
    const listed = await mcp(cred, 'amalit_list_apps');
    expect(listed).toContain(`home-${s}.test:app`);
    expect(listed).not.toContain(`away-${s}.test:app`);
    expect(listed).toMatch(/^1 accessible app:/);
    const both = await mcp(key, 'amalit_list_apps');
    expect(both).toContain(`home-${s}.test:app`);
    expect(both).toContain(`away-${s}.test:app`);
  }, 60_000);

  it('agent(ref:): null for the credential on the Agent of "away", as for no Agent; a PUBLIC one and its own are read; Leo\'s key reads all', async () => {
    const absent = await graphql(cred, AGENT, { a: generateId() });
    expect(absent).toBe('OK {"agent":null}');
    expect(await graphql(cred, AGENT, { a: away.agentId })).toBe(absent);
    expect(await graphql(cred, AGENT, { a: away.publicAgentId })).toBe(`OK {"agent":{"id":"${away.publicAgentId}","name":"away pub"}}`);
    expect(await graphql(cred, AGENT, { a: home.agentId })).toBe(`OK {"agent":{"id":"${home.agentId}","name":"home eng"}}`);
    expect(await graphql(key, AGENT, { a: away.agentId })).toBe(`OK {"agent":{"id":"${away.agentId}","name":"away eng"}}`);
    // The Agent of "away" once installed in the credential's own App (an Agent of another owner its App runs) is read.
    await db.appAgent.create({ data: { appId: home.appId, agentId: away.agentId } });
    expect(await graphql(cred, AGENT, { a: away.agentId })).toBe(`OK {"agent":{"id":"${away.agentId}","name":"away eng"}}`);
  }, 60_000);

  it('a credential for a person\'s App reads and lists that App, and not the organization App its holder is a member of', async () => {
    const pia = await personalApp(db, `pia202-${s}`);
    await db.orgMember.create({ data: { organizationId: away.orgId, userId: pia.user.id, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId: away.appId, userId: pia.user.id, role: 'member' } });
    await db.appMember.upsert({ where: { appId_userId: { appId: pia.app.id, userId: pia.user.id } }, update: {}, create: { appId: pia.app.id, userId: pia.user.id, role: 'owner' } });
    const piaCred = await credentialFor(pia.app.id, pia.agent.id, pia.user.id, 'Pim');
    expect(await graphql(piaCred, APP, { a: pia.app.id })).toMatch(/^OK \{"app":\{"id":/);
    expect(await graphql(piaCred, APP, { a: away.appId })).toBe('OK {"app":null}');
    expect(await graphql(piaCred, APPS)).toBe(`OK {"apps":{"total":1,"items":[{"id":"${pia.app.id}"}]}}`);
    const listed = await mcp(piaCred, 'amalit_list_apps');
    expect(listed).toMatch(/^1 accessible app:/);
    expect(listed).not.toContain(`away-${s}.test:app`);
  }, 60_000);

  it('Agent.apps under a PUBLIC Agent of "away": the credential gets no App of "away"; Leo\'s key gets it', async () => {
    const NESTED = 'query($a:ID!){agent(ref:$a){id apps{id}}}';
    expect(await graphql(cred, NESTED, { a: away.publicAgentId })).toBe(`OK {"agent":{"id":"${away.publicAgentId}","apps":[]}}`);
    expect(await graphql(key, NESTED, { a: away.publicAgentId })).toBe(`OK {"agent":{"id":"${away.publicAgentId}","apps":[{"id":"${away.appId}"}]}}`);
    expect(await graphql(cred, NESTED, { a: home.publicAgentId })).toBe(`OK {"agent":{"id":"${home.publicAgentId}","apps":[{"id":"${home.appId}"}]}}`);
  }, 60_000);

  it('the apps list\'s owner clause keeps exactly the Apps the credential reaches, for an organization\'s and a person\'s credential', async () => {
    const pia = await personalApp(db, `pia202w-${s}`);
    await db.appMember.upsert({ where: { appId_userId: { appId: pia.app.id, userId: pia.user.id } }, update: {}, create: { appId: pia.app.id, userId: pia.user.id, role: 'owner' } });
    await credentialFor(pia.app.id, pia.agent.id, pia.user.id, 'Pom');
    const all = await db.app.findMany({ select: { id: true, organizationId: true, ownerUserId: true } });
    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
    for (const holderId of [holder, pia.user.id]) {
      const { id } = await db.workerSessionCredential.findFirstOrThrow({ where: { holderUserId: holderId }, select: { id: true } });
      const where = await sessionCredentialAppWhere(db, id);
      const listed = await db.app.findMany({ where: where!, select: { id: true } });
      expect(ids(listed), `holder ${holderId}`).toEqual(ids(await sessionCredentialAppsReached(db, id, all)));
      expect(listed.length).toBe(1);
    }
  }, 60_000);
});
