/**
 * #9120 (from #9071 item 5, settled by Victor; Holger QMG = A, cor:aut:020:02): a session must never change what a PERSON
 * reaches on GraphQL with their own sign-in or key. A call that names a session of App B carries the session id and no App
 * (`bindSession` sets `ctx.sessionId` only), and `userSessionConfines` needs an App on the call, so the person's own personal
 * or private memory of App A is still read and still listed. This pins that; it changes no rule. It would break if such a call
 * ever got an App, or if the rule stopped needing one.
 *
 * Each case has a control: the same call WITH an App (the shape the MCP tools have) is confined, as #9041 rules, so the pin is
 * shown to be the thing that tells the two apart and not a call that nothing could confine.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { bindPresentedSession } from '../../modules/platform/lib/requestSessionBinding.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let org: { id: string };
let owner: { id: string };
let appA: { id: string };
let appB: { id: string };
let sessionOfB: string;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-9120', urn: 'org-9120.example' } });
  owner = await db.user.create({ data: { githubId: 912001, githubUsername: 'owner-9120', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: 'org-9120.example:app-a' } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: 'org-9120.example:app-b' } });
  for (const app of [appA, appB]) await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'owner' } });
  sessionOfB = (await db.session.create({ data: { id: generateId(), userId: owner.id, appId: appB.id }, select: { id: true } })).id;
});

/** The person's own memory of App A (personal or private), as App A's own session writes it. */
async function ownMemoryOfAppA(memoryClass: 'personal' | 'private') {
  const made = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-9120`, memoryClass } as never, { workerCredential: null, db, userId: owner.id, roles: ['READER'] });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `org-9120.example:${memoryClass}-agent`, name: `${memoryClass} agent`, type: 'CHATBOT', surfaces: ['api'] } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  await db.memory.update({ where: { id: made.id }, data: { appId: appA.id, userMemoryOfAgentId: agent.id } });
  return made;
}

/** The two credentials a person's own GraphQL call comes on: their sign-in, and one of their API keys (`hdr_user_`, which sets `apiKeyId`). */
const CREDENTIALS = {
  'a sign-in': { signInCredential: true },
  'an API key': { apiKeyId: 'key-9120' },
} as const;
type Credential = keyof typeof CREDENTIALS;

/** The person's own authenticated call, with no session named: the unbound auth the binding step starts from. */
const unboundAuth = (credential: Credential) =>
  ({ workerCredential: null, userId: owner.id, roles: ['READER'], clientId: `user:${owner.id}`, ...CREDENTIALS[credential] }) as AuthContext;

/** The call with no session at all: the unbound auth as it is, never bound. */
const ownCallNoSession = (credential: Credential): Context => ({ db, ...unboundAuth(credential) }) as Context;

/**
 * The person's own GraphQL call that names a session of App B, bound the way the server binds it (`bindPresentedSession`, the
 * `X-Amalit-Session` header): a real session of App B owned by the person. The binding sets the session id and no App; the
 * first two expects say so, so the cases below are about that call and not about a hand-made one.
 */
async function ownCallNamingBSession(credential: Credential): Promise<Context> {
  const auth = unboundAuth(credential);
  await bindPresentedSession({ headers: { 'x-amalit-session': sessionOfB } } as never, db, auth);
  const ctx = { db, ...auth } as Context;
  expect(ctx.sessionId).toBe(sessionOfB);
  expect(ctx.appId).toBeUndefined();
  return ctx;
}
/** The same call given App B (the shape an MCP tool call has): the rule confines it. */
const callWithApp = async (credential: Credential): Promise<Context> => ({ ...(await ownCallNamingBSession(credential)), appId: appB.id });

/** `Query.memory` answers null for a memory the call cannot read; any throw is something else and fails the test. */
const read = (ctx: Context, mem: { urn: string }) => resolvers.Query.memory(null, { ref: `hrn:mem:${mem.urn}` } as never, ctx);
/** The list resolver, `Query.memories`: the ids it returns. */
const listedByResolver = async (ctx: Context) => (await resolvers.Query.memories(null, {} as never, ctx)).items.map((m: { id: string }) => m.id);

describe.each(Object.keys(CREDENTIALS) as Credential[])("#9120: a person's own GraphQL call on %s naming a session of App B", (credential) => {
  describe.each(['personal', 'private'] as const)('own %s memory of App A', (memoryClass) => {
    it('reads the memory (Query.memory)', async () => {
      const mem = await ownMemoryOfAppA(memoryClass);
      expect((await read(await ownCallNamingBSession(credential), mem))?.id).toBe(mem.id);
      expect(await read(await callWithApp(credential), mem), 'control: the same call with App B on it is confined').toBeNull();
    });

    it('lists the memory (the accessible set that narrowToSessionApp narrows)', async () => {
      const mem = await ownMemoryOfAppA(memoryClass);
      expect(await getAccessibleMemoryIds(await ownCallNamingBSession(credential))).toContain(mem.id);
      expect(await getAccessibleMemoryIds(await callWithApp(credential)), 'control: the same call with App B on it is confined').not.toContain(mem.id);
    });

    it('lists the memory (the list resolver, Query.memories)', async () => {
      const mem = await ownMemoryOfAppA(memoryClass);
      expect(await listedByResolver(await ownCallNamingBSession(credential))).toContain(mem.id);
      expect(await listedByResolver(await callWithApp(credential)), 'control: the same call with App B on it is confined').not.toContain(mem.id);
    });

    it('is the same as a call that never named a session: the session changes nothing for the person', async () => {
      const mem = await ownMemoryOfAppA(memoryClass);
      expect((await read(ownCallNoSession(credential), mem))?.id).toBe(mem.id);
      expect(new Set(await getAccessibleMemoryIds(ownCallNoSession(credential)))).toEqual(new Set(await getAccessibleMemoryIds(await ownCallNamingBSession(credential))));
      expect(new Set(await listedByResolver(ownCallNoSession(credential)))).toEqual(new Set(await listedByResolver(await ownCallNamingBSession(credential))));
    });
  });
});
