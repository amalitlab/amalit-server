/**
 * #8375 (#2213 S4) — `Query.resolveAiServiceConfigsPage`, the additive page sibling of `resolveAiServiceConfigs`.
 * Spec: hrn:node:hadronmemory.com:specs:cor:api:120:04 (every list is paged), :05 (offset only, no cursor).
 *
 * Pins, per the gate (Xan) and the spec FIT (Vera, AT0.17875.1):
 *   - a set larger than the page returns `limit` rows, the real `total` and `hasMore`; the rest follows at the next offset;
 *   - the rows page AFTER the name dedup (innermost owner wins), in `name` order, with no name repeated or lost;
 *   - one test per refusal path, each answering as the old field does (code AND message):
 *     unreadable App (also before an unknown agentRef is resolved), uninstalled Agent (answers as no such Agent, #1946), no caller;
 *   - a non-manager row is masked INSIDE a page (`params`, `apiKeyPreview` null) and still counted in `total`;
 *   - the default size is `PAGE_ARGS_DEFAULT`, a limit over `PAGE_ARGS_MAX` is clamped, no `after` argument exists;
 *   - the old field is unchanged: the complete, unpaged set.
 */
import { ApolloServer } from '@apollo/server';
import type { Organization, User, Agent, App } from '../../../../../generated/prisma/index.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { PAGE_ARGS_DEFAULT, PAGE_ARGS_MAX } from '../../../../../shared/api/graphql/pageBounds.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const Q = resolvers.Query as any;
const api = new ApolloServer<Context>({ typeDefs, resolvers });
/** The same schema with the served error formatter: a refusal's `code` exists on the wire, not on the thrown ref error. */
const wire = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
let customer: Organization, vendor: Organization, admin: User, member: User, outsider: User, agent: Agent, app: App, otherAgent: Agent;
const ctx = (userId: string | undefined): Context => ({ db, userId, roles: ['READER'] } as Context);
const SECRET_PREVIEW = '…abcd';
const pad = (i: number) => String(i).padStart(3, '0');

async function seedAgentConfigs(count: number, prefix = 'agent') {
  await db.aiServiceConfig.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      agentId: agent.id, name: `${prefix}-${pad(i)}`, provider: 'openai', model: 'm', enabled: true,
      apiKeyEncrypted: encryptToken('k'), apiKeyPreview: SECRET_PREVIEW, params: { temperature: 0.2 },
    })),
  });
}

