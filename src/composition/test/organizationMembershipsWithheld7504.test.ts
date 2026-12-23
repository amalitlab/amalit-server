/**
 * #7504 (QSJ C, Holger 2026-12-20; cor:dmo:040:03): `User.organizationMembershipsWithheld` says the list beside it was
 * withheld from the caller. The flag and the list come from one decision, so every case asserts both. True only when the
 * WHOLE list is withheld: a deleted organization or an ended membership is left out of a list that was shown, and the
 * flag stays false then.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { runAsActor } from '../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra, workerCredential: null });
let person: { id: string }, stranger: { id: string }, admin: { id: string }, loner: { id: string };
let first: { id: string }, second: { id: string };
const user = () => db.user.create({ data: { githubUsername: `u-${generateId()}` } });
const org = () => db.organization.create({ data: { name: 'Withheld test', urn: `org-${generateId()}.example` } });
const member = (userId: string, organizationId: string, role: 'READER' | 'ADMIN' | 'OWNER', createdAt?: Date) =>
  db.orgMember.create({ data: { userId, organizationId, role, createdAt } });
const U = (resolvers as any).User;
/** Both fields, asked of the resolvers directly so the user query's own concealment cannot mask the field gate. */
const both = async (target: { id: string }, c: Context) => ({
  list: await U.organizationMemberships(target, {}, c),
  withheld: await U.organizationMembershipsWithheld(target, {}, c),
});
async function over(query: string, variables: Record<string, unknown>, c: Context) {
  const result = await server.executeOperation({ query, variables }, { contextValue: c });
  if (result.body.kind !== 'single') throw Error('Expected single response');
  expect(result.body.singleResult.errors).toBeUndefined();
  return result.body.singleResult.data as any;
}

