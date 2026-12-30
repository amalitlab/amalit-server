/**
 * #9342 (S6 of #2213, cor:api:120:04), PR 2: the pages of the access lists (Organization, App, Memory, Agent) and of a
 * session's usage log.
 *
 * The rule under test: each `<field>Page` gives exactly the old field's answer, for every caller. The old field is the oracle:
 * each case asks both for the same parent and the same caller. Where the old field lists rows, the pages joined are those rows
 * (in its order, a tie put in the order of the rest of the row's key) and `total` is their number; where it answers null the
 * page is null; where it answers an empty list the page is empty with total 0; where it refuses, the page refuses alike.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql, type GraphQLObjectType } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { requestActorStorage } from '../../../../shared/lib/requestActor.js';
import { cleanDb, createDbAgentImport, createDbAppAgent, createDbAppMember } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { markedForGuardPins } from '../../../../modules/core/lib/auth/metadataOnlyRecord.js';
import { closeOrganization } from '../../../../modules/auth/lib/auth/closedOrganization.js';
import { ORG_INCLUDE, MEMORY_INCLUDE } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';
import { PAGE_ARGS_FIELDS } from '../admissionComplexity.js';

const schema = buildSchema(typeDefs);
async function run(source: string, ctx: Context) {
  return graphql({
    schema, source, contextValue: ctx,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
}

type Resolver = (parent: unknown, args: unknown, ctx: Context, info: unknown) => unknown;
const field = (type: string, name: string): Resolver => {
  const r = (resolvers as unknown as Record<string, Record<string, Resolver>>)[type]?.[name];
  if (typeof r !== 'function') throw new Error(`no resolver ${type}.${name}`);
  return r;
};
const infoOf = (fieldName: string) => ({ fieldName, path: { key: fieldName, prev: undefined, typename: undefined } });

/** A row's identity, for comparing two answers (the rows are fresh objects on every call). */
function keyOf(row: any): string {
  const pick = ['id', 'userId', 'agentId', 'appId', 'memoryId', 'granteeId', 'orgId', 'parentAgentId', 'importedAgentId', 'attachedById'];
  const own = Object.fromEntries(pick.filter((k) => row?.[k] !== undefined).map((k) => [k, row[k]]));
  return JSON.stringify({ ...own, memory: row?.memory?.id, agent: row?.agent?.id ?? (row?.agent === null ? null : undefined) });
}

type Outcome = { kind: 'error'; message: string } | { kind: 'null' } | { kind: 'rows'; keys: string[] };
async function outcome(fn: () => unknown): Promise<Outcome> {
  try {
    const v = await fn();
    if (v == null) return { kind: 'null' };
    return { kind: 'rows', keys: (v as unknown[]).map(keyOf) };
  } catch (e) {
    return { kind: 'error', message: (e as Error).message };
  }
}
type Page = { items: unknown[]; total: number; hasMore: boolean } | null;
/** Every page of `size`, joined; each page must carry the same total and an honest hasMore. */
async function pagesJoined(fn: (args: { limit: number; offset: number }) => Promise<Page>, size = 2): Promise<Outcome & { total?: number }> {
  const keys: string[] = [];
  let total = -1;
  try {
    for (let offset = 0; ; offset += size) {
      const page = await fn({ limit: size, offset });
      if (page === null || page === undefined) { expect(offset).toBe(0); return { kind: 'null' }; }
      if (total >= 0) expect(page.total).toBe(total);
      total = page.total;
      keys.push(...page.items.map(keyOf));
      expect(page.hasMore).toBe(offset + page.items.length < page.total);
      if (!page.hasMore) {
        expect(keys).toHaveLength(total);
        return { kind: 'rows', keys, total };
      }
    }
  } catch (e) {
    return { kind: 'error', message: (e as Error).message };
  }
}

/**
 * The one rule, for one field, parent and caller: the page gives the old field's answer. Returns the old field's outcome so a
 * case can also say what that answer is.
 */
async function expectPageParity(type: string, name: string, parent: () => Promise<unknown> | unknown, ctx: Context, worker = false): Promise<Outcome> {
  const inScope = <T>(fn: () => Promise<T>) => (worker ? requestActorStorage.run({ workerId: 'w9342', agentId: null }, fn) : fn());
  const old = await inScope(async () => outcome(async () => field(type, name)(await parent(), {}, ctx, infoOf(name))));
  const paged = await inScope(() => pagesJoined(async (args) => field(type, `${name}Page`)(await parent(), args, ctx, infoOf(`${name}Page`)) as Promise<Page>));
  const label = `${type}.${name}Page`;
  if (old.kind === 'rows') {
    expect(paged.kind, label).toBe('rows');
    // The page may only reorder a run of rows the old order ties; the set and the length are the old field's.
    expect([...(paged as { keys: string[] }).keys].sort(), label).toEqual([...old.keys].sort());
    expect(paged.total, label).toBe(old.keys.length);
  } else {
    expect({ kind: paged.kind, message: (paged as { message?: string }).message }, label)
      .toEqual({ kind: old.kind, message: (old as { message?: string }).message });
  }
  return old;
}

