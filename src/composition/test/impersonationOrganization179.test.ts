/**
 * hadron-internal#179: `ImpersonationSession.organization` answers as the Organization's own read does (cor:acl:110:02, scenario S3).
 *
 * A caller who may read the organization gets it as before; a caller who may not (the audit actor after leaving it, or the
 * impersonated caller of a stop after the target left it) gets the closed projection `id`, `urn`, `name`: the organization the
 * actor named when the session started, and nothing else of it. One test per producer of the session.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { credentialContextOf } from '../../modules/auth/test/credentialContext.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
afterAll(() => server.stop());

const FIELDS = 'id urn name';
const WIDE = 'id urn name policy githubInstallationId githubAppId';

let org: { id: string; urn: string };
let admin: { id: string };
let target: { id: string };
let platformAdmin: { id: string };

const asUser = (u: { id: string }, roles: string[] = []): Context => ({ db, userId: u.id, roles }) as Context;

async function ask(ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const response = await server.executeOperation({ query, variables }, { contextValue: ctx });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  const { data, errors } = response.body.singleResult;
  return { data: JSON.parse(JSON.stringify(data ?? null)), errors: (errors ?? []).map((e) => e.message) };
}

async function start(): Promise<{ sessionId: string; token: string }> {
  const { data, errors } = await ask(asUser(admin), `mutation($o: String!, $u: String!) {
    startImpersonation(orgRef: $o, userRef: $u, reason: "ticket") { token session { id organization { ${WIDE} } } } }`, { o: org.id, u: target.id });
  expect(errors).toEqual([]);
  return { sessionId: data.startImpersonation.session.id, token: data.startImpersonation.token };
}

const leave = (userId: string) => db.orgMember.updateMany({ where: { organizationId: org.id, userId }, data: { deletedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  const mk = (handle: string, roles: string[] = ['READER']) => db.user.create({ data: { id: generateId(), handle, name: handle, email: `${handle}@x.io`, roles: roles as never } });
  admin = await mk('i179admin');
  target = await mk('i179target');
  platformAdmin = await mk('i179platform', ['ADMIN']);
  org = await db.organization.create({ data: { id: generateId(), name: 'Org 179', urn: 'org-179', policy: { note: 'x' }, githubInstallationId: 1790, githubAppId: 'gh-179' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: target.id, role: 'CONTRIBUTOR' } });
});

const URN = 'hrn:org:org-179';
const CLOSED = (o: typeof org) => ({ id: o.id, urn: URN, name: 'Org 179', policy: null, githubInstallationId: null, githubAppId: null });
const OPEN = (o: typeof org) => ({ id: o.id, urn: URN, name: 'Org 179', policy: { note: 'x' }, githubInstallationId: 1790, githubAppId: 'gh-179' });

describe('ImpersonationSession.organization, per producer (cor:acl:110:02 S3)', () => {
  it('point read: the former member who started the session gets the closed projection', async () => {
    const { sessionId } = await start();
    const read = `query($r: ID!) { impersonationSession(ref: $r) { organization { ${WIDE} } } }`;
    expect((await ask(asUser(admin), read, { r: sessionId })).data.impersonationSession.organization).toEqual(OPEN(org));
    await leave(admin.id);
    const after = await ask(asUser(admin), read, { r: sessionId });
    expect(after.errors).toEqual([]);
    expect(after.data.impersonationSession.organization).toEqual(CLOSED(org));
  });

  it('point read: the nested fields that read the organization by id answer for the caller, not for the session', async () => {
    const { sessionId } = await start();
    await leave(admin.id);
    const { data, errors } = await ask(asUser(admin), `query($r: ID!) { impersonationSession(ref: $r) { organization { id agents { id } agentOrgGrants { agentId } memories { id } } } }`, { r: sessionId });
    expect(errors).toEqual([]);
    expect(data.impersonationSession.organization).toEqual({ id: org.id, agents: [], agentOrgGrants: [], memories: [] });
  });

  it('stopImpersonation by id: the former member gets the closed projection, a platform admin the organization', async () => {
    const stopQuery = `mutation($i: ID) { stopImpersonation(id: $i) { organization { ${WIDE} } } }`;
    const a = await start();
    await leave(admin.id);
    expect((await ask(asUser(admin), stopQuery, { i: a.sessionId })).data.stopImpersonation.organization).toEqual(CLOSED(org));
    const b = await db.impersonationSession.create({ data: { id: generateId(), adminUserId: admin.id, targetUserId: target.id, organizationId: org.id, expiresAt: new Date(Date.now() + 600_000) } });
    expect((await ask(asUser(platformAdmin, ['ADMIN']), stopQuery, { i: b.id })).data.stopImpersonation.organization).toEqual(OPEN(org));
  });

  it('stopImpersonation under the impersonation token (self-stop): the target who left gets the closed projection, a member the organization', async () => {
    const stopQuery = `mutation { stopImpersonation { organization { ${WIDE} } } }`;
    const first = await start();
    const ctxOf = async (token: string) => ({ db, ...(await credentialContextOf({ headers: { authorization: `Bearer ${token}` } } as unknown as Request, db)) }) as Context;
    const whileMember = await ctxOf(first.token);
    expect((await ask(whileMember, stopQuery)).data.stopImpersonation.organization).toEqual(OPEN(org));
    const second = await start();
    const ctx = await ctxOf(second.token);
    await leave(target.id);
    const gone = await ask(ctx, stopQuery);
    expect(gone.errors).toEqual([]);
    expect(gone.data.stopImpersonation.organization).toEqual(CLOSED(org));
  });

  it('the list and the start payload are unaffected: the organization stays whole for an admitted reader', async () => {
    const started = await ask(asUser(admin), `mutation($o: String!, $u: String!) { startImpersonation(orgRef: $o, userRef: $u) { session { organization { ${WIDE} } } } }`, { o: org.id, u: target.id });
    expect(started.data.startImpersonation.session.organization).toEqual(OPEN(org));
    const listed = await ask(asUser(admin), `query($o: String) { impersonationSessions(orgRef: $o) { items { organization { ${WIDE} } } } }`, { o: org.id });
    expect(listed.errors).toEqual([]);
    for (const item of listed.data.impersonationSessions.items) expect(item.organization).toEqual(OPEN(org));
    expect(listed.data.impersonationSessions.items.length).toBeGreaterThan(0);
  });

  it('a database fault stays an error, never the projection', async () => {
    const { sessionId } = await start();
    const row = await db.impersonationSession.findUnique({ where: { id: sessionId } });
    const failing = { ...asUser(admin), db: new Proxy(db, { get: (t, p, r) => (p === 'orgMember' ? { findFirst: () => Promise.reject(new Error('connection lost')), findMany: () => Promise.reject(new Error('connection lost')) } : Reflect.get(t, p, r)) }) } as Context;
    const resolve = (resolvers as unknown as { ImpersonationSession: { organization: (s: unknown, a: unknown, c: Context) => Promise<unknown> } }).ImpersonationSession.organization;
    await expect(resolve(row, {}, failing)).rejects.toThrow('connection lost');
  });
});