/** An admin of `first` acting as someone else. */
const impersonation = () => ({ sessionId: 'imp', actorUserId: admin.id, orgId: first.id, expiresAt: new Date(Date.now() + 60000) });
/** A live session of `userId` bound to a worker they hold. */
async function workerSession(userId: string) {
  const agent = await db.agent.create({ data: { organizationId: first.id, name: 'agent', urn: `org-${generateId()}.example:agent` } });
  const app = await db.app.create({ data: { organizationId: first.id, name: 'app', urn: `org-${generateId()}.example:app` } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Bound', slug: 'bound', heldByUserId: userId } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId, tool: 'vitest' } });
  return { sessionId: session.id, appId: app.id };
}
/** The database client with `model.method` replaced, everything else passed through; `calls` names each call of `model`. */
function watching(model: 'orgMember' | 'session', replace: Record<string, (...args: unknown[]) => unknown> = {}) {
  const calls: string[] = [];
  const bound = (target: any, value: unknown) => (typeof value === 'function' ? value.bind(target) : value);
  const watched = new Proxy((db as any)[model], {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { calls.push(String(prop)); return (replace[String(prop)] ?? value.bind(target))(...args); };
    },
  });
  return { calls, db: new Proxy(db, { get: (target, prop) => (prop === model ? watched : bound(target, (target as any)[prop])) }) };
}

beforeEach(async () => {
  await cleanDb(db);
  [person, stranger, admin, loner] = await Promise.all([user(), user(), user(), user()]);
  [first, second] = await Promise.all([org(), org()]);
  // Explicit times: the list is in creation order, and two rows written in one millisecond would tie.
  await member(person.id, first.id, 'READER', new Date('2026-01-01T00:00:00Z'));
  await member(person.id, second.id, 'ADMIN', new Date('2026-01-02T00:00:00Z'));
  await member(admin.id, first.id, 'ADMIN');
});

describe('the withheld cases: an empty list and true, from one decision', () => {
  it.each([
    ['an App key', () => ctx(person.id, { appKeyId: 'key', appId: 'app' })],
    ['an App key with no person', () => ctx(undefined, { appKeyId: 'key', appId: 'app' })],
    ['an App run', () => ctx(person.id, { clientId: 'run:synthetic' })],
    ['an admin acting as the person (impersonation)', () => ctx(person.id, { impersonation: impersonation() })],
    ['a refused session binding', () => ctx(person.id, { sessionBindingRefused: true })],
    ['a caller who is not signed in', () => ctx()],
    ['another person\'s profile', () => ctx(stranger.id)],
    ['a shared-organization admin reading another person', () => ctx(admin.id)],
  ])('%s', async (_name, c) => {
    expect(await both(person, c())).toEqual({ list: [], withheld: true });
  });

  // The platform role shows a list to the person who holds it, not to what acts in their name.
  it.each([
    ['an App key', () => ({ appKeyId: 'key', appId: 'app' })],
    ['an App run', () => ({ clientId: 'run:synthetic' })],
    ['an impersonation', () => ({ impersonation: impersonation() })],
    ['a worker session', () => workerSession(stranger.id)],
  ])('a platform admin through %s', async (_name, extra) => {
    expect(await both(person, ctx(stranger.id, { roles: ['ADMIN'], ...await extra() }))).toEqual({ list: [], withheld: true });
  });

  it('a worker-bound session, named by its session row alone', async () => {
    expect(await both(person, ctx(person.id, await workerSession(person.id)))).toEqual({ list: [], withheld: true });
  });

  it('a worker the request\'s published actor names, with no session on the context', async () => {
    const seen = await runAsActor({ workerId: 'worker', agentId: null }, () => both(person, ctx(person.id)));
    expect(seen).toEqual({ list: [], withheld: true });
  });

  it('an ambiguous actor: several live worker bindings and none named', async () => {
    const seen = await runAsActor({ workerId: null, agentId: null, ambiguousSessionIds: ['one', 'two'] }, () => both(person, ctx(person.id)));
    expect(seen).toEqual({ list: [], withheld: true });
  });

  it('through the request path: `me` in a worker session', async () => {
    const c = ctx(person.id, await workerSession(person.id));
    const data = await over('{ me { id organizationMembershipsWithheld organizationMemberships { organization { id } } } }', {}, c);
    expect(data.me).toEqual({ id: person.id, organizationMembershipsWithheld: true, organizationMemberships: [] });
  });
});

describe('the shown cases: the flag is false, also when the list is empty', () => {
  it('the person reading their own record', async () => {
    const own = await both(person, ctx(person.id));
    expect(own.withheld).toBe(false);
    expect(own.list.map((m: any) => m.organization.id)).toEqual([first.id, second.id]);
    // Through the request path, `me`, with the new field selected.
    const data = await over('{ me { organizationMembershipsWithheld organizationMemberships { organization { id } } } }', {}, ctx(person.id));
    expect(data.me.organizationMembershipsWithheld).toBe(false);
    expect(data.me.organizationMemberships).toHaveLength(2);
  });

  it('a platform admin reading another person', async () => {
    const seen = await both(person, ctx(stranger.id, { roles: ['ADMIN'] }));
    expect(seen.withheld).toBe(false);
    expect(seen.list).toHaveLength(2);
    const data = await over('query($ref: ID!) { user(ref: $ref) { organizationMembershipsWithheld } }', { ref: person.id }, ctx(stranger.id, { roles: ['ADMIN'] }));
    expect(data.user.organizationMembershipsWithheld).toBe(false);
  });

  it('a person who belongs to no organization reads their own empty list: false, and a stranger reading it: true', async () => {
    expect(await both(loner, ctx(loner.id))).toEqual({ list: [], withheld: false });
    expect(await both(loner, ctx(stranger.id))).toEqual({ list: [], withheld: true });
  });
});

describe('what the flag does not mean', () => {
  it('a deleted organization and an ended membership are left out of a shown list, and the flag stays false', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: first.id, userId: person.id } }, data: { deletedAt: new Date() } });
    const afterEnded = await both(person, ctx(person.id));
    expect(afterEnded.withheld).toBe(false);
    expect(afterEnded.list.map((m: any) => m.organization.id)).toEqual([second.id]);
    await db.organization.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
    expect(await both(person, ctx(person.id))).toEqual({ list: [], withheld: false });
  });
});