/** The wire refusal of the old field or of the page field: its message and extensions (bar the per-request ones), or null when it answered. */
async function refusal(field: 'resolveAiServiceConfigs' | 'resolveAiServiceConfigsPage', args: { appRef?: string; agentRef?: string }, c: Context) {
  const select = field === 'resolveAiServiceConfigs' ? 'id' : 'total';
  const res = await wire.executeOperation(
    { query: `query($appRef: ID, $agentRef: ID) { ${field}(appRef: $appRef, agentRef: $agentRef) { ${select} } }`, variables: args },
    { contextValue: c },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected');
  const errors = res.body.singleResult.errors;
  if (!errors) return null;
  // Exactly one error: a second one would be hidden by reading only the first.
  if (errors.length !== 1) {
    const seen = errors.map((e) => ({ message: e.message, code: e.extensions?.code }));
    throw new Error(`expected exactly one error, got ${errors.length}: ${JSON.stringify(seen)}`);
  }
  const error = errors[0];
  const { requestId: _request, stacktrace: _stack, ...extensions } = error.extensions ?? {};
  return { message: error.message, ...extensions } as { message: string; code?: unknown } & Record<string, unknown>;
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId();
  customer = await db.organization.create({ data: { name: 'Customer', urn: `customer-${s}.example` } });
  vendor = await db.organization.create({ data: { name: 'Vendor', urn: `vendor-${s}.example` } });
  [admin, member, outsider] = await Promise.all(['admin', 'member', 'outsider'].map((h) => db.user.create({ data: { handle: `${h}-${s}`, roles: ['READER'] } })));
  await db.orgMember.create({ data: { organizationId: customer.id, userId: admin.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { organizationId: vendor.id, name: 'Assistant', urn: `${vendor.urn}:assistant`, visibility: 'ORGANIZATION' } });
  otherAgent = await db.agent.create({ data: { organizationId: vendor.id, name: 'Other', urn: `${vendor.urn}:other`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: customer.id, name: 'Workspace', urn: `${customer.urn}:workspace` } });
  await db.appMember.createMany({ data: [
    { appId: app.id, userId: admin.id, role: 'admin' },
    { appId: app.id, userId: member.id, role: 'reader' },
  ] });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await createDbAgentOrgGrant(db, customer.id, agent.id);
});

describe('resolveAiServiceConfigsPage: paging', () => {
  it('25 rows at limit 10 are 10 + 10 + 5, with the real total and hasMore', async () => {
    await seedAgentConfigs(25);
    const read = (offset: number) => Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id, limit: 10, offset }, ctx(member.id));
    const [p1, p2, p3] = [await read(0), await read(10), await read(20)];
    expect([p1.items.length, p2.items.length, p3.items.length]).toEqual([10, 10, 5]);
    expect([p1.hasMore, p2.hasMore, p3.hasMore]).toEqual([true, true, false]);
    expect([p1.total, p2.total, p3.total]).toEqual([25, 25, 25]);
    expect(await read(25)).toMatchObject({ items: [], total: 25, hasMore: false });
  });

  it('serves PAGE_ARGS_DEFAULT with no limit and clamps a limit over PAGE_ARGS_MAX', async () => {
    await seedAgentConfigs(PAGE_ARGS_MAX + 1);
    const base = { appRef: app.id, agentRef: agent.id };
    const dflt = await Q.resolveAiServiceConfigsPage({}, base, ctx(member.id));
    expect(dflt.items).toHaveLength(PAGE_ARGS_DEFAULT);
    expect(dflt).toMatchObject({ total: PAGE_ARGS_MAX + 1, hasMore: true });
    const capped = await Q.resolveAiServiceConfigsPage({}, { ...base, limit: 100_000 }, ctx(member.id));
    expect(capped.items).toHaveLength(PAGE_ARGS_MAX);
    expect(capped).toMatchObject({ total: PAGE_ARGS_MAX + 1, hasMore: true });
    expect(await Q.resolveAiServiceConfigsPage({}, { ...base, limit: 0 }, ctx(member.id))).toMatchObject({ items: [], total: PAGE_ARGS_MAX + 1, hasMore: true });
  });

  it('has no `after` cursor argument (offset only, cor:api:120:05)', async () => {
    const res = await api.executeOperation({ query: `query { resolveAiServiceConfigsPage(appRef: "${app.id}", after: "x") { total } }` }, { contextValue: ctx(member.id) });
    if (res.body.kind !== 'single') throw new Error('unexpected');
    expect(res.body.singleResult.errors?.[0]?.message).toMatch(/after/);
  });

  it('is reachable through GraphQL with items, total and hasMore', async () => {
    await seedAgentConfigs(3);
    const res = await api.executeOperation({ query: `query { resolveAiServiceConfigsPage(appRef: "${app.id}", agentRef: "${agent.id}", limit: 2) { total hasMore items { name } } }` }, { contextValue: ctx(member.id) });
    if (res.body.kind !== 'single') throw new Error('unexpected');
    expect(res.body.singleResult.errors).toBeUndefined();
    expect(res.body.singleResult.data!.resolveAiServiceConfigsPage).toMatchObject({ total: 3, hasMore: true, items: [{ name: 'agent-000' }, { name: 'agent-001' }] });
  });
});

