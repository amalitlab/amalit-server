/**
 * #9041 (QGV = A: a session confines, over MCP): a user's call bound to a session of App B reaches only what App B reaches,
 * on the comment, object, scope-listing and signing tools, as it already does on the node tools. The person's own
 * personal or private memory of App A is not reachable from it.
 *
 * Each row is judged on the answer and, for a write, on the database: a refused signing request leaves no row.
 * The no-session call and a session of the memory's own App are the controls: they are unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from './server.js';
import { getAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';

let org: { id: string };
let owner: { id: string };
let appA: { id: string };
let appB: { id: string };

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-9041', urn: 'org-9041.example' } });
  owner = await db.user.create({ data: { githubId: 904101, githubUsername: 'owner-9041', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: 'org-9041.example:app-a' } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: 'org-9041.example:app-b' } });
  for (const app of [appA, appB]) await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'owner' } });
});
afterEach(() => vi.unstubAllEnvs());

const userSelecting = (appId: string, extra: Partial<AuthContext> = {}): AuthContext => ({
  workerCredential: null, userId: owner.id, appId, signInCredential: true, roles: ['READER'], clientId: `user:${owner.id}`, ...extra,
});

/** The two ways a session reaches a user's call: stored on the connection, and named on the request. */
const SESSION_FORMS = [
  ['a session stored on the connection', { sessionId: 'bound-9041' }],
  ['a session named on the request', { requestSession: { sessionId: 'bound-9041', refused: false } }],
] as const;