describe('one decision, no second read', () => {
  it('a withheld list and its flag read no membership row', async () => {
    const { calls, db: watched } = watching('orgMember');
    expect(await both(person, ctx(stranger.id, { db: watched }))).toEqual({ list: [], withheld: true });
    expect(calls).toEqual([]);
  });

  it('the list and the flag of one User read the session row once', async () => {
    const { calls, db: watched } = watching('session');
    const seen = await both(person, ctx(person.id, { db: watched, sessionId: 'no-such-session' }));
    expect(seen.withheld).toBe(false);
    expect(seen.list).toHaveLength(2);
    expect(calls).toEqual(['findFirst']);
  });

  it('two Users on one context are answered independently, whichever is asked first, from one session read', async () => {
    for (const order of [[person, loner], [loner, person]]) {
      const { calls, db: watched } = watching('session');
      const c = ctx(person.id, { db: watched, sessionId: 'no-such-session' });
      const seen = new Map<string, boolean>();
      for (const u of order) seen.set(u.id, (await both(u, c)).withheld);
      expect(seen.get(person.id)).toBe(false);
      expect(seen.get(loner.id)).toBe(true);
      expect(calls).toEqual(['findFirst']);
    }
  });

  it('a copy of the context decides on its own', async () => {
    const { calls, db: watched } = watching('session');
    const c = ctx(person.id, { db: watched, sessionId: 'no-such-session' });
    expect((await both(person, c)).withheld).toBe(false);
    expect((await both(person, { ...c, sessionBindingRefused: true })).withheld).toBe(true);
    expect((await both(person, { ...c })).withheld).toBe(false);
    // The first context and the last copy; the refused copy is judged before the session row.
    expect(calls).toEqual(['findFirst', 'findFirst']);
  });

  it('a page of Users: each its own answer, from one session read', async () => {
    const page = '{ users(filter: { query: "u-" }, limit: 50) { items { id organizationMembershipsWithheld organizationMemberships { organization { id } } } } }';
    const asked = async (c: Context) => new Map<string, any>((await over(page, {}, c)).users.items.map((u: any) => [u.id, u]));
    const session = watching('session');
    const own = await asked(ctx(admin.id, { db: session.db, sessionId: 'no-such-session' }));
    expect(own.get(admin.id)).toMatchObject({ organizationMembershipsWithheld: false, organizationMemberships: [{ organization: { id: first.id } }] });
    expect(own.get(person.id)).toMatchObject({ organizationMembershipsWithheld: true, organizationMemberships: [] });
    expect(session.calls).toEqual(['findFirst']);
    const platform = await asked(ctx(stranger.id, { roles: ['ADMIN'], sessionId: 'no-such-session' }));
    expect(platform.size).toBe(4);
    expect([...platform.values()].map((u) => u.organizationMembershipsWithheld)).toEqual([false, false, false, false]);
    expect(platform.get(person.id).organizationMemberships).toHaveLength(2);
  });
});

describe('when the caller\'s kind cannot be decided', () => {
  const failing = () => watching('session', { findFirst: vi.fn().mockRejectedValue(new Error('session read failed')) });

  it('the error is thrown on, not answered, and stays the answer of that context', async () => {
    const { calls, db: watched } = failing();
    const c = ctx(person.id, { db: watched, sessionId: 'any' });
    await expect(U.organizationMembershipsWithheld(person, {}, c)).rejects.toThrow('session read failed');
    await expect(U.organizationMemberships(person, {}, c)).rejects.toThrow('session read failed');
    expect(calls).toEqual(['findFirst']);
  });

  it('both fields are non-null, so the whole User is null and the error is reported', async () => {
    const contextValue = ctx(person.id, { db: failing().db, sessionId: 'any' });
    const result = await server.executeOperation({ query: '{ me { id organizationMembershipsWithheld } }' }, { contextValue });
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.data).toEqual({ me: null });
    expect(result.body.singleResult.errors?.map((e) => e.path)).toEqual([['me', 'organizationMembershipsWithheld']]);
  });
});