describe('resolveAiServiceConfigsPage: order and dedup', () => {
  it('pages the DEDUPED set in name order: an inner owner shadows an outer name, no name repeats or disappears', async () => {
    // Insertion order differs from name order on purpose, and the App and Agent levels share names.
    await db.aiServiceConfig.createMany({ data: ['m', 'b', 'x', 'a', 'q', 'd'].map((n) => ({ agentId: agent.id, name: n, provider: 'openai', model: 'agent-model', enabled: true })) });
    await db.aiServiceConfig.createMany({ data: ['b', 'q', 'z'].map((n) => ({ appId: app.id, name: n, provider: 'openai', model: 'app-model', enabled: true })) });
    await db.aiServiceConfig.createMany({ data: ['a', 'z', 'c'].map((n) => ({ organizationId: customer.id, name: n, provider: 'openai', model: 'org-model', enabled: true })) });
    await db.aiServiceConfig.create({ data: { agentId: agent.id, name: 'off', provider: 'openai', model: 'x', enabled: false } });
    const read = (offset: number) => Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id, limit: 3, offset }, ctx(member.id));
    const pages = [await read(0), await read(3), await read(6)];
    const rows = pages.flatMap((p: any) => p.items);
    expect(rows.map((r: any) => r.name)).toEqual(['a', 'b', 'c', 'd', 'm', 'q', 'x', 'z']);
    expect(pages.map((p: any) => p.total)).toEqual([8, 8, 8]);
    expect(pages.map((p: any) => p.hasMore)).toEqual([true, true, false]);
    // The innermost owner won each shadowed name.
    const model = Object.fromEntries(rows.map((r: any) => [r.name, r.model]));
    expect(model).toMatchObject({ a: 'agent-model', b: 'app-model', c: 'org-model', q: 'app-model', z: 'app-model' });
  });

  it('the rows and their order are those of the old field', async () => {
    await seedAgentConfigs(23);
    const old = await Q.resolveAiServiceConfigs({}, { appRef: app.id, agentRef: agent.id }, ctx(member.id));
    const page = await Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id, limit: 200 }, ctx(member.id));
    expect(page.items.map((r: any) => r.id)).toEqual(old.map((r: any) => r.id));
    expect(page.total).toBe(old.length);
  });

  it('the old field still returns the complete set above 20, unpaged', async () => {
    await seedAgentConfigs(25);
    expect(await Q.resolveAiServiceConfigs({}, { appRef: app.id, agentRef: agent.id }, ctx(member.id))).toHaveLength(25);
  });
});

