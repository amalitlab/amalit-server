/**
 * hadron-internal#213 (cor:dmo:050:12): the organization arm of the scope reads is bounded by the owner of the credential's
 * App, as #210 bounds the Agent and App arms: `scope`, `scopes`, `scopeExplain`, `amalit_list_scopes` and
 * `amalit_scope_explain`, over the real HTTP server. A person-owned App's organization is none; a platform-admin holder's
 * credential gets the bound like any other; a caller without the credential is unchanged.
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
import { canReadScope, readableScopesWhere } from '../../modules/core/lib/scopes.js';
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
const graphql = async (token: string, query: string, variables: Record<string, unknown> = {}): Promise<string> => {
  const r = await http('/graphql', token, { query, variables });
  return r?.errors?.length ? `${r.errors[0].extensions?.code}: ${r.errors[0].message}` : `OK ${JSON.stringify(r?.data)}`;
};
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
const NOT_FOUND = 'OK {"scope":null}';
const found = (id: string) => `OK {"scope":{"id":"${id}"}}`;

describe('hadron-internal#213: the organization arm of the scope reads is bounded by the credential\'s App owner', () => {
  it('scope(ref:): the scope of the other organization reads as one that does not exist; its own organization\'s reads; the holder\'s key reads both', async () => {
    expect(await graphql(cred, SCOPE, { r: awayScopes.org })).toBe(NOT_FOUND);
    expect(await graphql(cred, SCOPE, { r: homeScopes.org })).toBe(found(homeScopes.org));
    for (const id of [homeScopes.org, awayScopes.org]) expect(await graphql(key, SCOPE, { r: id })).toBe(found(id));
  }, 60_000);

  it('scopes: the list omits it and agrees with the point read for every organization scope', async () => {
    const listed = ids(await graphql(cred, SCOPES));
    expect(listed).not.toContain(awayScopes.org);
    expect(listed).toContain(homeScopes.org);
    for (const id of [homeScopes.org, awayScopes.org]) expect(listed.includes(id), id).toBe((await graphql(cred, SCOPE, { r: id })) === found(id));
    const asHolder = ids(await graphql(key, SCOPES));
    expect(asHolder).toEqual(expect.arrayContaining([homeScopes.org, awayScopes.org]));
  }, 60_000);

  it('scopes with an organization filter: empty for the other organization; the holder\'s key lists it', async () => {
    const Q = 'query($t:ScopeOwnerType,$r:ID){scopes(filter:{ownerType:$t,ownerRef:$r},limit:100){total items{id}}}';
    expect(await graphql(cred, Q, { t: 'ORGANIZATION', r: away.orgId })).toBe('OK {"scopes":{"total":0,"items":[]}}');
    expect(ids(await graphql(cred, Q, { t: 'ORGANIZATION', r: home.orgId }))).toEqual([homeScopes.org]);
    expect(ids(await graphql(key, Q, { t: 'ORGANIZATION', r: away.orgId }))).toEqual([awayScopes.org]);
  }, 60_000);

  it('scopeExplain and amalit_scope_explain: nothing for the other organization\'s scope, as for one that does not exist', async () => {
    expect(await graphql(cred, EXPLAIN, { r: awayScopes.org })).toBe('OK {"scopeExplain":null}');
    expect(await graphql(cred, EXPLAIN, { r: homeScopes.org })).toBe(`OK {"scopeExplain":{"scope":{"id":"${homeScopes.org}"}}}`);
    expect(await graphql(key, EXPLAIN, { r: awayScopes.org })).toBe(`OK {"scopeExplain":{"scope":{"id":"${awayScopes.org}"}}}`);
    const none = await mcp(cred, 'amalit_scope_explain', { scope: 'no-such-scope' });
    expect(await mcp(cred, 'amalit_scope_explain', { scope: awayScopes.org })).toBe(none);
    expect(await mcp(cred, 'amalit_scope_explain', { scope: homeScopes.org })).toContain(`id ${homeScopes.org}`);
    expect(await mcp(key, 'amalit_scope_explain', { scope: awayScopes.org })).toContain(`id ${awayScopes.org}`);
  }, 60_000);

  it('amalit_list_scopes: omits it, bare and by the organization filter; the holder\'s key lists it', async () => {
    expect(mcpIds(await mcp(cred, 'amalit_list_scopes', { limit: 100 }))).not.toContain(awayScopes.org);
    expect(mcpIds(await mcp(cred, 'amalit_list_scopes', { limit: 100 }))).toContain(homeScopes.org);
    expect(mcpIds(await mcp(cred, 'amalit_list_scopes', { ownerType: 'ORGANIZATION', ownerRef: away.orgId }))).toHaveLength(0);
    expect(mcpIds(await mcp(key, 'amalit_list_scopes', { ownerType: 'ORGANIZATION', ownerRef: away.orgId }))).toEqual([awayScopes.org]);
  }, 60_000);

  it('a person\'s App: Pat\'s credential reads no organization scope, whatever organizations he belongs to', async () => {
    const pat = await personalApp(db, `pat-${s}`);
    for (const o of [home, away]) await db.orgMember.create({ data: { organizationId: o.orgId, userId: pat.user.id, role: 'ADMIN' } });
    const patCred = await credentialFor(pat.app.id, pat.agent.id, pat.user.id, 'Pia');
    for (const id of [homeScopes.org, awayScopes.org]) {
      expect(await graphql(patCred, SCOPE, { r: id })).toBe(NOT_FOUND);
      expect(await graphql(patCred, EXPLAIN, { r: id })).toBe('OK {"scopeExplain":null}');
    }
    const listed = ids(await graphql(patCred, SCOPES));
    for (const id of [homeScopes.org, awayScopes.org]) expect(listed).not.toContain(id);
    const patKey = (await mintUserApiKey(db, { userId: pat.user.id, label: 't', createdBy: pat.user.id, issuedVia: 'portal' })).rawKey;
    for (const id of [homeScopes.org, awayScopes.org]) expect(await graphql(patKey, SCOPE, { r: id })).toBe(found(id));
  }, 60_000);

  it('the holder must still be a member: a credential of "home" whose holder left "home" reads no "home" scope', async () => {
    await db.orgMember.deleteMany({ where: { organizationId: home.orgId, userId: holder } });
    expect(await graphql(cred, SCOPE, { r: homeScopes.org })).toBe(NOT_FOUND);
    expect(ids(await graphql(cred, SCOPES))).not.toContain(homeScopes.org);
  }, 60_000);

  it('a platform administrator\'s credential is bounded like any other; the administrator\'s own key is unchanged', async () => {
    await db.user.update({ where: { id: holder }, data: { roles: ['ADMIN'] } });
    expect(await graphql(cred, SCOPE, { r: awayScopes.org })).toBe(NOT_FOUND);
    expect(await graphql(cred, EXPLAIN, { r: awayScopes.org })).toBe('OK {"scopeExplain":null}');
    const listed = ids(await graphql(cred, SCOPES));
    expect(listed).not.toContain(awayScopes.org);
    expect(listed).toContain(homeScopes.org);
    expect(await graphql(cred, SCOPE, { r: homeScopes.org })).toBe(found(homeScopes.org));
    expect(await graphql(key, SCOPE, { r: awayScopes.org })).toBe(found(awayScopes.org));
    expect(ids(await graphql(key, SCOPES))).toEqual(expect.arrayContaining([homeScopes.org, awayScopes.org]));
  }, 60_000);

  it('a caller without the credential is unchanged: a member reads the scopes of each of their organizations', async () => {
    for (const id of [homeScopes.org, awayScopes.org]) expect(await graphql(key, SCOPE, { r: id })).toBe(found(id));
  }, 60_000);
  it('a credential whose App is gone reads no organization scope: a soft-deleted App answers nothing, never the scope', async () => {
    await db.app.update({ where: { id: home.appId }, data: { deletedAt: new Date() } });
    for (const id of [homeScopes.org, awayScopes.org]) {
      expect(await graphql(cred, SCOPE, { r: id })).toBe(NOT_FOUND);
      expect(await graphql(cred, EXPLAIN, { r: id })).toBe('OK {"scopeExplain":null}');
    }
    expect(ids(await graphql(cred, SCOPES))).not.toContain(homeScopes.org);
    // The bound itself fails closed, whatever authentication does first (the gate called directly with the credential's context).
    const row = await db.workerSessionCredential.findFirstOrThrow({ where: { appId: home.appId }, select: { id: true } });
    const ctx = { db, userId: holder, roles: ['READER'], workerCredential: { id: row.id } } as unknown as Context;
    expect(await canReadScope(ctx, { organizationId: home.orgId, appId: null, agentId: null } as never)).toBe(false);
    expect((await db.scope.findMany({ where: await readableScopesWhere(ctx, [home.orgId, away.orgId]), select: { id: true } })).map((r) => r.id)).not.toContain(homeScopes.org);
  }, 60_000);

  it('impersonation is unchanged (no credential): a support view of "away" reads away\'s organization scope and nothing of "home", though the user is a member of both', async () => {
    const ctx = { db, userId: holder, roles: ['READER'], impersonation: { sessionId: generateId(), actorUserId: holder, orgId: away.orgId } } as unknown as Context;
    expect(await canReadScope(ctx, { organizationId: away.orgId, appId: null, agentId: null } as never)).toBe(true);
    expect(await canReadScope(ctx, { organizationId: home.orgId, appId: null, agentId: null } as never)).toBe(false);
    const listed = (await db.scope.findMany({ where: await readableScopesWhere(ctx, [away.orgId]), select: { id: true } })).map((r) => r.id);
    expect(listed).toContain(awayScopes.org);
    expect(listed).not.toContain(homeScopes.org);
    const plain = { db, userId: holder, roles: ['READER'] } as unknown as Context;
    for (const o of [home, away]) expect(await canReadScope(plain, { organizationId: o.orgId, appId: null, agentId: null } as never)).toBe(true);
    expect((await db.scope.findMany({ where: await readableScopesWhere(plain, [home.orgId, away.orgId]), select: { id: true } })).map((r) => r.id)).toEqual(expect.arrayContaining([homeScopes.org, awayScopes.org]));
  }, 60_000);
  it('the administrator arm itself is bounded: a credential context that carries the ADMIN role still reads only its App\'s organization (point and list)', async () => {
    const row = await db.workerSessionCredential.findFirstOrThrow({ where: { appId: home.appId }, select: { id: true } });
    const ctx = { db, userId: holder, roles: ['ADMIN'], workerCredential: { id: row.id } } as unknown as Context;
    expect(await canReadScope(ctx, { organizationId: away.orgId, appId: null, agentId: null } as never)).toBe(false);
    expect(await canReadScope(ctx, { organizationId: home.orgId, appId: null, agentId: null } as never)).toBe(true);
    const listed = (await db.scope.findMany({ where: await readableScopesWhere(ctx, [home.orgId, away.orgId]), select: { id: true } })).map((r) => r.id);
    expect(listed).toContain(homeScopes.org);
    expect(listed).not.toContain(awayScopes.org);
  }, 60_000);
});
