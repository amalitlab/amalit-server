/**
 * hadron-internal#203 (cor:dmo:050:12): a worker session's credential reads, lists and selects only the Agents and Apps
 * of the organization (or person) that owns its own App, on every surface that serves an Agent, even when its holder
 * reads more. Over the real HTTP server, on GraphQL and on MCP.
 *
 * Holder Leo is ADMIN of "home" and of "away", and a member of each organization's App. His worker Ann's credential is for
 * the App of "home". What Leo's own key gets on an Agent or App that does not exist is the answer the credential gets on
 * those of "away"; Leo's key reads them. A PUBLIC Agent stays readable to every caller.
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
import { agentRowReadable } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { sessionCredentialAgentWhere, sessionCredentialReachesAgent } from '../../modules/platform/lib/auth/sessionCredentialReach.js';
import { registerReadableAgents } from '../../modules/team/api/graphql/schema/registerReadableAgents2732.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

type Org = { orgId: string; urn: string; appId: string; appUrn: string; agentId: string; agentUrn: string; publicAgentId: string };

let server: Server, baseUrl: string;
let s: string, holder: string, key: string, cred: string;
let home: Org, away: Org;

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

/** An Agent of "away" not installed anywhere the credential reaches (the one of `org` is installed in its own App only). */
const awayAgent = async (name: string, data: Record<string, unknown> = {}) =>
  db.agent.create({ data: { organizationId: away.orgId, name, urn: `${away.urn}:${name.replace(/\s/g, '-')}`, ...data } });

const AGENT = 'query($a:ID!){agent(ref:$a){id name}}';
const AGENTS = 'query{agents(limit:50){total items{id}}}';
const AGENTS_OF = 'query($o:ID!){agents(orgRef:$o,limit:50){total items{id}}}';
const ids = (answer: string): string[] => (answer.match(/"id":"([^"]+)"/g) ?? []).map((m) => m.slice(6, -1)).sort();

/** The credential's request context as a direct gate call sees it: the holder, and the credential's row. */
const credentialCtx = async (): Promise<Context> => {
  const row = await db.workerSessionCredential.findFirstOrThrow({ where: { holderUserId: holder }, select: { id: true, sessionId: true, holderUserId: true, workerId: true } });
  return { db, userId: row.holderUserId, roles: ['READER'], workerCredential: { id: row.id, sessionId: row.sessionId, workerId: row.workerId } } as unknown as Context;
};
const agentRow = (id: string) => db.agent.findUniqueOrThrow({ where: { id } });

