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
const NON_NULL = 'createdAt updatedAt listedOnMarketplace hasGithubAppPrivateKey';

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

const URN = 'ama:org:org-179';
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
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent 179', urn: 'org-179:agent', visibility: 'ORGANIZATION', createdBy: admin.id } });
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: agent.id, activatedAt: new Date() } });
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'memory 179', urn: 'org-179:memory', class: 'knowledge', visibility: 'ORGANIZATION' } });
    const { sessionId } = await start();
    const read = `query($r: ID!) { impersonationSession(ref: $r) { organization { id agents { id } agentOrgGrants { agentId } memories { id } } } }`;
    const member = await ask(asUser(admin), read, { r: sessionId });
    expect(member.errors).toEqual([]);
    expect(member.data.impersonationSession.organization).toEqual({ id: org.id, agents: [{ id: agent.id }], agentOrgGrants: [{ agentId: agent.id }], memories: [{ id: memory.id }] });
    await leave(admin.id);
    const { data, errors } = await ask(asUser(admin), read, { r: sessionId });
    expect(errors).toEqual([]);
    expect(data.impersonationSession.organization).toEqual({ id: org.id, agents: [], agentOrgGrants: [], memories: [] });
  });

  it('point read: every non-null scalar of Organization answers for a former member without an error, and a credential flag reads false', async () => {
    await db.organization.update({ where: { id: org.id }, data: { githubAppPrivateKeyEncrypted: 'sealed' } });
    const { sessionId } = await start();
    const read = `query($r: ID!) { impersonationSession(ref: $r) { id organization { ${NON_NULL} } } }`;
    expect((await ask(asUser(admin), read, { r: sessionId })).data.impersonationSession.organization.hasGithubAppPrivateKey).toBe(true);
    await leave(admin.id);
    const after = await ask(asUser(admin), read, { r: sessionId });
    expect(after.errors).toEqual([]);
    expect(after.data.impersonationSession.organization).toMatchObject({ listedOnMarketplace: false, hasGithubAppPrivateKey: false });
    expect(after.data.impersonationSession.organization.createdAt).toBeTruthy();
  });

  it('every field of Organization, selected on its own as a former member, carries nothing beyond the closed projection', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent 179', urn: 'org-179:agent', visibility: 'ORGANIZATION', createdBy: admin.id } });
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: agent.id, activatedAt: new Date() } });
    await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'memory 179', urn: 'org-179:memory', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'public memory 179', urn: 'org-179:public', class: 'knowledge', visibility: 'PUBLIC' } });
    const other = await db.organization.create({ data: { id: generateId(), name: 'Org other 179', urn: 'org-179-other' } });
    const shared = await db.memory.create({ data: { id: generateId(), organizationId: other.id, name: 'shared 179', urn: 'org-179-other:shared', class: 'knowledge', visibility: 'PUBLIC' } });
    await db.memorySubscription.create({ data: { memoryId: shared.id, organizationId: org.id } });
    await db.organization.update({ where: { id: org.id }, data: { githubAppPrivateKeyEncrypted: 'sealed' } });
    const { sessionId } = await start();
    type T = { kind: string; ofType?: T };
    const fields = (await ask(asUser(admin), '{ __type(name: "Organization") { fields { name args { name } type { kind ofType { kind ofType { kind ofType { kind } } } } } } }')).data.__type.fields as Array<{ name: string; args: unknown[]; type: T }>;
    const kinds = (t?: T): string[] => (t ? [t.kind, ...kinds(t.ofType)] : []);
    // #9342: a page of a list (`<list>Page`, its only arguments the page's limit and offset) is read as its total and rows.
    const isPage = (f: { name: string; args: unknown[] }) => f.name.endsWith('Page') && f.args.length > 0;
    const read = async (as: Context, f: { name: string; args: unknown[]; type: T }) => {
      const sub = isPage(f) ? ' { total items { __typename } }'
        : kinds(f.type).some((k) => k === 'OBJECT' || k === 'INTERFACE' || k === 'UNION') ? ' { __typename }' : '';
      return ask(as, `query($r: ID!) { impersonationSession(ref: $r) { organization { ${f.name}${sub} } } }`, { r: sessionId });
    };
    const CLOSED_SCALARS = new Set(['id', 'urn', 'name', 'createdAt', 'updatedAt', 'listedOnMarketplace']);
    // Not seeded here: each is closed by default for a closed organization (closedByDefault) and has its own pins (App access gate, exchange connections).
    // `renameServer` (amalit-server#8926) is null on an island and on the holder, so there is nothing to seed; its own pins are in orgAndRenameClaims.test.ts.
    const UNSEEDED = new Set(['apps', 'appsPage', 'exchangeConnections', 'renameServer']);
    // #8588: `members` is no exception any more: the roster for the member, empty for the former member, like every other list.
    const names = fields.map((f) => f.name);
    expect(names.length).toBeGreaterThan(10);
    for (const u of UNSEEDED) expect(names, u).toContain(u);
    for (const f of fields) {
      if (isPage(f)) expect(f.args, `${f.name}: a page takes its size arguments only`).toEqual([{ name: 'limit' }, { name: 'offset' }]);
      else expect(f.args, `${f.name} takes arguments: supply them here`).toEqual([]);
    }
    const emptyOf = (v: unknown) => v === null || v === false || (Array.isArray(v) && v.length === 0)
      || (typeof v === 'object' && (v as { total?: number }).total === 0 && ((v as { items?: unknown[] }).items ?? []).length === 0);
    const memberCtx = asUser(admin);
    const asMember = new Map<string, unknown>();
    for (const f of fields) {
      if (UNSEEDED.has(f.name)) continue;
      const { data, errors } = await read(memberCtx, f);
      expect(errors, `${f.name} as a member`).toEqual([]);
      asMember.set(f.name, data.impersonationSession.organization[f.name]);
      // The field has data for a member, so an empty answer for the former member below says something.
      if (!CLOSED_SCALARS.has(f.name)) expect(emptyOf(asMember.get(f.name)), `${f.name} is seeded for the member`).toBe(false);
    }
    await leave(admin.id);
    for (const f of fields) {
      if (UNSEEDED.has(f.name)) continue;
      const { data, errors } = await read(memberCtx, f);
      expect(errors, `${f.name} as a former member`).toEqual([]);
      const value = data.impersonationSession.organization[f.name];
      if (CLOSED_SCALARS.has(f.name)) expect(value, f.name).toEqual(asMember.get(f.name));
      else expect(emptyOf(value), `${f.name} for a former member`).toBe(true);
    }
  });

  it('point read: a plain READER who started the session reads the organization, one who left does not', async () => {
    const reader = await db.user.create({ data: { id: generateId(), handle: 'i179reader', name: 'r', email: 'r@x.io', roles: ['READER'] as never } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
    const row = await db.impersonationSession.create({ data: { id: generateId(), adminUserId: reader.id, targetUserId: target.id, organizationId: org.id, expiresAt: new Date(Date.now() + 600_000) } });
    const read = `query($r: ID!) { impersonationSession(ref: $r) { organization { ${WIDE} } } }`;
    expect((await ask(asUser(reader), read, { r: row.id })).data.impersonationSession.organization).toEqual(OPEN(org));
    await leave(reader.id);
    expect((await ask(asUser(reader), read, { r: row.id })).data.impersonationSession.organization).toEqual(CLOSED(org));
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

  it('the list and the start payload are unaffected for an admitted reader; a former member is refused both', async () => {
    const started = await ask(asUser(admin), `mutation($o: String!, $u: String!) { startImpersonation(orgRef: $o, userRef: $u) { session { organization { ${WIDE} } } } }`, { o: org.id, u: target.id });
    expect(started.data.startImpersonation.session.organization).toEqual(OPEN(org));
    const listed = await ask(asUser(admin), `query($o: String) { impersonationSessions(orgRef: $o) { items { organization { ${WIDE} } } } }`, { o: org.id });
    expect(listed.errors).toEqual([]);
    for (const item of listed.data.impersonationSessions.items) expect(item.organization).toEqual(OPEN(org));
    expect(listed.data.impersonationSessions.items.length).toBeGreaterThan(0);
    await leave(admin.id);
    expect((await ask(asUser(admin), `query($o: String) { impersonationSessions(orgRef: $o) { items { id } } }`, { o: org.id })).errors).toEqual(['Forbidden']);
    expect((await ask(asUser(admin), `mutation($o: String!, $u: String!) { startImpersonation(orgRef: $o, userRef: $u) { token } }`, { o: org.id, u: target.id })).errors).toEqual(['Forbidden']);
  });

  it('a database fault stays an error, never the projection', async () => {
    const { sessionId } = await start();
    const row = await db.impersonationSession.findUnique({ where: { id: sessionId } });
    const failing = { ...asUser(admin), db: new Proxy(db, { get: (t, p, r) => (p === 'orgMember' ? { findFirst: () => Promise.reject(new Error('connection lost')), findMany: () => Promise.reject(new Error('connection lost')) } : Reflect.get(t, p, r)) }) } as Context;
    const resolve = (resolvers as unknown as { ImpersonationSession: { organization: (s: unknown, a: unknown, c: Context) => Promise<unknown> } }).ImpersonationSession.organization;
    await expect(resolve(row, {}, failing)).rejects.toThrow('connection lost');
  });
});