let orgId: string, vendorId: string, otherId: string;
let admin: string, member: string, outsider: string, padmin: string, vendorMember: string;
let agAlpha1: string, agAlpha2: string, agDraft: string, va1: string, va2: string;
let mA: string, mA2: string, mB: string, personal: string, vendorPublic: string;
let app1: string;
const T0 = new Date('2026-06-01T00:00:00Z');

/**
 * Tied rows go in against the tie-break: generateId is time-ordered, so rows written in creation order would come back in id
 * order with no tie-break at all. Each tied run is inserted in descending order of the key that breaks the tie, so a page that
 * drops its tie-break answers the run backwards and its pin turns red.
 */
const desc = (...xs: string[]) => [...xs].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
const descIds = (n: number) => desc(...Array.from({ length: n }, () => generateId()));
const descBy = <T>(key: (row: T) => string, rows: T[]) => [...rows].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));

beforeEach(async () => {
  await cleanDb(db);
  const org = async (name: string) => (await db.organization.create({ data: { id: generateId(), name, urn: `${name}.example` } })).id;
  orgId = await org('al9342');
  vendorId = await org('al9342-vendor');
  otherId = await org('al9342-other');
  const user = async (handle: string, roles: string[] = []) =>
    (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: roles as never } })).id;
  admin = await user('al-admin');
  member = await user('al-member');
  outsider = await user('al-outsider');
  padmin = await user('al-padmin', ['ADMIN']);
  vendorMember = await user('al-vendor');
  // Two members with the same createdAt: a tie the roster's own order (createdAt, id) already breaks.
  await db.orgMember.createMany({ data: [
    { id: generateId(), organizationId: orgId, userId: admin, role: 'ADMIN', createdAt: T0 },
    { id: generateId(), organizationId: orgId, userId: member, role: 'READER', createdAt: T0 },
    { id: generateId(), organizationId: vendorId, userId: vendorMember, role: 'READER', createdAt: T0 },
    { id: generateId(), organizationId: vendorId, userId: member, role: 'READER', createdAt: T0 },
  ] });

  const memory = (slug: string, data: Record<string, unknown>) =>
    db.memory.create({ data: { id: generateId(), name: slug, urn: `al9342:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
  // Two org memories named 'alpha-mem': a tie on Organization.memories' order (name), broken by id; the larger id goes in first.
  const [memHi, memLo] = descIds(2);
  mA = await memory('alpha-mem', { id: memHi, organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  mB = await memory('beta-mem', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  mA2 = await memory('alpha-mem-2', { id: memLo, organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION', name: 'alpha-mem' });
  vendorPublic = await memory('vendor-public', { organizationId: vendorId, class: 'knowledge', visibility: 'PUBLIC' });
  const vendorPublic2 = await memory('vendor-public-2', { organizationId: vendorId, class: 'knowledge', visibility: 'PUBLIC' });
  personal = await memory('member-personal', { class: 'personal', userId: member, ownerUserId: member, visibility: null });
  // Subscriptions with one createdAt: a tie on the subscriptions' own order (createdAt), broken by id on the page.
  // The ids descend in insert order, so both ties (orgId's two, and vendorPublic's two on Memory.subscriptions) go in backwards.
  const [sub1, sub2, sub3] = descIds(3);
  await db.memorySubscription.createMany({ data: [
    { id: sub1, memoryId: vendorPublic, organizationId: orgId, createdAt: T0 },
    { id: sub2, memoryId: vendorPublic2, organizationId: orgId, createdAt: T0 },
    { id: sub3, memoryId: vendorPublic, organizationId: otherId, createdAt: T0 },
  ] as never });

  const agent = (name: string, organizationId: string, data: Record<string, unknown> = {}) =>
    db.agent.create({ data: { id: generateId(), organizationId, name, urn: `al9342:${name}:${generateId().slice(-6)}`, visibility: 'ORGANIZATION', createdBy: admin, ...data } as never }).then((a) => a.id);
  // Two org Agents with one name: a tie on Organization.agents' order (name), broken by id on the page.
  const [alphaHi, alphaLo] = descIds(2);
  agAlpha1 = await agent('alpha', orgId, { id: alphaHi });
  agAlpha2 = await agent('alpha', orgId, { id: alphaLo });
  agDraft = await agent('beta-draft', orgId, { visibility: 'PERSONAL', createdBy: member });
  va1 = await agent('vendor-one', vendorId, { visibility: 'PUBLIC', createdBy: vendorMember });
  va2 = await agent('vendor-two', vendorId, { visibility: 'PUBLIC', createdBy: vendorMember });
  // Grants with one createdAt: ties on agentOrgGrants (createdAt) and on va1's orgGrants (createdAt).
  // Descending by (orgId, agentId): orgId's grants go in by descending Agent id, va1's by descending organization id.
  await db.agentOrgGrant.createMany({ data: descBy((g) => `${g.orgId}|${g.agentId}`, [
    { orgId, agentId: va1, activatedAt: T0, createdAt: T0 },
    { orgId, agentId: va2, activatedAt: T0, createdAt: T0 },
    { orgId: otherId, agentId: va1, activatedAt: T0, createdAt: T0 },
  ]) });
  // va1 imported by two parents at the same position: a tie on importedBy's order (position), broken by parent id
  // (agAlpha1 has the larger id and goes in first).
  await createDbAgentImport(db, agAlpha1, va1, { position: 0 });
  await createDbAgentImport(db, agAlpha1, va2, { position: 1 });
  await createDbAgentImport(db, agAlpha2, va1, { position: 0 });
  await db.agentMemoryItem.createMany({ data: [
    { id: generateId(), agentId: agAlpha1, memoryId: mA, role: 'read', createdAt: T0 },
    { id: generateId(), agentId: agAlpha1, memoryId: mB, role: 'read', createdAt: T0 },
    { id: generateId(), agentId: agAlpha1, memoryId: personal, role: 'read', createdAt: T0 },
  ] as never });

  // Two Apps named 'al-app': a tie on Organization.apps (name), broken by id; app1 has the larger id and goes in first, and so
  // does its install of va1 (Agent.appAgents, one instant, broken by App id).
  const [appHi, appLo] = descIds(2);
  app1 = (await db.app.create({ data: { id: appHi, name: 'al-app', urn: 'al9342:app', organizationId: orgId, createdAt: T0 } })).id;
  const app2 = (await db.app.create({ data: { id: appLo, name: 'al-app', urn: 'al9342:app2', organizationId: orgId, createdAt: T0 } })).id;
  await createDbAppAgent(db, app1, agAlpha1);
  await createDbAppAgent(db, app1, va1);
  await createDbAppAgent(db, app2, va1);
  await db.appAgent.updateMany({ where: { agentId: va1 }, data: { createdAt: T0 } });
  // Members with one createdAt: a tie on App.members (createdAt), broken by user id; the larger user id goes in first.
  for (const u of desc(admin, member)) await createDbAppMember(db, app1, u, u === member ? 'member' : undefined);
  await db.appMember.updateMany({ where: { appId: app1 }, data: { createdAt: T0 } });
  await db.appMemoryLink.createMany({ data: [
    { appId: app1, memoryId: mA, attachedBy: admin },
    { appId: app1, memoryId: mB, attachedBy: admin },
  ] as never }).catch(() => null);
  // Shares with one createdAt: a tie on Memory.shares (createdAt), broken by grantee id.
  await db.memoryShare.createMany({ data: descBy((r) => r.granteeId, [
    { memoryId: personal, granteeId: admin, grantorId: member, role: 'reader', createdAt: T0 },
    { memoryId: personal, granteeId: outsider, grantorId: member, role: 'reader', createdAt: T0 },
  ]) as never });
});

const as = (userId: string | undefined, roles: Context['roles'] = [], extra: Partial<Context> = {}): Context =>
  ({ workerCredential: null, db, userId, roles, ...extra }) as Context;

/** Every kind of caller the gate names: member, administrator, outsider, App key, worker session, run, impersonation. */
function callers(): Array<{ name: string; ctx: Context; worker?: boolean }> {
  return [
    { name: 'org admin', ctx: as(admin) },
    { name: 'org member', ctx: as(member) },
    { name: 'outsider', ctx: as(outsider) },
    { name: 'platform admin', ctx: as(padmin, ['ADMIN']) },
    { name: 'vendor member', ctx: as(vendorMember) },
    { name: 'anonymous', ctx: as(undefined) },
    { name: 'App key', ctx: as(undefined, [], { appId: app1, organizationId: orgId }) },
    { name: 'worker session', ctx: as(admin), worker: true },
    { name: 'run', ctx: as(admin, [], { organizationId: orgId, clientId: 'run:00000000-run' }) },
    { name: 'impersonation', ctx: as(member, [], { impersonation: { orgId, adminUserId: padmin, id: 'imp9342' } } as never) },
  ];
}

const orgRow = (id: string) => db.organization.findUniqueOrThrow({ where: { id }, include: { members: ORG_INCLUDE.members } });
const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id } });
const agentRow = (id: string) => db.agent.findUniqueOrThrow({ where: { id } });
const memoryRow = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, include: MEMORY_INCLUDE });

describe('#9342 access-list pages give the old field\'s answer, caller by caller', () => {
  const ORG_FIELDS = ['members', 'memories', 'subscriptions', 'agents', 'apps', 'agentOrgGrants'];
  const APP_FIELDS = ['members', 'appAgents', 'agents', 'attachedMemories'];
  const MEMORY_FIELDS = ['shares', 'subscriptions'];
  const AGENT_FIELDS = ['orgGrants', 'imports', 'importedBy', 'appAgents', 'memoryItems'];

  /** Each field lists rows to some caller and withholds them from another: the parity above is not of empty answers alone. */
  const seen = new Map<string, Set<string>>();
  const note = (f: string, o: Outcome) => {
    const kinds = seen.get(f) ?? new Set<string>();
    kinds.add(o.kind === 'rows' ? (o.keys.length > 0 ? 'rows' : 'empty') : o.kind);
    kinds.add(JSON.stringify(o));
    seen.set(f, kinds);
  };
  const expectSeeded = (fields: string[], type: string) => {
    for (const f of fields) {
      const kinds = seen.get(`${type}.${f}`);
      expect([...(kinds ?? [])], `${type}.${f}`).toContain('rows');
      // Two callers got different answers (other rows, none, or null): the field's gate decided something in this fixture.
      expect([...(kinds ?? [])].filter((k) => k.startsWith('{')).length > 1, `${type}.${f} answers more than one way`).toBe(true);
    }
  };

  it('Organization: members, memories, subscriptions, agents, apps, agentOrgGrants', async () => {
    for (const c of callers()) for (const f of ORG_FIELDS) note(`Organization.${f}`, await expectPageParity('Organization', f, () => orgRow(orgId), c.ctx, c.worker));
    expectSeeded(ORG_FIELDS, 'Organization');
  }, 120_000);

  it('App: members, appAgents, agents, attachedMemories', async () => {
    for (const c of callers()) for (const f of APP_FIELDS) note(`App.${f}`, await expectPageParity('App', f, () => appRow(app1), c.ctx, c.worker));
    expectSeeded(APP_FIELDS, 'App');
  }, 120_000);

  it('Memory: shares, subscriptions', async () => {
    for (const c of callers()) for (const f of MEMORY_FIELDS) {
      note(`Memory.${f}`, await expectPageParity('Memory', f, () => memoryRow(personal), c.ctx, c.worker));
      note(`Memory.${f}`, await expectPageParity('Memory', f, () => memoryRow(vendorPublic), c.ctx, c.worker));
    }
    expectSeeded(MEMORY_FIELDS, 'Memory');
  }, 120_000);

  it('Agent: orgGrants, imports, importedBy, appAgents, memoryItems', async () => {
    for (const c of callers()) for (const f of AGENT_FIELDS) for (const id of [agAlpha1, va1]) {
      note(`Agent.${f}`, await expectPageParity('Agent', f, () => agentRow(id), c.ctx, c.worker));
    }
    expectSeeded(AGENT_FIELDS, 'Agent');
  }, 120_000);

  it('Memory.sharesPage: only the strict owner gets rows; everyone else an empty page with total 0', async () => {
    const of = async (ctx: Context) => (await field('Memory', 'sharesPage')(await memoryRow(personal), { limit: 10 }, ctx, infoOf('sharesPage'))) as Page;
    expect((await of(as(member)))!.total).toBe(2);
    for (const c of callers().filter((x) => x.name !== 'org member')) {
      const got = c.worker ? await requestActorStorage.run({ workerId: 'w9342', agentId: null }, () => of(c.ctx)) : await of(c.ctx);
      expect(got, c.name).toEqual({ items: [], total: 0, hasMore: false });
    }
  });

  it('Organization.agentOrgGrantsPage: only an ADMIN or OWNER (or a platform one) gets rows', async () => {
    const of = async (ctx: Context) => (await field('Organization', 'agentOrgGrantsPage')(await orgRow(orgId), { limit: 10 }, ctx, infoOf('agentOrgGrantsPage'))) as Page;
    expect((await of(as(admin)))!.total).toBe(2);
    expect((await of(as(padmin, ['ADMIN'])))!.total).toBe(2);
    for (const ctx of [as(member), as(outsider), as(undefined), as(undefined, [], { appId: app1, organizationId: orgId }),
      as(admin, [], { organizationId: orgId, clientId: 'run:00000000-run' })]) {
      expect(await of(ctx)).toEqual({ items: [], total: 0, hasMore: false });
    }
    expect(await requestActorStorage.run({ workerId: 'w9342', agentId: null }, () => of(as(admin)))).toEqual({ items: [], total: 0, hasMore: false });
  });

  it('an outsider reading a PUBLIC Agent learns no count about other tenants', async () => {
    for (const f of ['orgGrants', 'appAgents', 'importedBy']) {
      const page = (await field('Agent', `${f}Page`)(await agentRow(va1), { limit: 0 }, as(outsider), infoOf(`${f}Page`))) as Page;
      expect(page, f).toEqual({ items: [], total: 0, hasMore: false });
    }
    // The same Agent's grants are listed to its owning organization's member, so the empty answer above says something.
    const vendor = (await field('Agent', 'orgGrantsPage')(await agentRow(va1), { limit: 0 }, as(vendorMember), infoOf('orgGrantsPage'))) as Page;
    expect(vendor!.total).toBe(2);
  });
});

describe('#9342 admission charges each page for the page it reads', () => {
  // Security P2 on #9402: a page field left out of PAGE_ARGS_FIELDS is charged as a raw list size, not as its clamped page.
  it('all eighteen page fields of this PR are in PAGE_ARGS_FIELDS, and each is a real field with limit and offset', () => {
    const pages = [
      ...['members', 'memories', 'subscriptions', 'agents', 'apps', 'agentOrgGrants'].map((f) => `Organization.${f}Page`),
      ...['members', 'appAgents', 'agents', 'attachedMemories'].map((f) => `App.${f}Page`),
      ...['shares', 'subscriptions'].map((f) => `Memory.${f}Page`),
      ...['orgGrants', 'imports', 'importedBy', 'appAgents', 'memoryItems'].map((f) => `Agent.${f}Page`),
      'Session.eventsPage',
    ];
    expect(pages).toHaveLength(18);
    for (const key of pages) {
      const [type, name] = key.split('.') as [string, string];
      const f = (schema.getType(type) as GraphQLObjectType).getFields()[name];
      expect(f, key).toBeDefined();
      expect(f!.args.map((x) => x.name).sort(), key).toEqual(['limit', 'offset']);
      expect(PAGE_ARGS_FIELDS.has(key), key).toBe(true);
    }
  });
});

describe('#9342 order: a unique last key', () => {
  it('a tie in the old order is broken by the rest of the row\'s key; no other row moves', async () => {
    const ids = async (type: string, name: string, parent: unknown, ctx: Context, key: (r: any) => string) =>
      ((await field(type, `${name}Page`)(parent, { limit: 50 }, ctx, infoOf(`${name}Page`))) as Page)!.items.map(key);
    const sorted = (xs: string[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // Organization.agents orders by name: the two 'alpha' Agents go by id.
    const agents = await ids('Organization', 'agents', await orgRow(orgId), as(admin), (r) => `${r.name}|${r.id}`);
    expect(agents.slice(0, 2)).toEqual(sorted([`alpha|${agAlpha1}`, `alpha|${agAlpha2}`]));
    // Organization.subscriptions orders by createdAt: one instant, so by id.
    const subs = await ids('Organization', 'subscriptions', await orgRow(orgId), as(admin), (r) => r.id);
    expect(subs).toEqual(sorted(subs));
    // Organization.agentOrgGrants: one instant, so by Agent id.
    const grants = await ids('Organization', 'agentOrgGrants', await orgRow(orgId), as(admin), (r) => r.agentId);
    expect(grants).toEqual(sorted([va1, va2]));
    // App.members: one instant, so by user id.
    const members = await ids('App', 'members', await appRow(app1), as(admin), (r) => r.userId);
    expect(members).toEqual(sorted([admin, member]));
    // Memory.shares: one instant, so by grantee id.
    const shares = await ids('Memory', 'shares', await memoryRow(personal), as(member), (r) => r.granteeId);
    expect(shares).toEqual(sorted([admin, outsider]));
    // Agent.importedBy: one position, so by parent Agent id.
    const importedBy = await ids('Agent', 'importedBy', await agentRow(va1), as(admin), (r) => r.parentAgentId);
    expect(importedBy).toEqual(sorted([agAlpha1, agAlpha2]));
    // Agent.orgGrants: one instant, so by organization id.
    const orgGrants = await ids('Agent', 'orgGrants', await agentRow(va1), as(vendorMember), (r) => r.orgId);
    expect(orgGrants).toEqual(sorted([orgId, otherId]));
    // Agent.appAgents: one instant, so by App id.
    const installs = await ids('Agent', 'appAgents', await agentRow(va1), as(admin), (r) => r.appId);
    expect(installs).toHaveLength(2);
    expect(installs).toEqual(sorted(installs));
    // Organization.apps orders by name: the two 'al-app' Apps go by id.
    const apps = await ids('Organization', 'apps', await orgRow(orgId), as(admin), (r) => `${r.name}|${r.id}`);
    expect(apps).toEqual(sorted(apps));
    expect(apps).toHaveLength(2);
    // Organization.memories orders by name: the two 'alpha-mem' memories go by id.
    const memories = await ids('Organization', 'memories', await orgRow(orgId), as(admin), (r) => `${r.name}|${r.id}`);
    expect(memories.slice(0, 2)).toEqual(sorted([`alpha-mem|${mA}`, `alpha-mem|${mA2}`]));
    // Memory.subscriptions orders by createdAt: one instant, so by id.
    const memorySubs = await ids('Memory', 'subscriptions', await memoryRow(vendorPublic), as(vendorMember), (r) => r.id);
    expect(memorySubs).toHaveLength(2);
    expect(memorySubs).toEqual(sorted(memorySubs));
  });
});

describe('#9342 through the schema: closed organizations, metadata records, size arguments', () => {
  it('the page fields resolve in a query, and limit 0 counts only, over 200 is served as 200', async () => {
    const r = await run(`{ organization(ref: "${orgId}") {
      membersPage { total hasMore items { user { id } } }
      agentsPage(limit: 0) { total items { id } }
      appsPage(limit: 5000) { total items { id membersPage(limit: 1) { total items { userId } } agentsPage { total } appAgentsPage { total } attachedMemoriesPage { total } } }
      memoriesPage(limit: 1, offset: 1) { total hasMore items { id } }
      subscriptionsPage { total }
      agentOrgGrantsPage { total }
    } }`, as(admin));
    expect(r.errors).toBeUndefined();
    const o = (r.data as any).organization;
    expect(o.membersPage.total).toBe(2);
    expect(o.agentsPage).toEqual({ total: 2, items: [] }); // the PERSONAL draft is member's, not admin's
    expect(o.appsPage.total).toBe(2);
    expect(o.appsPage.items.find((a: any) => a.id === app1).membersPage).toEqual({ total: 2, items: [expect.any(Object)] });
    expect(o.subscriptionsPage.total).toBe(2);
    expect(o.agentOrgGrantsPage.total).toBe(2);
  });

  it('an organization closed to the caller answers an empty page with total 0 on every page field', async () => {
    const parent = closeOrganization(await orgRow(orgId));
    for (const f of ['membersPage', 'memoriesPage', 'subscriptionsPage', 'agentsPage', 'appsPage', 'agentOrgGrantsPage']) {
      expect(await field('Organization', f)(parent, {}, as(admin), infoOf(f)), f).toEqual({ items: [], total: 0, hasMore: false });
    }
  });

  it('a metadata record answers as the old fields do: an empty page for Memory, null for App', async () => {
    const memory = markedForGuardPins({ ...(await memoryRow(personal)) });
    for (const f of ['sharesPage', 'subscriptionsPage']) {
      expect(await field('Memory', f)(memory, {}, as(member), infoOf(f)), f).toEqual({ items: [], total: 0, hasMore: false });
    }
    expect(await field('Memory', 'shares')(memory, {}, as(member), infoOf('shares'))).toEqual([]);
    const app = markedForGuardPins({ ...(await appRow(app1)) });
    for (const f of ['members', 'appAgents', 'agents', 'attachedMemories']) {
      expect(await field('App', f)(app, {}, as(admin), infoOf(f)), f).toBeNull();
      expect(await field('App', `${f}Page`)(app, {}, as(admin), infoOf(`${f}Page`)), `${f}Page`).toBeNull();
    }
  });
});

describe('#9342 Session.eventsPage: the usage log read to the last event', () => {
  let sessionId: string;
  beforeEach(async () => {
    sessionId = (await db.session.create({ data: { id: generateId(), userId: member, appId: app1 } })).id;
    const hidden = (await db.memory.create({ data: { id: generateId(), organizationId: otherId, urn: 'al9342-other:hidden', name: 'hidden', class: 'knowledge' } })).id;
    const base = Date.now() - 10_000_000;
    // 120 events the session's readers may see (12 recorded by another person), and 5 in a memory none of them reads, which
    // are neither listed nor counted (the filter events applies).
    await db.usageEvent.createMany({ data: [
      ...Array.from({ length: 120 }, (_, i) => ({
        id: generateId(), sessionId, userId: i % 10 === 0 ? admin : member, organizationId: orgId, appId: app1,
        type: 'read', memoryId: i % 3 === 0 ? mA : null, createdAt: new Date(base + i * 1000),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: generateId(), sessionId, userId: member, organizationId: orgId, appId: app1, type: 'read', memoryId: hidden,
        createdAt: new Date(base + 500 + i * 1000),
      })),
    ] as never });
  });
  const q = (limit: number, offset: number) =>
    `{ session(id: "${sessionId}") { events { id userId } eventsPage(limit: ${limit}, offset: ${offset}) { total hasMore items { id userId type } } } }`;

  it('120 events read to the last one; the first 50 equal events; total counts every row the filter serves', async () => {
    const seen: string[] = [];
    let first: any;
    for (let offset = 0; offset < 120; offset += 50) {
      const r = await run(q(50, offset), as(member));
      expect(r.errors).toBeUndefined();
      const s = (r.data as any).session;
      if (offset === 0) first = s;
      expect(s.eventsPage.total).toBe(120);
      expect(s.eventsPage.hasMore).toBe(offset + 50 < 120);
      seen.push(...s.eventsPage.items.map((e: any) => e.id));
    }
    expect(new Set(seen).size).toBe(120);
    expect(first.events).toHaveLength(50);
    expect(first.eventsPage.items.map((e: any) => e.id)).toEqual(first.events.map((e: any) => e.id));
  });

  it('another person reads the session: the other people\'s events keep their limited fields and count in total', async () => {
    const r = await run(q(200, 0), as(admin));
    expect(r.errors).toBeUndefined();
    const s = (r.data as any).session;
    expect(s).not.toBeNull();
    expect(s.eventsPage.total).toBe(120);
    // admin's own rows stay whole; member's rows are volume only (no user id): the projection events applies.
    expect(s.eventsPage.items.filter((e: any) => e.userId !== null).every((e: any) => e.userId === admin)).toBe(true);
    expect(s.eventsPage.items.filter((e: any) => e.userId === null)).toHaveLength(108);
    const old = new Map(s.events.map((e: any) => [e.id, e.userId]));
    for (const e of s.eventsPage.items) if (old.has(e.id)) expect(e.userId).toBe(old.get(e.id));
  });

  it('a caller who may not read the session answers an empty page with total 0, as events answers []', async () => {
    const Session = (resolvers as unknown as { Session: Record<string, Resolver> }).Session;
    expect(await Session.events!({ id: sessionId }, {}, as(outsider), infoOf('events'))).toEqual([]);
    expect(await Session.eventsPage!({ id: sessionId }, { limit: 20 }, as(outsider), infoOf('eventsPage'))).toEqual({ items: [], total: 0, hasMore: false });
    const own = (await Session.eventsPage!({ id: sessionId }, { limit: 0 }, as(member), infoOf('eventsPage'))) as Page;
    expect(own).toEqual({ items: [], total: 120, hasMore: true });
  });

  it('one count and one row read per session', async () => {
    const count = vi.spyOn(db.usageEvent, 'count');
    const find = vi.spyOn(db.usageEvent, 'findMany');
    try {
      const Session = (resolvers as unknown as { Session: Record<string, Resolver> }).Session;
      await Session.eventsPage!({ id: sessionId }, { limit: 5 }, as(member), infoOf('eventsPage'));
      expect([count.mock.calls.length, find.mock.calls.length]).toEqual([1, 1]);
    } finally { count.mockRestore(); find.mockRestore(); }
  });
});

afterEach(() => vi.restoreAllMocks());

describe('#9569 the order the descriptions state for the three lists whose text was rewritten', () => {
  const pageOf = async (type: string, name: string, parent: unknown, ctx: Context) =>
    (await field(type, `${name}Page`)(parent, { limit: 50 }, ctx, infoOf(`${name}Page`))) as Page;

  it('App.appAgentsPage and App.agentsPage: the install\'s createdAt, then Agent id (the Agent id alone where the caller cannot read every installed Agent)', async () => {
    // Three installs on app1 with ONE createdAt, inserted in descending Agent id: a page that drops the tie-break answers them backwards.
    await createDbAppAgent(db, app1, agDraft);
    await db.appAgent.updateMany({ where: { appId: app1 }, data: { createdAt: T0 } });
    const installed = [agAlpha1, va1, agDraft];
    for (const who of [admin, member, outsider, padmin]) {
      const ctx = who === padmin ? as(padmin, ['ADMIN']) : as(who);
      const installs = await pageOf('App', 'appAgents', await appRow(app1), ctx);
      const agents = await pageOf('App', 'agents', await appRow(app1), ctx);
      if (installs === null || agents === null) continue; // withheld from this caller: the page is null as the list is
      const rows = installs.items as Array<{ agentId: string; createdAt: Date }>;
      const expected = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
      expect(rows.map((r) => r.agentId), `appAgents for ${who}`).toEqual(expected.map((r) => r.agentId));
      // One createdAt for every row (T0, or the App's own date where the caller cannot read every Agent): so by Agent id alone.
      const sameInstant = new Set(rows.map((r) => r.createdAt.getTime())).size === 1;
      if (sameInstant) expect(rows.map((r) => r.agentId), `appAgents by Agent id for ${who}`).toEqual([...rows.map((r) => r.agentId)].sort());
      // The Agents page lists those same installs' Agents, in the same order.
      const order = rows.map((r) => r.agentId).filter((id) => agents.items.some((a) => (a as { id: string }).id === id));
      expect((agents.items as Array<{ id: string }>).map((a) => a.id), `agents for ${who}`).toEqual(order);
      expect(installed.some((id) => rows.some((r) => r.agentId === id))).toBe(true);
    }
  });

  it('real dates running against Agent id order: a full reader gets the real-date order, a caller who cannot read every Agent the Agent id order', async () => {
    // An installed Agent of another organization, visible only to that organization: member (a READER of orgId) cannot read it.
    const hidden = (await db.agent.create({ data: { id: generateId(), organizationId: otherId, name: 'hidden-install', urn: `al9342:hidden:${generateId().slice(-6)}`, visibility: 'ORGANIZATION', createdBy: admin } as never })).id;
    await createDbAppAgent(db, app1, hidden);
    const installs = await db.appAgent.findMany({ where: { appId: app1 } });
    const byId = [...installs].sort((a, b) => (a.agentId < b.agentId ? -1 : 1)).map((r) => r.agentId);
    // The largest Agent id gets the earliest date: the real-date order is the reverse of the Agent id order.
    for (const [i, id] of [...byId].reverse().entries()) {
      await db.appAgent.updateMany({ where: { appId: app1, agentId: id }, data: { createdAt: new Date(T0.getTime() + (i + 1) * 1000) } });
    }
    const app = await db.app.findUniqueOrThrow({ where: { id: app1 } });
    const full = as(padmin, ['ADMIN']);
    const restricted = as(member);
    // An Agent imported by an installed Agent is also listed (derived, no row of its own): leave those out and compare the installs.
    const idsOf = (page: Page) => (page!.items as Array<{ agentId: string }>).map((r) => r.agentId).filter((id) => byId.includes(id));

    const fullInstalls = await pageOf('App', 'appAgents', app, full);
    expect(idsOf(fullInstalls)).toEqual([...byId].reverse());
    const fullAgents = await pageOf('App', 'agents', app, full);
    expect((fullAgents!.items as Array<{ id: string }>).map((a) => a.id).filter((id) => byId.includes(id))).toEqual([...byId].reverse());

    const restrictedInstalls = await pageOf('App', 'appAgents', app, restricted);
    expect(restrictedInstalls, 'member can read the App roster').not.toBeNull();
    expect(idsOf(restrictedInstalls)).toEqual(byId);
    const restrictedAgents = await pageOf('App', 'agents', app, restricted);
    const readable = (restrictedAgents!.items as Array<{ id: string }>).map((a) => a.id);
    expect(readable).not.toContain(hidden);
    expect(readable.filter((id) => byId.includes(id))).toEqual(byId.filter((id) => id !== hidden));
  });

  it('Agent.importsPage: by position, a position being unique within an Agent', async () => {
    // A parent that imports two Agents at positions inserted 5, then 3: the page answers 3, 5.
    const parent = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'imp-parent', urn: `al9342:imp-parent:${generateId().slice(-6)}`, visibility: 'ORGANIZATION', createdBy: admin } as never })).id;
    await createDbAgentImport(db, parent, va1, { position: 5 });
    await createDbAgentImport(db, parent, va2, { position: 3 });
    const page = await pageOf('Agent', 'imports', await agentRow(parent), as(admin));
    const positions = (page!.items as Array<{ position: number }>).map((r) => r.position);
    expect(positions).toEqual([3, 5]);
    // A second import at a taken position is refused by the database, so the position alone is a total order.
    const other = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'imp-other', urn: `al9342:imp-other:${generateId().slice(-6)}`, visibility: 'ORGANIZATION', createdBy: admin } as never })).id;
    await createDbAgentImport(db, other, va1, { position: 1 });
    await expect(createDbAgentImport(db, other, va2, { position: 1 })).rejects.toThrow(/Unique constraint|position/);
  });
});
