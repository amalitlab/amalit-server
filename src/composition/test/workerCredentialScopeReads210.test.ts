/**
 * hadron-internal#210 (cor:dmo:050:12, as hadron-internal#202 and #203 for Apps and Agents): every read through a worker
 * session's credential is bounded to the owner of the worker's App, and that holds for the scope reads: `scope`, `scopes`,
 * `scopeExplain`, `amalit_list_scopes` and `amalit_scope_explain`. Over the real HTTP server, on GraphQL and on MCP.
 *
 * Holder Leo is ADMIN of "home" and of "away" and a member of each organization's App. His worker Ann's credential is for
 * the App of "home". A scope of "away"'s App or Agent reads as the scope that does not exist; Leo's own key reads it. A PUBLIC
 * Agent's scope stays readable to every caller. Pat owns an App as a person: his credential reads the scopes of his App and
 * his Agent, and none of an organization he also belongs to.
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
import { personalApp } from '../../modules/platform/test/personalAppFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

type Org = { orgId: string; urn: string; appId: string; appUrn: string; agentId: string; agentUrn: string; publicAgentId: string };
type Scopes = { org: string; app: string; agent: string; publicAgent: string };

let server: Server, baseUrl: string;
let s: string, holder: string, key: string, cred: string;
let home: Org, away: Org;
let homeScopes: Scopes, awayScopes: Scopes;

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

/** An organization with Leo as ADMIN, its App (Leo a member), an Agent of it and a PUBLIC one, both installed in it. */
async function org(name: string): Promise<Org> {
  const urn = `${name}-${s}.test`;
  const orgId = (await db.organization.create({ data: { name, urn } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: orgId, name: `${name} app`, urn: `${urn}:app` } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: `${name} eng`, urn: `${urn}:eng` } });
  await serveAgentBootPrompt(db, agent.id, 'Boot.');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const publicAgentId = (await db.agent.create({ data: { organizationId: orgId, name: `${name} pub`, urn: `${urn}:pub`, visibility: 'PUBLIC' } })).id;
  await db.appAgent.create({ data: { appId: app.id, agentId: publicAgentId } });
  return { orgId, urn, appId: app.id, appUrn: app.urn, agentId: agent.id, agentUrn: agent.urn, publicAgentId };
}