/** The owner's memory in App A (personal or private), holding a node, an object, and (personal only) a comment, listed in a scope. */
async function appAMemory(memoryClass: 'personal' | 'private') {
  const ownerCtx: Context = { workerCredential: null, db, userId: owner.id, roles: ['READER'] };
  const mem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-9041`, memoryClass } as never, ownerCtx);
  const agent = await db.agent.create({ data: {
    id: generateId(), organizationId: org.id, urn: `org-9041.example:${memoryClass}-agent`, name: `${memoryClass} agent`,
    type: 'CHATBOT', surfaces: ['api'],
  } });
  await db.memory.update({ where: { id: mem.id }, data: { appId: appA.id, userMemoryOfAgentId: agent.id } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'sentinel', name: 'sentinel', content: 'cat sentinel' } });
  const urn = `ama:node:${mem.urn}:sentinel`;
  const memUrn = `ama:mem:${mem.urn}`;
  // Made as the owner with no session, which is how the memory is written to.
  const none = createTestableMcpServer(userSelecting(appA.id));
  const made = JSON.parse(await none.callToolText('amalit_create_object', { memoryUrn: memUrn, type: 'note', fields: { label: 'object-sentinel' }, key: 'n1' })) as { id: string };
  let commentUrn: string | null = null;
  if (memoryClass === 'personal') {
    const text = await none.callToolText('amalit_create_comment', { targetRef: urn, body: 'comment-sentinel' });
    commentUrn = /(ama:node:\S+)/.exec(text)?.[1] ?? null;
    expect(commentUrn, text).not.toBeNull();
  }
  await none.callToolText('amalit_create_scope', { name: 'lens-9041', memoryUrns: [memUrn], organizationRef: org.id });
  return { mem, node, urn, memUrn, objectId: made.id, commentUrn };
}

describe.each(['personal', 'private'] as const)("#9041: a user's session-bound call, App B's session, own %s memory of App A", (memoryClass) => {
  describe.each(SESSION_FORMS)('%s', (_label, binding) => {
    const bound = () => createTestableMcpServer(userSelecting(appB.id, binding));

    it('control: the node tools refuse it', async () => {
      const { urn, memUrn } = await appAMemory(memoryClass);
      expect(await bound().callToolText('amalit_get_node', { urn })).not.toContain('cat sentinel');
      expect(await bound().callToolText('amalit_list_nodes', { memoryUrn: memUrn })).not.toContain('sentinel');
    });

    it('the object tools answer as for a memory it cannot see', async () => {
      const { memUrn, objectId } = await appAMemory(memoryClass);
      const got = await bound().callToolText('amalit_get_object', { ref: objectId });
      expect(got).not.toContain('object-sentinel');
      expect(got).toContain('Object not found.');
      const found = await bound().callToolText('amalit_find_objects', { memoryUrn: memUrn, type: 'note' });
      expect(found).not.toContain('object-sentinel');
    });

    it('a scope listing the memory does not return its nodes', async () => {
      const { mem } = await appAMemory(memoryClass);
      const listed = await bound().callToolText('amalit_find_nodes', { query: 'sentinel', scope: 'lens-9041' } as never);
      expect(listed).not.toContain('cat sentinel');
      expect(listed).not.toContain(`${mem.urn}:sentinel`);
    });

    it('the signing tools create, read and withdraw nothing on it', async () => {
      const { urn } = await appAMemory(memoryClass);
      const refused = await bound().callToolText('amalit_request_signature', { nodeRef: urn });
      expect(refused).not.toMatch(/Signing request \S+\nState: open/);
      expect(await db.signingRequest.count()).toBe(0);
      // A request the owner made with no session exists; the bound call neither reads nor withdraws it.
      const made = await createTestableMcpServer(userSelecting(appA.id)).callToolText('amalit_request_signature', { nodeRef: urn });
      const id = /Signing request (\S+)/.exec(made)?.[1];
      expect(id, made).toBeTruthy();
      expect(await bound().callToolText('amalit_get_signing_request', { id: id! })).toContain('signing_request_not_found');
      await bound().callToolText('amalit_withdraw_signing_request', { id: id! });
      expect((await db.signingRequest.findUniqueOrThrow({ where: { id: id! } })).endedAt).toBeNull();
    });
  });

  it('a personal memory: the comment tools answer as for a memory it cannot see', async () => {
    if (memoryClass !== 'personal') return;
    const { urn, commentUrn } = await appAMemory('personal');
    for (const [, binding] of SESSION_FORMS) {
      const mcp = createTestableMcpServer(userSelecting(appB.id, binding));
      expect(await mcp.callToolText('amalit_list_comments', { targetRef: urn })).not.toContain('comment-sentinel');
      expect(await mcp.callToolText('amalit_get_comment', { commentRef: commentUrn! })).not.toContain('comment-sentinel');
    }
  });

  describe('controls: unchanged', () => {
    it('with no session, under App B, every one of these tools still reaches it', async () => {
      const { urn, memUrn, objectId, commentUrn } = await appAMemory(memoryClass);
      const mcp = createTestableMcpServer(userSelecting(appB.id));
      expect(await mcp.callToolText('amalit_get_object', { ref: objectId })).toContain('object-sentinel');
      expect(await mcp.callToolText('amalit_find_objects', { memoryUrn: memUrn, type: 'note' })).toContain('object-sentinel');
      if (commentUrn) {
        expect(await mcp.callToolText('amalit_list_comments', { targetRef: urn })).toContain('comment-sentinel');
        expect(await mcp.callToolText('amalit_get_comment', { commentRef: commentUrn })).toContain('comment-sentinel');
      }
      const made = await mcp.callToolText('amalit_request_signature', { nodeRef: urn });
      expect(made).toMatch(/Signing request \S+/);
    });

    it("a session of the memory's own App reaches it on every one of these tools", async () => {
      const { mem, urn, memUrn, objectId, commentUrn } = await appAMemory(memoryClass);
      for (const [, binding] of SESSION_FORMS) {
        const mcp = createTestableMcpServer(userSelecting(appA.id, binding));
        expect(await mcp.callToolText('amalit_get_object', { ref: objectId })).toContain('object-sentinel');
        expect(await mcp.callToolText('amalit_find_objects', { memoryUrn: memUrn, type: 'note' })).toContain('object-sentinel');
        if (commentUrn) expect(await mcp.callToolText('amalit_list_comments', { targetRef: urn })).toContain('comment-sentinel');
        expect(await mcp.callToolText('amalit_find_nodes', { query: 'sentinel', scope: 'lens-9041' } as never)).toContain(`${mem.urn}:sentinel`);
      }
    });
  });
});

/** A personal memory of the owner's with the given App and Agent columns, holding one object, readable over `amalit_get_object`. */
async function ownMemoryWith(label: string, cols: { appId?: string | null; agentId?: string | null }) {
  const ownerCtx: Context = { workerCredential: null, db, userId: owner.id, roles: ['READER'] };
  const mem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `${label}-9041`, memoryClass: 'personal' } as never, ownerCtx);
  await db.memory.update({ where: { id: mem.id }, data: { appId: cols.appId ?? null, userMemoryOfAgentId: cols.agentId ?? null } });
  const made = JSON.parse(await createTestableMcpServer(userSelecting(cols.appId ?? appA.id)).callToolText('amalit_create_object', {
    memoryUrn: `ama:mem:${mem.urn}`, type: 'note', fields: { label: `${label}-sentinel` }, key: 'n1',
  })) as { id: string };
  expect(made.id, `the ${label} fixture's object was made`).toBeTruthy();
  return { mem, objectId: made.id };
}

