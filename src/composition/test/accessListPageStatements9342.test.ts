/**
 * #9342 (S6 of #2213, cor:api:120:04), PR 2: what a page of an access list costs on many parents. Each `<field>Page` is the old
 * field itself cut into a page (`pageOfField`), so a page on N parents runs exactly the statements the old field runs on them:
 * selecting the pages instead of the lists adds no statement (a page holding every row runs the same ones, a smaller page fewer), and the lists that #6293 holds to one
 * statement per tick stay there. Measured on the #6293 fixture (12 organizations, their Agents and Apps).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { CALLERS, seedOrganizations, type Caller } from './organizationReads6293.fixture.js';
import { statementDiff } from './statementDiff9517.js';
import { countLookups } from './statementLookups9543.js';

const measured = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
measured.$on('query', (e) => statements.push(e.query));
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });

/** #9543: `count` is the LOOKUPS the request made (a merged by-id read of n ids is n), not the statements Prisma happened to send. */
async function ask(caller: Caller, query: string) {
  statements = [];
  const response = await server.executeOperation({ query, variables: { limit: 12 } }, { contextValue: { ...caller, db: measured as unknown as typeof db } });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(response.body.singleResult.errors).toBeUndefined();
  return { data: response.body.singleResult.data as any, count: countLookups(statements), ran: [...statements] };
}

afterAll(async () => {
  await measured.$disconnect();
  await server.stop();
});

/** The same selection twice: the old lists, and their pages (a page of `size` rows each). */
const AGENT_LISTS = (page: string | null) => page
  ? `memoryItemsPage${page} { total items { id } } importsPage${page} { total items { position } } importedByPage${page} { total items { position } } appAgentsPage${page} { total items { app { id } } } orgGrantsPage${page} { total items { orgId } }`
  : 'memoryItems { id } imports { position } importedBy { position } appAgents { app { id } } orgGrants { orgId }';
const APP_LISTS = (page: string | null) => page
  ? `membersPage${page} { total items { userId } } appAgentsPage${page} { total items { agent { id } } } agentsPage${page} { total items { id } } attachedMemoriesPage${page} { total items { createdAt } }`
  : 'members { userId } appAgents { agent { id } } agents { id } attachedMemories { createdAt }';
const document = (page: string | null) => `query($limit: Int) { organizations(limit: $limit) { items {
  ${page
    ? `membersPage${page} { total items { id } } memoriesPage${page} { total items { id } } subscriptionsPage${page} { total items { id } } agentOrgGrantsPage${page} { total items { agentId } }
       agentsPage${page} { total items { id ${AGENT_LISTS(page)} } } appsPage${page} { total items { id ${APP_LISTS(page)} } }`
    : `members { id } memories { id } subscriptions { id } agentOrgGrants { agentId }
       agents { id ${AGENT_LISTS(null)} } apps { id ${APP_LISTS(null)} }`}
} } }`;

const counts: Record<string, { lists: number; one: number }> = {};
afterAll(() => { if (process.env.DUMP_9342) console.log(JSON.stringify(counts)); });

describe('#9342 a page on many parents runs the statements its old field runs', () => {
  beforeAll(async () => {
    await cleanDb(db);
    await seedOrganizations(db, 12);
  }, 240_000);

  it.each(['admin', 'owner', 'reader', 'outsider', 'appKey', 'impersonatedReader'])('%s: the pages add no statement to the lists, at any page size', async (name) => {
    const caller = CALLERS[name]!;
    const lists = await ask(caller, document(null));
    // A page holding every row runs exactly the lists' statements; a smaller page runs fewer (the rows it leaves out are not
    // resolved further), never more.
    const all = await ask(caller, document('(limit: 200)'));
    // #9517: when the counts differ the failure prints both statement lists and the statements only one ran; equal counts print nothing.
    const dump = all.count === lists.count ? '' : `\n${statementDiff('lists', lists.ran, `pages (limit: 200)`, all.ran)}`;
    expect(all.count, `${name} (limit: 200)${dump}`).toBe(lists.count);
    for (const page of ['(limit: 1)', '(limit: 0)']) {
      const paged = await ask(caller, document(page));
      expect(paged.count, `${name} ${page}`).toBeLessThanOrEqual(lists.count);
    }
    counts[name] = { lists: lists.count, one: (await ask(caller, document('(limit: 1)'))).count };
    // The answers are the same rows: the organizations' totals equal the lists' lengths.
    const pages = await ask(caller, document('(limit: 200)'));
    const items = (d: any) => d.organizations.items as any[];
    expect(items(pages.data).map((o) => o.agentsPage.total)).toEqual(items(lists.data).map((o) => o.agents.length));
    expect(items(pages.data).map((o) => o.appsPage.total)).toEqual(items(lists.data).map((o) => o.apps.length));
  }, 120_000);

  it('the fixture answers rows on the nested pages, so the counts above measure real work', async () => {
    const owner = await ask(CALLERS.owner!, document('(limit: 200)'));
    const orgs = owner.data.organizations.items as any[];
    expect(orgs).toHaveLength(12);
    expect(orgs[0].agentsPage.total).toBeGreaterThan(0);
    expect(orgs[0].appsPage.items[0].membersPage.total).toBeGreaterThan(0);
    expect(orgs[0].agentsPage.items.some((a: any) => a.importsPage.total > 0)).toBe(true);
  }, 120_000);
});
