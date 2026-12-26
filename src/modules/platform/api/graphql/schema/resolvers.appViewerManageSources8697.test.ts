/**
 * #8697 — `App.viewerManageSources`: WHY the caller manages an App, over the closed `AccessSource` set that
 * `Memory.effectiveAccess.grants` uses (cor:acl:060, cor:acl:010:01 R2). It is a projection of the shared `managesApp` fold,
 * never a second gate: a source is listed only for an App the fold says the caller manages, and only the caller's own claims.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { requestActorStorage, emptyActor } from '../../../../../shared/lib/requestActor.js';
import { appManageSourcesBatch, managesAppBatch } from '../../../lib/auth/appManagement.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const server = new ApolloServer({ typeDefs, resolvers });

type Grant = { source: string; role: string; via: string | null };
type Body = { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
async function gql(query: string, ctx: Context, variables: Record<string, unknown> = {}): Promise<Body> {
  const result = await server.executeOperation({ query, variables }, { contextValue: ctx });
  return (result.body as { singleResult: Body }).singleResult;
}
const LIST = '{ apps(limit: 100) { items { id viewerManages viewerManageSources { source role via } } } }';
const sourcesOf = (body: Body, appId: string): Grant[] | undefined =>
  (body.data?.apps.items as Array<{ id: string; viewerManageSources: Grant[] }>).find((a) => a.id === appId)?.viewerManageSources;
const ctxFor = (userId: string | undefined, over: Partial<Context> = {}): Context =>
  ({ db, userId, roles: ['READER'], ...over }) as Context;

let padmin: string; let orgAdmin: string; let orgOwnerRole: string; let orgReader: string; let appOwnerMember: string;
let personOwner: string; let personOwnerWithRow: string; let personMember: string; let stranger: string; let both: string;
let orgO: string; let orgOUrn: string;
let orgApp: string; let personApp: string; let personAppWithRow: string;

const mkUser = async (label: string, roles: Array<'READER' | 'ADMIN'> = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), name: label, handle: `${label}${generateId().slice(-6)}`, roles } })).id;
const mkApp = async (data: Record<string, unknown>) => {
  const id = generateId();
  await db.app.create({ data: { id, name: `App ${id}`, urn: `app-${id}`, ...data } as never });
  return id;
};
const orgMemberOf = (userId: string, role: 'ADMIN' | 'OWNER' | 'READER') =>
  db.orgMember.create({ data: { id: generateId(), organizationId: orgO, userId, role } });

beforeEach(async () => {
  await cleanDb(db);
  padmin = await mkUser('padmin', ['ADMIN']);
  orgAdmin = await mkUser('oadmin'); orgOwnerRole = await mkUser('oowner'); orgReader = await mkUser('oreader');
  appOwnerMember = await mkUser('aowner'); personOwner = await mkUser('powner'); personOwnerWithRow = await mkUser('pownerrow');
  personMember = await mkUser('pmember'); stranger = await mkUser('stranger'); both = await mkUser('both', ['ADMIN']);
  orgOUrn = `o-${generateId()}`;
  orgO = (await db.organization.create({ data: { id: generateId(), name: 'O', urn: orgOUrn } })).id;
  await orgMemberOf(orgAdmin, 'ADMIN'); await orgMemberOf(orgOwnerRole, 'OWNER'); await orgMemberOf(orgReader, 'READER');
  await orgMemberOf(appOwnerMember, 'READER'); await orgMemberOf(both, 'ADMIN');
  orgApp = await mkApp({ organizationId: orgO });
  personApp = await mkApp({ ownerUserId: personOwner });
  personAppWithRow = await mkApp({ ownerUserId: personOwnerWithRow });
  await db.appMember.create({ data: { appId: orgApp, userId: appOwnerMember, role: 'owner' } });
  await db.appMember.create({ data: { appId: orgApp, userId: orgReader, role: 'guide' } });
  await db.appMember.create({ data: { appId: personAppWithRow, userId: personOwnerWithRow, role: 'owner' } });
  await db.appMember.create({ data: { appId: personApp, userId: personMember, role: 'guide' } });
});

describe('App.viewerManageSources: one test per source', () => {
  it('the owner of a user-owned App: PRINCIPAL_GRANT owner, as effectiveAccess names it', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(personOwner)), personApp)).toEqual([{ source: 'PRINCIPAL_GRANT', role: 'owner', via: null }]);
  });

  it('an org ADMIN and an org OWNER: ORG_ROLE with the role held and the organization as via', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(orgAdmin)), orgApp)).toEqual([{ source: 'ORG_ROLE', role: 'ADMIN', via: orgOUrn }]);
    expect(sourcesOf(await gql(LIST, ctxFor(orgOwnerRole)), orgApp)).toEqual([{ source: 'ORG_ROLE', role: 'OWNER', via: orgOUrn }]);
  });

  it('an owner-role AppMember who is no org admin: APP_MEMBER owner', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(appOwnerMember)), orgApp)).toEqual([{ source: 'APP_MEMBER', role: 'owner', via: null }]);
  });

  it('a platform ADMIN with no other claim on an org-owned App: PLATFORM_ROLE alone', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(padmin, { roles: ['ADMIN'] })), orgApp)).toEqual([{ source: 'PLATFORM_ROLE', role: 'ADMIN', via: null }]);
  });

  it('several claims are all named, strongest first: platform role, then org role', async () => {
    const got = sourcesOf(await gql(LIST, ctxFor(both, { roles: ['READER'] })), orgApp);
    expect(got?.map((g) => g.source)).toEqual(['PLATFORM_ROLE', 'ORG_ROLE']);
  });

  it('an owner who also holds an owner-role row names both claims', async () => {
    const got = sourcesOf(await gql(LIST, ctxFor(personOwnerWithRow)), personAppWithRow);
    expect(got?.map((g) => `${g.source}:${g.role}`)).toEqual(['PRINCIPAL_GRANT:owner', 'APP_MEMBER:owner']);
  });

  it('a platform ADMIN on a user-owned App: PLATFORM_ROLE, by the same table managesApp reads (direct, the App is not readable to them)', async () => {
    const app = (await db.app.findUniqueOrThrow({ where: { id: personApp }, select: { id: true, organizationId: true, ownerUserId: true } }));
    const caller = { db, userId: padmin, roles: ['ADMIN'], workerCredential: null };
    expect((await appManageSourcesBatch(caller, [app])).get(personApp)).toEqual([{ kind: 'platform-role', role: 'ADMIN' }]);
  });
});

describe('App.viewerManageSources: a claim that is gone is not named', () => {
  it('a revoked org ADMIN row beside a platform role reads PLATFORM_ROLE only (the live-membership filter)', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(both)), orgApp)?.map((g) => g.source)).toEqual(['PLATFORM_ROLE', 'ORG_ROLE']);
    await db.orgMember.updateMany({ where: { organizationId: orgO, userId: both }, data: { deletedAt: new Date() } });
    // The App is no longer listed to them, so ask the batch itself.
    const app = await db.app.findUniqueOrThrow({ where: { id: orgApp }, select: { id: true, organizationId: true, ownerUserId: true } });
    const got = (await appManageSourcesBatch({ db, userId: both, roles: ['ADMIN'], workerCredential: null }, [app])).get(orgApp);
    expect(got?.map((g) => g.kind)).toEqual(['platform-role']);
  });
});

describe('App.viewerManageSources: a right revoked between the fold and the sources', () => {
  it('answers [] and logs, never throws: the second read of the org role finds nothing', async () => {
    let reads = 0;
    const racing = db.$extends({ query: { orgMember: { async findMany({ args, query }) { return ++reads === 1 ? query(args) : []; } } } });
    const app = await db.app.findUniqueOrThrow({ where: { id: orgApp }, select: { id: true, organizationId: true, ownerUserId: true } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const got = await appManageSourcesBatch({ db: racing as never, userId: orgAdmin, roles: ['READER'], workerCredential: null }, [app]);
      expect(got.get(orgApp)).toEqual([]);
      expect(reads).toBe(2); // the fold's read admitted, the sources' read found nothing
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('via is the organization URN, or null when its URN cannot be read, never the raw id', async () => {
    const noUrn = db.$extends({ query: { organization: { async findMany() { return []; } } } });
    const body = await gql(LIST, { ...ctxFor(orgAdmin), db: noUrn as never });
    expect(sourcesOf(body, orgApp)).toEqual([{ source: 'ORG_ROLE', role: 'ADMIN', via: null }]);
  });
});

describe('App.viewerManageSources: nothing beyond the caller\'s own right', () => {
  it('a viewer with no manage right gets an empty list, not an error', async () => {
    for (const [user, app] of [[orgReader, orgApp], [stranger, orgApp], [personMember, personApp]] as const) {
      const body = await gql('query($r: ID!) { app(ref: $r) { viewerManages viewerManageSources { source } } }', ctxFor(user), { r: app });
      expect(body.errors, `${user}`).toBeUndefined();
      if (body.data?.app) expect(body.data.app).toEqual({ viewerManages: false, viewerManageSources: [] });
    }
  });

  it('no other member\'s claim appears: an org admin sees no line for the App\'s owner-role member, and the reverse', async () => {
    const asAdmin = sourcesOf(await gql(LIST, ctxFor(orgAdmin)), orgApp);
    expect(asAdmin?.some((g) => g.source === 'APP_MEMBER')).toBe(false);
    const asMember = sourcesOf(await gql(LIST, ctxFor(appOwnerMember)), orgApp);
    expect(asMember?.some((g) => g.source === 'ORG_ROLE')).toBe(false);
  });

  it('is empty for an App key, an impersonated session, a run and a worker-bound request', async () => {
    const key = await gql(LIST, { db, appId: orgApp, roles: ['READER'] } as Context);
    const imp = await gql(LIST, ctxFor(orgAdmin, { impersonation: { orgId: orgO } as never }));
    const run = await gql(LIST, ctxFor(orgAdmin, { appId: orgApp, clientId: `run:${generateId()}` }));
    const bound = await requestActorStorage.run({ ...emptyActor(), workerId: generateId() }, () => gql(LIST, ctxFor(orgAdmin)));
    for (const body of [key, imp, run, bound]) {
      expect(body.errors).toBeUndefined();
      for (const item of body.data?.apps.items ?? []) expect(item.viewerManageSources).toEqual([]);
    }
  });

  it('uses live roles: a stale ADMIN token names nothing, and a demotion reads empty on a fresh request', async () => {
    expect(sourcesOf(await gql(LIST, ctxFor(orgAdmin)), orgApp)?.length).toBe(1);
    await db.orgMember.updateMany({ where: { organizationId: orgO, userId: orgAdmin }, data: { role: 'READER' } });
    expect(sourcesOf(await gql(LIST, ctxFor(orgAdmin)), orgApp)).toEqual([]);
    const stale = await gql(LIST, ctxFor(stranger, { roles: ['ADMIN'] }));
    for (const item of stale.data?.apps.items ?? []) expect(item.viewerManageSources).toEqual([]);
  });

  it('selecting it changes neither the concealment nor the error of an App the caller cannot read', async () => {
    const foreign = await mkApp({ organizationId: (await db.organization.create({ data: { id: generateId(), name: 'X', urn: `x-${generateId()}` } })).id });
    const without = await gql('query($r: ID!) { app(ref: $r) { id } }', ctxFor(orgReader), { r: foreign });
    const withField = await gql('query($r: ID!) { app(ref: $r) { id viewerManageSources { source } } }', ctxFor(orgReader), { r: foreign });
    expect(withField.data).toEqual(without.data);
    expect(withField.errors?.map((e) => e.message)).toEqual(without.errors?.map((e) => e.message));
  });
});

describe('App.viewerManageSources cannot drift from managesApp', () => {
  it('for every caller and App, the list is non-empty exactly when viewerManages (and managesAppBatch) says true', async () => {
    const users = [padmin, orgAdmin, orgOwnerRole, orgReader, appOwnerMember, personOwner, personOwnerWithRow, personMember, stranger, both];
    const apps = await db.app.findMany({ select: { id: true, organizationId: true, ownerUserId: true } });
    for (const userId of users) {
      const u = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { roles: true } });
      const caller = { db, userId, roles: u.roles as string[], workerCredential: null };
      const verdict = await managesAppBatch(caller, apps, 'manage');
      const sources = await appManageSourcesBatch(caller, apps);
      for (const app of apps) expect(sources.get(app.id)!.length > 0, `${userId} on ${app.id}`).toBe(verdict.get(app.id));
    }
  });

  it('the number of membership queries does not grow with the number of Apps listed', async () => {
    const membershipQueries = async () => {
      const queries: string[] = [];
      const counted = db.$extends({ query: { $allModels: { async $allOperations({ model, operation, args, query }) { queries.push(`${model}.${operation}`); return query(args); } } } });
      const body = await gql(LIST, { ...ctxFor(orgAdmin), db: counted as never });
      expect(body.errors).toBeUndefined();
      return { apps: body.data?.apps.items.length as number, n: queries.filter((q) => q === 'OrgMember.findMany' || q === 'AppMember.findMany').length };
    };
    const before = await membershipQueries();
    for (let i = 0; i < 6; i++) await mkApp({ organizationId: orgO });
    const after = await membershipQueries();
    expect(after.apps).toBe(before.apps + 6);
    expect(after.n).toBe(before.n);
  });
});