describe("#9041: the rule's edges (a user's session of App B, App B's call-App rule)", () => {
  const boundToB = () => createTestableMcpServer(userSelecting(appB.id, { sessionId: 'bound-9041' }));

  it('a free-standing personal memory (no App, no Agent) is unchanged', async () => {
    const { objectId } = await ownMemoryWith('free', {});
    expect(await boundToB().callToolText('amalit_get_object', { ref: objectId })).toContain('free-sentinel');
  });

  it("a legacy Agent-scoped row (no App) is the session's App's only when that App has the Agent installed", async () => {
    const agent = await db.agent.create({ data: {
      id: generateId(), organizationId: org.id, urn: 'org-9041.example:legacy-agent', name: 'legacy agent', type: 'CHATBOT', surfaces: ['api'],
    } });
    await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
    const { objectId } = await ownMemoryWith('legacy', { agentId: agent.id });
    expect(await boundToB().callToolText('amalit_get_object', { ref: objectId })).toContain('Object not found.');
    await db.appAgent.create({ data: { appId: appB.id, agentId: agent.id } });
    expect(await boundToB().callToolText('amalit_get_object', { ref: objectId })).toContain('legacy-sentinel');
  });

  it("the memory record itself: Query.memory answers as for one it cannot see to the session of another App, and returns it to its own App's session and to no session", async () => {
    const { mem } = await appAMemory('personal');
    const ctxOf = (appId: string, sessionId?: string): Context => ({ workerCredential: null, db, userId: owner.id, appId, ...(sessionId ? { sessionId } : {}), roles: ['READER'] });
    const read = async (ctx: Context) => { try { return await resolvers.Query.memory(null, { ref: `ama:mem:${mem.urn}` } as never, ctx); } catch { return null; } };
    expect(await read(ctxOf(appB.id, 'bound-9041'))).toBeNull();
    expect((await read(ctxOf(appA.id, 'bound-9041')))?.id).toBe(mem.id);
    expect((await read(ctxOf(appB.id)))?.id).toBe(mem.id);
  });
});

/** An Agent of the org the owner holds a subscription to: a personal memory made in an App names one. */
async function subscribedAgent(slug: string) {
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `org-9041.example:${slug}`, name: slug, type: 'CHATBOT', surfaces: ['api'] } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  return agent;
}

/** The reads `narrowToSessionApp` makes while `run` runs: the user's own personal and private rows, by what it selects of them. */
async function narrowingReads(run: () => Promise<unknown>) {
  const read = vi.spyOn(db.memory, 'findMany');
  try {
    await run();
    return read.mock.calls
      .map(([args]) => args as { where?: { id?: { in?: string[] }; userId?: string; class?: { in?: string[] } }; select?: Record<string, boolean> })
      .filter((args) => args?.where?.userId === owner.id && args.where.class?.in && args.select?.userMemoryOfAgentId);
  } finally {
    read.mockRestore();
  }
}

/** #9071 item 1: who the rule leaves to their own rules, and the worker-session credential, each over an MCP call. */
describe('#9071: who the session rule confines', () => {
  const boundToB = (extra: Partial<AuthContext>) => createTestableMcpServer(userSelecting(appB.id, { sessionId: 'bound-9041', ...extra }));

  /** The session-bound call answers as the same principal with no session does: the rule took nothing from it. */
  async function keptItsOwnRules(extra: Partial<AuthContext>) {
    const { objectId } = await ownMemoryWith('other', { appId: appA.id, agentId: (await subscribedAgent('a-9071')).id });
    const unbound = await createTestableMcpServer(userSelecting(appB.id, extra)).callToolText('amalit_get_object', { ref: objectId });
    expect(unbound, 'control: this principal reaches it with no session').toContain('other-sentinel');
    expect(await boundToB(extra).callToolText('amalit_get_object', { ref: objectId })).toBe(unbound);
  }

  // An impersonation reaches no personal or private memory with or without the rule, so no answer can tell the exclusion
  // apart: what it decides is whether the rule reads the impersonated person's own rows at all.
  it('an impersonation keeps its own rules: the rule reads none of the own rows for it', async () => {
    await appAMemory('personal');
    const ctx: Context = { workerCredential: null, db, userId: owner.id, appId: appB.id, sessionId: 'bound-9041', roles: ['READER'] };
    await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'org-9041.example:shared-9071', name: 'Shared', class: 'app', appId: appB.id } });
    const impersonation = { sessionId: 'imp-9071', actorUserId: 'support-9071', orgId: org.id, expiresAt: new Date(Date.now() + 3_600_000) };
    expect(await narrowingReads(() => getAccessibleMemoryIds(ctx)), 'control: the person, in the same session').toHaveLength(1);
    let reached: string[] = [];
    expect(await narrowingReads(async () => { reached = await getAccessibleMemoryIds({ ...ctx, impersonation }); })).toHaveLength(0);
    expect(reached, 'control: there was a list the rule could have narrowed').not.toHaveLength(0);
  });

  it('a run principal keeps its own rules', async () => {
    await keptItsOwnRules({ clientId: 'run:run-9071', signInCredential: undefined });
  });

  it("a worker-session credential's MCP call, inside its own App or another, reaches none of its holder's personal memory", async () => {
    const credential = { workerCredential: { id: 'cred-9071', sessionId: 'bound-9041', workerId: 'worker-9071' }, sessionId: 'bound-9041', signInCredential: undefined, roles: [] };
    const { objectId } = await ownMemoryWith('other', { appId: appA.id, agentId: (await subscribedAgent('a-9071')).id });
    const as = (appId: string, extra: Partial<AuthContext>) => createTestableMcpServer(userSelecting(appId, extra)).callToolText('amalit_get_object', { ref: objectId });
    expect(await as(appA.id, {}), 'control: the holder reaches it').toContain('other-sentinel');
    expect(await as(appA.id, credential)).toContain('Object not found.');
    expect(await as(appB.id, credential)).toContain('Object not found.');
  });
});

