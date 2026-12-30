/**
 * hadron-internal#207 (cor:dmo:050:12): a worker session's credential searches, on GraphQL `globalSearch` and MCP
 * `amalit_search`, only what belongs to the organization (or person) that owns its own App, for every kind the search
 * returns, even when its holder reads more. Over the real HTTP server.
 *
 * Holder Leo is ADMIN of "home" and of "away" and a member of each organization's App. His worker Ann's credential is for
 * the App of "home". Each organization has one of every kind, named with the run's token. Leo's own key finds both
 * organizations' things by name, URN and id; the credential finds those of "home", all of them, and none of "away". An
 * organization that any signed-in caller may discover (listed on the marketplace) stays findable by the credential too.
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
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { globalSearch } from '../../modules/platform/lib/global-search/index.js';
import { ALL_ENTITY_TYPES } from '../../modules/platform/lib/global-search/types.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

// Every kind the engine returns: a new adapter shows up here, and its pins fail until it is bounded.
const KINDS = ALL_ENTITY_TYPES;
type Kind = (typeof KINDS)[number];
type Thing = { kind: Kind; id: string; label: string };
type Org = { orgId: string; appId: string; agentId: string; things: Thing[] };

let server: Server, baseUrl: string;
let s: string, token: string, holder: string, key: string, cred: string;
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

/**
 * An organization with Leo as ADMIN and one of every kind, each named with the run's token: its App (Leo a member), an
 * Agent, a knowledge memory with a node, three AI configs (owned by the organization, the App and the Agent), a member
 * who belongs to it alone, and a task in the App. Nothing in it is PUBLIC, so it is not discoverable.
 */