/** One scope of each owner kind of `o`, named `<prefix>-<kind>`. */
async function scopesOf(o: Org, prefix: string): Promise<Scopes> {
  const make = async (kind: string, owner: Record<string, string>) => (await db.scope.create({ data: { name: `${prefix}-${kind}`, ...owner } })).id;
  return {
    org: await make('org', { organizationId: o.orgId }),
    app: await make('app', { appId: o.appId }),
    agent: await make('agent', { agentId: o.agentId }),
    publicAgent: await make('pub', { agentId: o.publicAgentId }),
  };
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
  homeScopes = await scopesOf(home, 'home');
  awayScopes = await scopesOf(away, 'away');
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

const SCOPE = 'query($r:ID!){scope(ref:$r){id}}';
const SCOPES = 'query{scopes(limit:100){total items{id}}}';
const EXPLAIN = 'query($r:ID!){scopeExplain(scopeRef:$r){scope{id}}}';
const ids = (answer: string): string[] => (answer.match(/"id":"([^"]+)"/g) ?? []).map((m) => m.slice(6, -1)).sort();
const mcpIds = (text: string): string[] => (text.match(/ id ([a-z0-9]+)/g) ?? []).map((m) => m.slice(4)).sort();

/** The scopes of "away" the credential must not read: its App's, its Agent's (not installed in the credential's App). */
const outside = () => [awayScopes.app, awayScopes.agent];
const NOT_FOUND = 'OK {"scope":null}';

describe('hadron-internal#210: the scope reads ask the credential\'s owner bound, for the Agent and the App owner kinds', () => {
  it('scope(ref:): null for the scope of an App or an Agent of "away"; its own, its Agents\' and a PUBLIC Agent\'s read; Leo\'s key reads all', async () => {
    for (const id of outside()) expect(await graphql(cred, SCOPE, { r: id })).toBe(NOT_FOUND);
    for (const id of [homeScopes.app, homeScopes.agent, homeScopes.publicAgent, awayScopes.publicAgent]) {
      expect(await graphql(cred, SCOPE, { r: id })).toBe(`OK {"scope":{"id":"${id}"}}`);
    }
    for (const id of [...outside(), homeScopes.app, homeScopes.agent, awayScopes.publicAgent]) expect(await graphql(key, SCOPE, { r: id })).toBe(`OK {"scope":{"id":"${id}"}}`);
  }, 60_000);

  it('scopes: the list omits them, and agrees with the point read for every scope', async () => {
    const listed = ids(await graphql(cred, SCOPES));
    for (const id of outside()) expect(listed).not.toContain(id);
    const all = [homeScopes.app, homeScopes.agent, homeScopes.publicAgent, awayScopes.app, awayScopes.agent, awayScopes.publicAgent];
    for (const id of all) expect(listed.includes(id), id).toBe((await graphql(cred, SCOPE, { r: id })) !== NOT_FOUND);
    expect(listed).toEqual(expect.arrayContaining([homeScopes.app, homeScopes.agent, homeScopes.publicAgent, awayScopes.publicAgent]));
    const asHolder = ids(await graphql(key, SCOPES));
    for (const id of all) expect(asHolder).toContain(id);
  }, 60_000);

  it('scopes with an owner filter: the page is empty for an App or an Agent of "away"; Leo\'s key lists theirs', async () => {
    const Q = 'query($t:ScopeOwnerType,$r:ID){scopes(filter:{ownerType:$t,ownerRef:$r},limit:100){total items{id}}}';
    expect(await graphql(cred, Q, { t: 'APP', r: away.appId })).toBe('OK {"scopes":{"total":0,"items":[]}}');
    expect(await graphql(cred, Q, { t: 'AGENT', r: away.agentId })).toBe('OK {"scopes":{"total":0,"items":[]}}');
    expect(ids(await graphql(key, Q, { t: 'APP', r: away.appId }))).toEqual([awayScopes.app]);
    expect(ids(await graphql(key, Q, { t: 'AGENT', r: away.agentId }))).toEqual([awayScopes.agent]);
  }, 60_000);

  it('scopeExplain: null for them, as for a scope that does not exist; its own and a PUBLIC Agent\'s explain', async () => {
    for (const id of outside()) expect(await graphql(cred, EXPLAIN, { r: id })).toBe('OK {"scopeExplain":null}');
    expect(await graphql(cred, EXPLAIN, { r: 'no-such-scope' })).toBe('OK {"scopeExplain":null}');
    for (const id of [homeScopes.app, homeScopes.agent, awayScopes.publicAgent]) expect(await graphql(cred, EXPLAIN, { r: id })).toBe(`OK {"scopeExplain":{"scope":{"id":"${id}"}}}`);
    for (const id of outside()) expect(await graphql(key, EXPLAIN, { r: id })).toBe(`OK {"scopeExplain":{"scope":{"id":"${id}"}}}`);
  }, 60_000);

  it('amalit_scope_explain: no readable scope for them; Leo\'s key explains them', async () => {
    const none = await mcp(cred, 'amalit_scope_explain', { scope: 'no-such-scope' });
    for (const id of outside()) {
      expect(await mcp(cred, 'amalit_scope_explain', { scope: id })).toBe(none);
      expect(await mcp(key, 'amalit_scope_explain', { scope: id })).toContain(`id ${id}`);
    }
    expect(await mcp(cred, 'amalit_scope_explain', { scope: homeScopes.agent })).toContain(`id ${homeScopes.agent}`);
    expect(await mcp(cred, 'amalit_scope_explain', { scope: awayScopes.publicAgent })).toContain(`id ${awayScopes.publicAgent}`);
  }, 60_000);

  it('amalit_list_scopes: omits them, by the App filter and by the owner filter; Leo\'s key lists them', async () => {
    const byOwner = (type: string, ref: string) => ({ ownerType: type, ownerRef: ref });
    const own = await mcp(cred, 'amalit_list_scopes', { app: home.appId });
    for (const id of outside()) expect(mcpIds(own)).not.toContain(id);
    expect(mcpIds(own)).toEqual(expect.arrayContaining([homeScopes.app, homeScopes.agent]));
    const bare = await mcp(cred, 'amalit_list_scopes', { limit: 100 });
    for (const id of outside()) expect(mcpIds(bare)).not.toContain(id);
    for (const [type, ref] of [['APP', away.appId], ['AGENT', away.agentId]]) {
      const listed = await mcp(cred, 'amalit_list_scopes', byOwner(type!, ref!));
      for (const id of outside()) expect(mcpIds(listed)).not.toContain(id);
      expect(mcpIds(await mcp(key, 'amalit_list_scopes', byOwner(type!, ref!)))).toHaveLength(1);
    }
  }, 60_000);

  it('an Agent of "away" installed in the credential\'s own App: its scope is read, listed and explained (as agent(ref:) reads it)', async () => {
    await db.appAgent.create({ data: { appId: home.appId, agentId: away.agentId } });
    expect(await graphql(cred, SCOPE, { r: awayScopes.agent })).toBe(`OK {"scope":{"id":"${awayScopes.agent}"}}`);
    expect(ids(await graphql(cred, SCOPES))).toContain(awayScopes.agent);
    expect(await graphql(cred, EXPLAIN, { r: awayScopes.agent })).toBe(`OK {"scopeExplain":{"scope":{"id":"${awayScopes.agent}"}}}`);
  }, 60_000);

  it('a person\'s App: Pat\'s credential reads the scopes of his App and his Agent, and none of an organization he also belongs to', async () => {
    const pat = await personalApp(db, `pat-${s}`);
    await db.orgMember.create({ data: { organizationId: away.orgId, userId: pat.user.id, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId: away.appId, userId: pat.user.id, role: 'owner' } });
    const own = [(await db.scope.create({ data: { name: 'pat-app', appId: pat.app.id } })).id, (await db.scope.create({ data: { name: 'pat-agent', agentId: pat.agent.id } })).id];
    const patCred = await credentialFor(pat.app.id, pat.agent.id, pat.user.id, 'Pia');
    for (const id of own) {
      expect(await graphql(patCred, SCOPE, { r: id })).toBe(`OK {"scope":{"id":"${id}"}}`);
      expect(await graphql(patCred, EXPLAIN, { r: id })).toBe(`OK {"scopeExplain":{"scope":{"id":"${id}"}}}`);
    }
    const listed = ids(await graphql(patCred, SCOPES));
    expect(listed).toEqual(expect.arrayContaining(own));
    for (const id of outside()) {
      expect(listed).not.toContain(id);
      expect(await graphql(patCred, SCOPE, { r: id })).toBe(NOT_FOUND);
    }
  }, 60_000);

  it('a second App of "home": the point read, scopeExplain and the list agree on its scope, and on the one of an App of "away" beside it', async () => {
    const second = await db.app.create({ data: { organizationId: home.orgId, name: 'home app 2', urn: `${home.urn}:app2` } });
    await db.appMember.create({ data: { appId: second.id, userId: holder, role: 'owner' } });
    const mine = (await db.scope.create({ data: { name: 'home-app2', appId: second.id } })).id;
    const listed = ids(await graphql(cred, SCOPES));
    expect(listed).toContain(mine);
    expect(await graphql(cred, SCOPE, { r: mine })).toBe(`OK {"scope":{"id":"${mine}"}}`);
    expect(await graphql(cred, EXPLAIN, { r: mine })).toBe(`OK {"scopeExplain":{"scope":{"id":"${mine}"}}}`);
    for (const id of [mine, homeScopes.app, awayScopes.app]) expect(listed.includes(id), id).toBe((await graphql(cred, SCOPE, { r: id })) === `OK {"scope":{"id":"${id}"}}`);
  }, 60_000);

  it('the credential of a platform administrator is bounded all the same: no scope of "away" on the point read, scopeExplain or the list', async () => {
    await db.user.update({ where: { id: holder }, data: { roles: ['ADMIN'] } });
    for (const id of outside()) {
      expect(await graphql(cred, SCOPE, { r: id })).toBe(NOT_FOUND);
      expect(await graphql(cred, EXPLAIN, { r: id })).toBe('OK {"scopeExplain":null}');
    }
    const listed = ids(await graphql(cred, SCOPES));
    for (const id of outside()) expect(listed).not.toContain(id);
    expect(listed).toEqual(expect.arrayContaining([homeScopes.app, homeScopes.agent, homeScopes.publicAgent]));
    for (const id of outside()) expect(await graphql(key, SCOPE, { r: id })).toBe(`OK {"scope":{"id":"${id}"}}`);
  }, 60_000);

  it('a caller without the credential is unchanged: the holder\'s key, and a platform administrator\'s, read every scope of both kinds', async () => {
    await db.user.update({ where: { id: holder }, data: { roles: ['ADMIN'] } });
    const all = [homeScopes.app, homeScopes.agent, awayScopes.app, awayScopes.agent];
    expect(ids(await graphql(key, SCOPES))).toEqual(expect.arrayContaining(all));
    for (const id of all) expect(await graphql(key, SCOPE, { r: id })).toBe(`OK {"scope":{"id":"${id}"}}`);
  }, 60_000);
});
