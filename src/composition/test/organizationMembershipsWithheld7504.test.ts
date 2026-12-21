/**
 * #7504 (QSJ C, Holger 2026-12-20; cor:dmo:040:03): `User.organizationMembershipsWithheld` says the list beside it was
 * withheld from the caller. The flag and the list come from one decision, so every case asserts both. True only when the
 * WHOLE list is withheld: a deleted organization or an ended membership is left out of a list that was shown, and the
 * flag stays false then.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });
let person: { id: string }, stranger: { id: string }, admin: { id: string }, loner: { id: string };
let first: { id: string }, second: { id: string };
const user = () => db.user.create({ data: { githubUsername: `u-${generateId()}` } });
const org = () => db.organization.create({ data: { name: 'Withheld test', urn: `org-${generateId()}.example` } });
const member = (userId: string, organizationId: string, role: 'READER' | 'ADMIN' | 'OWNER') => db.orgMember.create({ data: { userId, organizationId, role } });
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

beforeEach(async () => {
  await cleanDb(db);
  [person, stranger, admin, loner] = await Promise.all([user(), user(), user(), user()]);
  [first, second] = await Promise.all([org(), org()]);
  await member(person.id, first.id, 'READER');
  await member(person.id, second.id, 'ADMIN');
  await member(admin.id, first.id, 'ADMIN');
});

describe('the five withheld cases: an empty list and true, from one decision', () => {
  const imp = () => ({ sessionId: 'imp', actorUserId: admin.id, orgId: first.id, expiresAt: new Date(Date.now() + 60000) });
  it.each([
    ['an App key', () => ctx(person.id, { appKeyId: 'key', appId: 'app' })],
    ['an App key with no person', () => ctx(undefined, { appKeyId: 'key', appId: 'app' })],
    ['an App run', () => ctx(person.id, { clientId: 'run:synthetic' })],
    ['an admin acting as the person (impersonation)', () => ctx(person.id, { impersonation: imp() })],
    ['a refused session binding', () => ctx(person.id, { sessionBindingRefused: true })],
    ['another person\'s profile', () => ctx(stranger.id)],
    ['a shared-organization admin reading another person', () => ctx(admin.id)],
  ])('%s', async (_name, c) => {
    expect(await both(person, c())).toEqual({ list: [], withheld: true });
  });

  it('a worker-bound session', async () => {
    const agent = await db.agent.create({ data: { organizationId: first.id, name: 'agent', urn: `org-${generateId()}.example:agent` } });
    const app = await db.app.create({ data: { organizationId: first.id, name: 'app', urn: `org-${generateId()}.example:app` } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Bound', slug: 'bound', heldByUserId: person.id } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: person.id, tool: 'vitest' } });
    expect(await both(person, ctx(person.id, { sessionId: session.id, appId: app.id }))).toEqual({ list: [], withheld: true });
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
  it('the flag reads no membership row, and the list and the flag decide once per request and User', async () => {
    const calls: string[] = [];
    const tracing = new Proxy(db, {
      get(target, prop) {
        const value = (target as any)[prop];
        if (prop === 'orgMember') return new Proxy(value, { get: (m, method) => (...args: unknown[]) => { calls.push(String(method)); return m[method](...args); } });
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const c = { ...ctx(stranger.id), db: tracing } as Context;
    expect(await U.organizationMembershipsWithheld(person, {}, c)).toBe(true);
    expect(calls).toEqual([]);
    // Same request context: the list and the flag share the one answer.
    expect(await both(person, c)).toEqual({ list: [], withheld: true });
    expect(calls).toEqual([]);
  });
});