describe('hadron-internal#203: every Agent read and the App selector ask the credential\'s owner bound', () => {
  it('agentRowReadable (the one Agent read predicate): false for the credential on the Agent of "away", true on a PUBLIC one and its own; the holder without it reads all', async () => {
    const ctx = await credentialCtx();
    const asHolder = { db, userId: holder, roles: ['READER'] } as unknown as Context;
    expect(await agentRowReadable(ctx, await agentRow(away.agentId))).toBe(false);
    expect(await agentRowReadable(ctx, await agentRow(away.publicAgentId))).toBe(true);
    expect(await agentRowReadable(ctx, await agentRow(home.agentId))).toBe(true);
    for (const id of [away.agentId, away.publicAgentId, home.agentId]) expect(await agentRowReadable(asHolder, await agentRow(id))).toBe(true);
  }, 60_000);

  it('the rule\'s agentsReached, sessionCredentialReachesAgent and the list\'s where keep the same Agents (own, installed live, installed in an uninstalled or a deleted App, another owner\'s)', async () => {
    const live = await awayAgent('away live');
    const gone = await awayAgent('away gone');
    const deleted = await awayAgent('away deleted');
    await db.appAgent.create({ data: { appId: home.appId, agentId: live.id } });
    const old = await db.app.create({ data: { organizationId: home.orgId, name: 'old app', urn: `${home.urn}:old`, uninstalledAt: new Date() } });
    await db.appAgent.create({ data: { appId: old.id, agentId: gone.id } });
    const dead = await db.app.create({ data: { organizationId: home.orgId, name: 'dead app', urn: `${home.urn}:dead`, deletedAt: new Date() } });
    await db.appAgent.create({ data: { appId: dead.id, agentId: deleted.id } });
    const ctx = await credentialCtx();
    const all = await db.agent.findMany({ select: { id: true, organizationId: true, ownerUserId: true } });
    const kept = await platformMemoryAccessRules.sessionCredentialReach.agentsReached({ db, caller: ctx, agents: all });
    const pointwise = new Set<string>();
    for (const agent of all) if (await sessionCredentialReachesAgent(db, ctx.workerCredential!.id, agent)) pointwise.add(agent.id);
    const listed = (await db.agent.findMany({ where: (await sessionCredentialAgentWhere(db, ctx.workerCredential!.id))!, select: { id: true } })).map((a) => a.id);
    expect([...kept].sort()).toEqual([...pointwise].sort());
    expect(listed.sort()).toEqual([...kept].sort());
    expect([...kept].sort()).toEqual([home.agentId, home.publicAgentId, live.id].sort());
  }, 60_000);

  it('registerReadableAgents (the set-wise Agent gate): keeps no Agent of "away" but a PUBLIC one for the credential; the holder without it keeps all', async () => {
    const ctx = await credentialCtx();
    const asHolder = { db, userId: holder, roles: ['READER'] } as unknown as Context;
    const rows = await db.agent.findMany({ where: { id: { in: [away.agentId, away.publicAgentId, home.agentId] } }, select: { id: true, visibility: true, deletedAt: true, organizationId: true, ownerUserId: true } });
    const asCred = await registerReadableAgents(ctx, rows);
    expect([asCred(away.agentId), asCred(away.publicAgentId), asCred(home.agentId)]).toEqual([false, true, true]);
    const asIs = await registerReadableAgents(asHolder, rows);
    expect([asIs(away.agentId), asIs(away.publicAgentId), asIs(home.agentId)]).toEqual([true, true, true]);
  }, 60_000);

  it('agents: the credential lists and counts the Agents of "home" only; by orgRef "away" the empty page; Leo\'s key lists both', async () => {
    const own = [home.agentId, home.publicAgentId].sort();
    const listed = await graphql(cred, AGENTS);
    expect(ids(listed)).toEqual(own);
    expect(listed).toContain('"total":2');
    expect(await graphql(cred, AGENTS_OF, { o: away.orgId })).toBe('OK {"agents":{"total":0,"items":[]}}');
    expect(ids(await graphql(key, AGENTS))).toEqual([...own, away.agentId, away.publicAgentId].sort());
    expect(ids(await graphql(key, AGENTS_OF, { o: away.orgId }))).toEqual([away.agentId, away.publicAgentId].sort());
  }, 60_000);

  it('agents: an Agent of "away" installed in the credential\'s own App is listed, as agent(ref:) reads it', async () => {
    await db.appAgent.create({ data: { appId: home.appId, agentId: away.agentId } });
    expect(ids(await graphql(cred, AGENTS))).toEqual([home.agentId, home.publicAgentId, away.agentId].sort());
  }, 60_000);

  it('Organization.agents: the credential reads no organization at all (refused for any, its own App\'s included), so it lists no Agent of "away"; Leo\'s key lists them', async () => {
    const member = await awayAgent('away org', { visibility: 'ORGANIZATION' });
    const Q = 'query($o:ID!){organization(ref:$o){agents{id}}}';
    const refused = await graphql(cred, Q, { o: home.orgId });
    expect(refused).toMatch(/^FORBIDDEN: /);
    expect(await graphql(cred, Q, { o: away.orgId })).toBe(refused);
    expect(await graphql(key, Q, { o: away.orgId })).toContain(member.id);
  }, 60_000);

  it('Agent.imports (a nested Agent): the imported Agent of "away" is null for the credential; Leo\'s key reads it', async () => {
    await db.agentOrgGrant.create({ data: { orgId: home.orgId, agentId: away.agentId } });
    await db.agentImport.create({ data: { parentAgentId: home.agentId, importedAgentId: away.agentId, position: 0, agentOrgGrantOrgId: home.orgId, agentOrgGrantAgentId: away.agentId } });
    const Q = 'query($a:ID!){agent(ref:$a){imports{importedAgentId importedAgent{id}}}}';
    expect(await graphql(cred, Q, { a: home.agentId })).toBe(`OK {"agent":{"imports":[{"importedAgentId":"${away.agentId}","importedAgent":null}]}}`);
    expect(await graphql(key, Q, { a: home.agentId })).toBe(`OK {"agent":{"imports":[{"importedAgentId":"${away.agentId}","importedAgent":{"id":"${away.agentId}"}}]}}`);
  }, 60_000);

  it('Agent.extendedBy (the Agents read in one query): an Agent of "away" extending one of "home" is left out for the credential; Leo\'s key lists it', async () => {
    const ext = await awayAgent('away ext', { extendsAgentId: home.agentId });
    const Q = 'query($a:ID!){agent(ref:$a){extendedBy{items{id}}}}';
    expect(await graphql(cred, Q, { a: home.agentId })).not.toContain(ext.id);
    expect(await graphql(key, Q, { a: home.agentId })).toContain(ext.id);
  }, 60_000);

  it('agentAssets (requireReadableAgent, its only gate): the Agent of "away" answers the credential as no Agent does; Leo\'s key passes the gate', async () => {
    const Q = 'query($a:String!){agentAssets(agentUrn:$a){total}}';
    const absent = await graphql(cred, Q, { a: generateId() });
    expect(absent).toMatch(/^NOT_FOUND: |^AGENT_NOT_FOUND: /);
    expect((await graphql(cred, Q, { a: away.agentId })).replace(away.agentId, '<ref>')).toBe(absent.replace(/[0-9a-f]{32}/, '<ref>'));
    // Leo's key, and the credential on its own Agent, pass the gate (the asset op then answers on its own terms).
    expect(await graphql(key, Q, { a: away.agentId })).not.toBe(absent);
    expect(await graphql(cred, Q, { a: home.agentId })).not.toBe(absent);
  }, 60_000);

  it('resolveUrn: the Agent of "away" resolves to nothing for the credential, as an absent one; its PUBLIC one resolves; Leo\'s key resolves both', async () => {
    const Q = 'query($u:String!){resolveUrn(urn:$u){kind id}}';
    const absent = await graphql(cred, Q, { u: `hrn:agent:${away.urn}:absent` });
    expect(await graphql(cred, Q, { u: `hrn:agent:${away.agentUrn}` })).toBe(absent);
    expect(await graphql(cred, Q, { u: `hrn:agent:${away.urn}:pub` })).toContain(away.publicAgentId);
    expect(await graphql(key, Q, { u: `hrn:agent:${away.agentUrn}` })).toContain(away.agentId);
    expect(await graphql(cred, Q, { u: `hrn:agent:${home.agentUrn}` })).toContain(home.agentId);
  }, 60_000);

  it('the installed-Agent arm counts a live install only: an App of "home" that was uninstalled keeps no Agent of "away" readable', async () => {
    const old = await db.app.create({ data: { organizationId: home.orgId, name: 'old app', urn: `${home.urn}:old`, uninstalledAt: new Date() } });
    await db.appAgent.create({ data: { appId: old.id, agentId: away.agentId } });
    const absent = await graphql(cred, AGENT, { a: generateId() });
    expect(await graphql(cred, AGENT, { a: away.agentId })).toBe(absent);
    expect(ids(await graphql(cred, AGENTS))).not.toContain(away.agentId);
  }, 60_000);

  it('MCP amalit_set_active_app: refused to the credential whatever it names (an App of "away" by URN or name, a shared name, its own App), so no App is selected or listed as a candidate; Leo\'s key selects', async () => {
    await db.app.update({ where: { id: away.appId }, data: { name: 'shared' } });
    const shared = await db.app.create({ data: { organizationId: home.orgId, name: 'shared', urn: `${home.urn}:shared` } });
    await db.appMember.create({ data: { appId: shared.id, userId: holder, role: 'owner' } });
    const refused = await mcp(cred, 'amalit_set_active_app', { app: `hrn:app:${home.urn}:absent` });
    expect(refused).toMatch(/^\[worker_credential_surface\] /);
    for (const app of [`hrn:app:${away.appUrn}`, 'shared', `hrn:app:${home.appUrn}`]) expect(await mcp(cred, 'amalit_set_active_app', { app })).toBe(refused);
    expect(await mcp(key, 'amalit_set_active_app', { app: `hrn:app:${away.appUrn}` })).toMatch(/^Active App set to/);
    const both = await mcp(key, 'amalit_set_active_app', { app: 'shared' });
    expect(both).toContain(away.appUrn);
    expect(both).toContain(`${home.urn}:shared`);
  }, 60_000);

  it('a credential for a person\'s App reads and lists that person\'s Agent, and no Agent of the organization its holder administers', async () => {
    const pia = await personalApp(db, `pia203-${s}`);
    await db.orgMember.create({ data: { organizationId: away.orgId, userId: pia.user.id, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId: away.appId, userId: pia.user.id, role: 'member' } });
    const piaCred = await credentialFor(pia.app.id, pia.agent.id, pia.user.id, 'Pim');
    expect(await graphql(piaCred, AGENT, { a: pia.agent.id })).toMatch(new RegExp(`^OK \\{"agent":\\{"id":"${pia.agent.id}"`));
    expect(await graphql(piaCred, AGENT, { a: away.agentId })).toBe('OK {"agent":null}');
    const listed = await graphql(piaCred, AGENTS);
    expect(listed).toContain(pia.agent.id);
    expect(listed).not.toContain(away.agentId);
  }, 60_000);

  it('TeamRole.roleAgent: a role Agent of "away" that the App runs through an import (no install row) is null for the credential; Leo\'s key reads it', async () => {
    const team = await M.createAgent({}, { orgRef: home.orgId, name: 'Team Agent' }, { db, userId: holder, roles: ['READER'] } as Context);
    await db.appAgent.create({ data: { appId: home.appId, agentId: team.id } });
    await db.node.create({ data: { id: generateId(), memoryId: team.systemMemoryId, loc: 'roles:reviewer', name: 'reviewer', content: 'Reviewer.' } });
    const role = await awayAgent('away reviewer', { personaRole: 'reviewer', visibility: 'ORGANIZATION' });
    await db.agentOrgGrant.create({ data: { orgId: home.orgId, agentId: role.id, activatedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: team.id, importedAgentId: role.id, position: 0, agentOrgGrantOrgId: home.orgId, agentOrgGrantAgentId: role.id } });
    const Q = 'query($a:ID!,$t:ID){teamRoles(appRef:$a,teamAgentRef:$t){items{role roleAgent{id}}}}';
    expect(await graphql(key, Q, { a: home.appId, t: team.id })).toBe(`OK {"teamRoles":{"items":[{"role":"reviewer","roleAgent":{"id":"${role.id}"}}]}}`);
    expect(await graphql(cred, Q, { a: home.appId, t: team.id })).toBe('OK {"teamRoles":{"items":[{"role":"reviewer","roleAgent":null}]}}');
  }, 60_000);
});