/** #9071 item 2: the list the rule narrows, row kind by row kind, and what it reads to do it. */
describe('#9071: the narrowed list', () => {
  const ctxOf = (sessionId?: string): Context => ({ workerCredential: null, db, userId: owner.id, appId: appB.id, ...(sessionId ? { sessionId } : {}), roles: ['READER'] });
  const listed = async (ctx: Context) => new Set(await getAccessibleMemoryIds(ctx));

  async function rows() {
    const [installed, absent] = [await subscribedAgent('installed-9071'), await subscribedAgent('absent-9071')];
    await db.appAgent.create({ data: { appId: appB.id, agentId: installed.id } });
    return {
      sameApp: (await ownMemoryWith('same', { appId: appB.id, agentId: installed.id })).mem.id,
      otherApp: (await ownMemoryWith('other', { appId: appA.id, agentId: installed.id })).mem.id,
      free: (await ownMemoryWith('free', {})).mem.id,
      legacyInstalled: (await ownMemoryWith('held', { agentId: installed.id })).mem.id,
      legacyAbsent: (await ownMemoryWith('gone', { agentId: absent.id })).mem.id,
    };
  }

  it('a session of App B lists every row it did before, less the own rows of another App and the legacy rows App B does not hold', async () => {
    const r = await rows();
    const unbound = await listed(ctxOf());
    for (const [kind, id] of Object.entries(r)) if (kind !== 'legacyAbsent') expect(unbound.has(id), `control ${kind}`).toBe(true);
    const bound = await listed(ctxOf('bound-9041'));
    expect([...bound].sort()).toEqual([...unbound].filter((id) => id !== r.otherApp && id !== r.legacyAbsent).sort());
  });

  it('it reads only the candidate rows, and asks the installations once for all the legacy rows', async () => {
    const r = await rows();
    const single = vi.spyOn(db.appAgent, 'findUnique');
    try {
      const narrowing = await narrowingReads(() => listed(ctxOf('bound-9041')));
      expect(narrowing).toHaveLength(1);
      expect(narrowing[0]!.where!.id?.in).toEqual(expect.arrayContaining([r.sameApp, r.otherApp]));
      expect(single).not.toHaveBeenCalled();
    } finally {
      single.mockRestore();
    }
  });
});

/**
 * #9071 item 3, #9118 item 2: a signing call under an OAuth-scoped credential from a session of another App makes no request.
 * What this pins is the MCP node gate: it refuses the node before the GraphQL session rule is reached, so the row stays green
 * with that rule switched off, and nothing in it is specific to OAuth (the credential is only carried through). The GraphQL
 * session rule is pinned on its own in `sessionConfinesGraphql9120.test.ts`.
 */
describe('#9071: signing under an OAuth-scoped credential', () => {
  const oauth: Partial<AuthContext> = { oauthScopes: ['mcp'], oauthClientId: 'client-9071', signInCredential: undefined };

  it('requests a signature with no session; from a session of another App the MCP node gate refuses it before the GraphQL session rule', async () => {
    const { urn } = await appAMemory('personal');
    const refused = await createTestableMcpServer(userSelecting(appB.id, { ...oauth, sessionId: 'bound-9041' })).callToolText('amalit_request_signature', { nodeRef: urn });
    expect(refused).not.toMatch(/Signing request \S+\nState: open/);
    expect(await db.signingRequest.count()).toBe(0);
    const made = await createTestableMcpServer(userSelecting(appA.id, oauth)).callToolText('amalit_request_signature', { nodeRef: urn });
    expect(made).toMatch(/Signing request \S+/);
    expect(await db.signingRequest.count()).toBe(1);
  });
});