describe('resolveAiServiceConfigsPage: gate parity (one test per refusal path)', () => {
  const both = (args: { appRef?: string; agentRef?: string }, c: Context) =>
    Promise.all([refusal('resolveAiServiceConfigs', args, c), refusal('resolveAiServiceConfigsPage', args, c)]);
  const forbidden = { code: 'FORBIDDEN', message: 'Forbidden' };
  const agentUrn = (slug: string) => `hrn:agent:${vendor.urn}:${slug}`;

  it('an App the caller cannot read answers FORBIDDEN, exactly as the old field', async () => {
    await seedAgentConfigs(5);
    const [old, page] = await both({ appRef: app.id, agentRef: agent.id }, ctx(outsider.id));
    expect(old).toEqual(forbidden);
    expect(page).toEqual(old);
  });

  it('the App is refused before the Agent is resolved: an outsider with an unknown agentRef gets the App refusal (#1946)', async () => {
    const [old, page] = await both({ appRef: app.id, agentRef: agentUrn('nobody') }, ctx(outsider.id));
    expect(page).toEqual(forbidden);
    expect(old).toEqual(forbidden);
  });

  it('an Agent not installed in the App answers as "no such Agent", code and message, with no Agent id (#1946)', async () => {
    await db.aiServiceConfig.create({ data: { agentId: otherAgent.id, name: 'secret-config', provider: 'openai', model: 'm', enabled: true } });
    const ref = agentUrn('other'), nobody = agentUrn('nobody');
    const [old, page] = await both({ appRef: app.id, agentRef: ref }, ctx(member.id));
    const unknown = await refusal('resolveAiServiceConfigsPage', { appRef: app.id, agentRef: nobody }, ctx(member.id));
    const scrubbed = (result: typeof page, needle: string) => result && { ...result, message: result.message.split(needle).join('<ref>') };
    expect(unknown?.code).toBe('AGENT_NOT_FOUND');
    expect(scrubbed(page, ref)).toEqual(scrubbed(unknown, nobody));
    expect(page).toEqual(old);
    expect(JSON.stringify(page)).not.toContain(otherAgent.id);
  });

  it('no signed-in caller answers FORBIDDEN, as the old field', async () => {
    const [old, page] = await both({ appRef: app.id, agentRef: agent.id }, ctx(undefined));
    expect(old).toEqual(forbidden);
    expect(page).toEqual(old);
  });

  it('an App member with no appRef is refused FORBIDDEN, as the old field refuses', async () => {
    const [old, page] = await both({ agentRef: agent.id }, ctx(member.id));
    expect(old).toEqual(forbidden);
    expect(page).toEqual(old);
  });

  it('the membership check and the installed/licence check run once per request, not once per row', async () => {
    await seedAgentConfigs(30);
    // Counted per model, over every operation: a per-row check through any other operation on these models fails too.
    // The exact count of 1 is by design (#8471 gate, item 1): the checks run once per request, so a second read of one of these
    // models, through any operation, is the regression this pins. Limits: top-level operations only (reads nested in an
    // `include` are not counted), and no page-size comparison; the 30 rows against `limit: 30` make a per-row read show as 30.
    const reads: Record<string, number> = {};
    const operations: Record<string, number> = {};
    const counting = db.$extends({ query: { $allModels: { $allOperations({ model, operation, args, query }) {
      reads[model] = (reads[model] ?? 0) + 1;
      operations[`${model}.${operation}`] = (operations[`${model}.${operation}`] ?? 0) + 1;
      return query(args);
    } } } });
    const page = await Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id, limit: 30 }, { ...ctx(member.id), db: counting as unknown as Context['db'] });
    expect(page.items).toHaveLength(30);
    // `AppMember` is the membership check; `AppAgent` (the installation) and `AgentOrgGrant` (the licence) are the installed check.
    // The failure message carries every model.operation count, so a stray read names its operation.
    expect([reads['AppMember'], reads['AppAgent'], reads['AgentOrgGrant']], JSON.stringify(operations)).toEqual([1, 1, 1]);
  });
});

describe('resolveAiServiceConfigsPage: per-row masking', () => {
  it('a non-manager sees every row inside the page, with params and apiKeyPreview nulled; total still counts them', async () => {
    await seedAgentConfigs(12);
    const page = await Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id, limit: 5, offset: 5 }, ctx(member.id));
    expect(page.items).toHaveLength(5);
    expect(page.total).toBe(12);
    for (const row of page.items) expect(row).toMatchObject({ params: null, apiKeyPreview: null });
    expect(JSON.stringify(page)).not.toContain(SECRET_PREVIEW);
  });

  it('a manager row is unmasked beside a masked one in the same page', async () => {
    await db.aiServiceConfig.create({ data: { appId: app.id, name: 'app-level', provider: 'openai', model: 'm', enabled: true, apiKeyEncrypted: encryptToken('k'), apiKeyPreview: SECRET_PREVIEW, params: { temperature: 0.5 } } });
    await seedAgentConfigs(1);
    const page = await Q.resolveAiServiceConfigsPage({}, { appRef: app.id, agentRef: agent.id }, ctx(admin.id));
    const byName = Object.fromEntries(page.items.map((r: any) => [r.name, r]));
    expect(byName['app-level']).toMatchObject({ apiKeyPreview: SECRET_PREVIEW, params: { temperature: 0.5 } });
    expect(byName['agent-000']).toMatchObject({ apiKeyPreview: null, params: null });
    expect(page.total).toBe(2);
  });
});