async function org(name: string): Promise<Org> {
  const urn = `${name}-${s}.test`;
  const orgId = (await db.organization.create({ data: { name: `${token} ${name} org`, urn } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: orgId, name: `${token} ${name} app`, urn: `${urn}:app` } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: orgId, name: `${token} ${name} eng`, urn: `${urn}:eng`, visibility: 'ORGANIZATION' } });
  await serveAgentBootPrompt(db, agent.id, 'Boot.');
  const memory = await db.memory.create({
    data: { organizationId: orgId, urn: `${urn}:kb`, name: `${token} ${name} kb`, class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  const node = await db.node.create({ data: { memoryId: memory.id, loc: `${token}-${name}-note`, name: `${token} ${name} note`, tags: [] } });
  const config = (owner: Record<string, string>, of: string) =>
    db.aiServiceConfig.create({ data: { name: `${token}-${name}-${of}`, provider: 'anthropic', model: 'm', ...owner } });
  const configs = [await config({ organizationId: orgId }, 'org'), await config({ appId: app.id }, 'app'), await config({ agentId: agent.id }, 'agent')];
  const member = await db.user.create({ data: { handle: `${token}-${name}-zed`, name: `Zed ${token} ${name}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: member.id, role: 'CONTRIBUTOR' } });
  const task = await db.agentTask.create({ data: { id: generateId(), appId: app.id, title: `${token} ${name} task`, ownerUserId: holder } });
  const things: Thing[] = [
    { kind: 'organization', id: orgId, label: `${token} ${name} org` },
    { kind: 'memory', id: memory.id, label: `${token} ${name} kb` },
    { kind: 'node', id: node.id, label: `${token} ${name} note` },
    { kind: 'agent', id: agent.id, label: `${token} ${name} eng` },
    { kind: 'app', id: app.id, label: `${token} ${name} app` },
    ...configs.map((c) => ({ kind: 'aiServiceConfig' as const, id: c.id, label: c.name })),
    { kind: 'user', id: member.id, label: member.handle! },
    { kind: 'agentTask', id: task.id, label: `${token} ${name} task` },
  ];
  return { orgId, appId: app.id, agentId: agent.id, things };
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
  s = generateId().slice(-8).toLowerCase();
  token = `zq${s}`;
  holder = (await db.user.create({ data: { handle: `leo-${s}`, roles: ['READER'] } })).id;
  home = await org('home');
  away = await org('away');
  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  const { recordCredentialSwitchOn } = await import('../../modules/platform/lib/workerSessionCredential.js');
  await recordCredentialSwitchOn(db);
  cred = await credentialFor(home.appId, home.agentId, holder, 'Ann');
});

const http = async (path: string, auth: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${auth}`, ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  try { return JSON.parse(data.length ? data[data.length - 1] : text); } catch { return null; }
};

type Hit = { entityType: Kind; id: string; urn: string | null; name: string | null };
const SEARCH = 'query($q:String!,$t:[SearchEntityType!],$f:[SearchField!]){globalSearch(query:$q,entityTypes:$t,fields:$f,limit:200){total hits{entityType id urn name}}}';

/** The GraphQL search's hits, or the error that refused it. */
async function graphqlSearch(auth: string, q: string, kind: Kind, field: 'name' | 'urn' | 'pk'): Promise<Hit[]> {
  const r = await http('/graphql', auth, { query: SEARCH, variables: { q, t: [kind], f: [field] } });
  if (r?.errors?.length) throw new Error(`${r.errors[0].extensions?.code}: ${r.errors[0].message}`);
  return r.data.globalSearch.hits as Hit[];
}

/**
 * The MCP search's hit lines, in a fresh MCP session of `auth`. `org` selects the active organization first (the holder
 * belongs to two, so without one an org-scoped search refuses); `scope` is the search's own `scope` argument.
 */
async function mcpSearch(
  auth: string, q: string, kind: Kind, field: 'name' | 'urn' | 'pk', opts: { org?: string; scope?: string } = {},
): Promise<string> {
  const init = await fetch(baseUrl + '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${auth}` },
  });
  await init.text();
  const session = { 'mcp-session-id': init.headers.get('mcp-session-id')! };
  const call = async (id: number, name: string, args: Record<string, unknown>): Promise<string> => {
    const r = await http('/mcp', auth, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, session);
    return r?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r?.error);
  };
  if (opts.org) await call(6, 'amalit_set_active_org', { org: opts.org });
  const text = await call(7, 'amalit_search', { query: q, entityTypes: [kind], fields: [field], limit: 200, ...(opts.scope ? { scope: opts.scope } : {}) });
  if (!/\bresults? for "/.test(text)) throw new Error(`amalit_search refused: ${text}`);
  // Only the hit lines: a search with no result echoes the query, which names the thing.
  return text.split('\n').filter((line) => line.startsWith('- [')).join('\n');
}

const of = (o: Org, kind: Kind) => o.things.filter((t) => t.kind === kind);

/** The URN a thing is served under, as the holder's own name search returns it (null for one with none). */
async function urnOf(thing: Thing): Promise<string | null> {
  const hit = (await graphqlSearch(key, thing.label, thing.kind, 'name')).find((h) => h.id === thing.id);
  if (!hit) throw new Error(`fixture: the holder's key does not find ${thing.kind} ${thing.label}`);
  return hit.urn;
}

/** Every way to name a thing in a search: its name, its URN when it has one, and its id. */
async function queriesFor(thing: Thing): Promise<{ field: 'name' | 'urn' | 'pk'; q: string }[]> {
  const urn = await urnOf(thing);
  // A task is matched on its title, handle and URN only (cor:api:050:02): it has no `pk` search.
  const pk = thing.kind === 'agentTask' ? [] : [{ field: 'pk' as const, q: thing.id }];
  return [{ field: 'name', q: thing.label }, ...(urn ? [{ field: 'urn' as const, q: urn }] : []), ...pk];
}

describe('hadron-internal#207: a worker session credential searches only within its own App\'s owner', () => {
  it('the holder\'s own key finds every kind of both organizations by name, URN and id (the fixture, and the non-credential caller unchanged)', async () => {
    for (const o of [home, away]) {
      for (const thing of o.things) {
        for (const { field, q } of await queriesFor(thing)) {
          expect((await graphqlSearch(key, q, thing.kind, field)).map((h) => h.id), `${thing.kind} by ${field} on GraphQL`).toContain(thing.id);
          if (thing.kind === 'agentTask') continue;
          const text = await mcpSearch(key, q, thing.kind, field, { org: o.orgId });
          expect(text, `${thing.kind} by ${field} on MCP`).toContain((await urnOf(thing)) ?? thing.id);
        }
      }
    }
  }, 120_000);

  it.each(KINDS)('GraphQL globalSearch, %s: the credential finds none of "away" by name, URN or id, and all of "home"', async (kind) => {
    for (const thing of of(away, kind)) {
      for (const { field, q } of await queriesFor(thing)) {
        const hits = await graphqlSearch(cred, q, kind, field);
        expect(hits.map((h) => h.id), `away ${kind} by ${field}`).not.toContain(thing.id);
      }
    }
    for (const thing of of(home, kind)) {
      for (const { field, q } of await queriesFor(thing)) {
        expect((await graphqlSearch(cred, q, kind, field)).map((h) => h.id), `home ${kind} by ${field}`).toContain(thing.id);
      }
    }
    // One name search for the run's token: every thing of "home" of this kind, nothing of "away".
    const all = (await graphqlSearch(cred, token, kind, 'name')).map((h) => h.id);
    expect(all.filter((id) => away.things.some((t) => t.id === id))).toEqual([]);
    expect(all).toEqual(expect.arrayContaining(of(home, kind).map((t) => t.id)));
  }, 120_000);

  // MCP runs the memory and node kinds under its scope ladder: with no scope named, a credential searches its App's
  // memories; `global` searches its App's organization. Both are asked; "home"'s memory is attached to no App, so
  // completeness is judged under `global`.
  it.each(KINDS.filter((k) => k !== 'agentTask'))('MCP amalit_search, %s: the credential finds none of "away" by name, URN or id, and all of "home"', async (kind) => {
    const scoped = kind === 'memory' || kind === 'node';
    for (const thing of of(away, kind)) {
      const urn = await urnOf(thing);
      for (const { field, q } of await queriesFor(thing)) {
        for (const scope of scoped ? [undefined, 'global'] : [undefined]) {
          const text = await mcpSearch(cred, q, kind, field, { scope });
          expect(text, `away ${kind} by ${field}, scope ${scope}`).not.toContain(urn ?? thing.id);
          expect(text, `away ${kind} by ${field}, scope ${scope}`).not.toContain(thing.id);
        }
      }
    }
    for (const thing of of(home, kind)) {
      const urn = await urnOf(thing);
      for (const { field, q } of await queriesFor(thing)) {
        const text = await mcpSearch(cred, q, kind, field, { scope: scoped ? 'global' : undefined });
        expect(text, `home ${kind} by ${field}`).toContain(urn ?? thing.id);
      }
    }
  }, 120_000);

  it('an organization any signed-in caller may discover stays findable by the credential, on both surfaces; one only its holder reads does not', async () => {
    const open = await db.organization.create({ data: { name: `${token} open org`, urn: `open-${s}.test`, listedOnMarketplace: true } });
    await db.orgMember.create({ data: { organizationId: open.id, userId: holder, role: 'ADMIN' } });
    const stranger = (await db.user.create({ data: { handle: `kim-${s}`, roles: ['READER'] } })).id;
    const strangerKey = (await mintUserApiKey(db, { userId: stranger, label: 't', createdBy: stranger, issuedVia: 'portal' })).rawKey;
    // Why it stays: a stranger with no tie to it finds it too, so it is nothing the holder's membership adds.
    expect((await graphqlSearch(strangerKey, `${token} open`, 'organization', 'name')).map((h) => h.id)).toEqual([open.id]);
    expect((await graphqlSearch(cred, `${token} open`, 'organization', 'name')).map((h) => h.id)).toEqual([open.id]);
    expect(await mcpSearch(cred, `${token} open`, 'organization', 'name')).toContain(`${token} open org`);
    const orgs = (await graphqlSearch(cred, token, 'organization', 'name')).map((h) => h.id).sort();
    expect(orgs).toEqual([home.orgId, open.id].sort());
  }, 60_000);

  it('a credential that reaches no owner finds nothing, of any kind (the engine fails closed)', async () => {
    const principal = { viewerUserId: holder, isPlatformAdmin: false, accessibleMemoryIds: null, orgIds: null, viewerOrgIds: [home.orgId, away.orgId] };
    expect((await globalSearch(db, { query: token, fields: ['name'], limit: 200 }, principal)).total).toBeGreaterThan(0);
    expect(await globalSearch(db, { query: token, fields: ['name'], limit: 200 }, { ...principal, credentialOwner: null })).toEqual({ hits: [], total: 0, degraded: [] });
  }, 60_000);

  it('agentTask: the engine bounds tasks by the credential\'s owner itself, under a task gate and App scope that admit every App', async () => {
    // On the GraphQL surface tasks are also held by the per-App task read gate and the bound worker's own-App task scope;
    // this pins the engine's own owner bound, with both of those opened.
    const principal = {
      viewerUserId: holder, isPlatformAdmin: false, accessibleMemoryIds: [], orgIds: [home.orgId, away.orgId], viewerOrgIds: [home.orgId, away.orgId],
      taskReadGate: async () => true,
    };
    const run = async (query: string, field: 'name' | 'urn', credentialOwner?: { organizationId: string }) =>
      (await globalSearch(db, { query, entityTypes: ['agentTask'], fields: [field], limit: 200 }, { ...principal, credentialOwner })).hits.map((h) => h.id).sort();
    expect(await run(token, 'name')).toEqual([...of(home, 'agentTask'), ...of(away, 'agentTask')].map((t) => t.id).sort());
    expect(await run(token, 'name', { organizationId: home.orgId })).toEqual(of(home, 'agentTask').map((t) => t.id));
    // The URN paths (direct and broad) are bounded too, not only the name search.
    for (const o of [home, away]) {
      const [task] = of(o, 'agentTask');
      const urn = (await urnOf(task))!;
      expect(await run(urn, 'urn'), `${o === home ? 'home' : 'away'} task by URN, unbounded`).toEqual([task.id]);
      expect(await run(urn, 'urn', { organizationId: home.orgId }), `${o === home ? 'home' : 'away'} task by URN, bounded`).toEqual(o === home ? [task.id] : []);
    }
  }, 60_000);

  it('a credential whose holder is a platform admin is bounded the same way', async () => {
    await db.user.update({ where: { id: holder }, data: { roles: ['ADMIN'] } });
    for (const kind of KINDS) {
      const all = (await graphqlSearch(cred, token, kind, 'name')).map((h) => h.id);
      expect(all.filter((id) => away.things.some((t) => t.id === id)), `${kind} on GraphQL`).toEqual([]);
      expect(all, `${kind} on GraphQL: all of "home"`).toEqual(expect.arrayContaining(of(home, kind).map((t) => t.id)));
      if (kind === 'agentTask') continue;
      // memory and node under `global`, the widest MCP scope, so the App scope cannot be what keeps "away" out.
      const text = await mcpSearch(cred, token, kind, 'name', { scope: kind === 'memory' || kind === 'node' ? 'global' : undefined });
      for (const thing of of(away, kind)) expect(text, `${kind} on MCP`).not.toContain(thing.label);
      for (const thing of of(home, kind)) expect(text, `${kind} on MCP: all of "home"`).toContain(thing.label);
    }
  }, 120_000);
  it('agent and user: an Agent of "away" installed in a live App of "home" is found, one installed only in an uninstalled App of "home" is not; a former member of "home" is not', async () => {
    const agent = async (label: string) =>
      (await db.agent.create({ data: { organizationId: away.orgId, name: `${token} away ${label}`, urn: `away-${s}.test:${label}`, visibility: 'ORGANIZATION' } })).id;
    const guest = await agent('guest');
    const gone = await agent('gone');
    await db.appAgent.create({ data: { appId: home.appId, agentId: guest } });
    const oldApp = await db.app.create({ data: { organizationId: home.orgId, name: `${token} home old app`, urn: `home-${s}.test:old`, uninstalledAt: new Date() } });
    await db.appAgent.create({ data: { appId: oldApp.id, agentId: gone } });
    const former = await db.user.create({ data: { handle: `${token}-home-former`, name: `Former ${token}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: home.orgId, userId: former.id, role: 'CONTRIBUTOR', deletedAt: new Date() } });

    // The holder's own key finds all three (the fixture): only the credential's bound leaves two out.
    const byKey = async (kind: Kind) => (await graphqlSearch(key, token, kind, 'name')).map((h) => h.id);
    expect(await byKey('agent')).toEqual(expect.arrayContaining([guest, gone]));
    expect(await byKey('user')).toContain(former.id);

    const agents = (await graphqlSearch(cred, token, 'agent', 'name')).map((h) => h.id);
    expect(agents, 'installed in a live App of "home"').toContain(guest);
    expect(agents, 'installed only in an uninstalled App of "home"').not.toContain(gone);
    const agentText = await mcpSearch(cred, token, 'agent', 'name');
    expect(agentText).toContain(`${token} away guest`);
    expect(agentText).not.toContain(`${token} away gone`);

    const users = (await graphqlSearch(cred, token, 'user', 'name')).map((h) => h.id);
    expect(users, 'a former member of "home"').not.toContain(former.id);
    expect(users).toEqual(expect.arrayContaining(of(home, 'user').map((t) => t.id)));
    const userText = await mcpSearch(cred, token, 'user', 'name');
    expect(userText).not.toContain(former.id);
    expect(userText).not.toContain(former.handle!);
  }, 120_000);

  it('a credential for an App a person owns finds only that person\'s things, of every kind but memory and node, on both surfaces', async () => {
    const app = await db.app.create({ data: { ownerUserId: holder, name: `${token} solo app`, urn: `solo-${s}.test:app` } });
    await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'owner' } });
    const agent = await db.agent.create({ data: { ownerUserId: holder, name: `${token} solo eng`, urn: `solo-${s}.test:eng` } });
    await serveAgentBootPrompt(db, agent.id, 'Boot.');
    const config = (owner: Record<string, string>, of: string) =>
      db.aiServiceConfig.create({ data: { name: `${token}-solo-${of}`, provider: 'anthropic', model: 'm', ...owner } });
    const configs = [await config({ appId: app.id }, 'app'), await config({ agentId: agent.id }, 'agent')];
    const task = await db.agentTask.create({ data: { id: generateId(), appId: app.id, title: `${token} solo task`, ownerUserId: holder } });
    const solo = await credentialFor(app.id, agent.id, holder, 'Sol');

    const configThings = configs.map((c) => ({ kind: 'aiServiceConfig' as const, id: c.id, label: c.name }));
    const taskThing: Thing = { kind: 'agentTask', id: task.id, label: `${token} solo task` };
    // What the credential finds, kind by kind: the person's own things the search reaches at all, and nothing of "home" or
    // "away". A non-admin's Agent and App search is held to their organizations (`orgIds`), so even the holder's own key
    // finds neither the person's Agent nor App: there the pin is that "home" and "away" are left out.
    const expected: Record<Exclude<Kind, 'memory' | 'node'>, Thing[]> = {
      organization: [], // the person owns none; "home" and "away" are not discoverable
      agent: [],
      app: [],
      aiServiceConfig: configThings, // those of the person's App and Agent; never an organization's
      user: [], // the members of "home" and "away" carry the token; the person is asked for below, by handle
      agentTask: [taskThing],
    };
    expect((await graphqlSearch(key, token, 'agent', 'name')).map((h) => h.id), 'the key does not find the person\'s Agent either').not.toContain(agent.id);
    expect((await graphqlSearch(key, token, 'app', 'name')).map((h) => h.id), 'the key does not find the person\'s App either').not.toContain(app.id);
    for (const [kind, things] of Object.entries(expected) as [Exclude<Kind, 'memory' | 'node'>, Thing[]][]) {
      // The holder's own key finds "home"'s and "away"'s things of this kind: only the bound leaves them out.
      const byKey = (await graphqlSearch(key, token, kind, 'name')).map((h) => h.id);
      expect(byKey, `${kind} by the key`).toEqual(expect.arrayContaining([...of(home, kind), ...of(away, kind)].map((t) => t.id)));
      const hits = (await graphqlSearch(solo, token, kind, 'name')).map((h) => h.id).sort();
      expect(hits, `${kind} on GraphQL`).toEqual(things.map((t) => t.id).sort());
      if (kind === 'agentTask') continue;
      const text = await mcpSearch(solo, token, kind, 'name');
      for (const thing of [...of(home, kind), ...of(away, kind)]) expect(text, `${kind} on MCP`).not.toContain(thing.label);
      for (const thing of things) expect(text, `${kind} on MCP`).toContain((await urnOf(thing)) ?? thing.id);
    }
    // user: the person is found, by handle, and nobody else.
    const me = (await graphqlSearch(solo, `leo-${s}`, 'user', 'name')).map((h) => h.id);
    expect(me).toEqual([holder]);
    expect(await mcpSearch(solo, `leo-${s}`, 'user', 'name')).toContain(`leo-${s}`);
  }, 120_000);
});
