/**
 * #6293 — the organizations list and `agent(ref:)` answer without one lookup per row.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import {
  AGENT_DOCUMENT, CALLERS, ORGANIZATIONS_DOCUMENT, agentId, seedOrganizations, type Caller,
} from './organizationReads6293.fixture.js';

const measured = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
measured.$on('query', (e) => statements.push(e.query));
const server = new ApolloServer<Context>({ typeDefs, resolvers });

async function ask(caller: Caller, query: string, variables: Record<string, unknown>) {
  statements = [];
  const response = await server.executeOperation(
    { query, variables },
    { contextValue: { ...caller, db: measured as unknown as typeof db } },
  );
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Plain JSON: what the client receives.
  const answer = JSON.parse(JSON.stringify({
    data: response.body.singleResult.data ?? null,
    errors: (response.body.singleResult.errors ?? []).map((e) => ({ message: e.message, path: e.path, code: e.extensions?.code })),
  }));
  return { answer, count: statements.length };
}

afterAll(async () => {
  await measured.$disconnect();
  await server.stop();
});

describe('#6293 statements of the organizations list and agent(ref:)', () => {
  const counts: Record<string, number> = {};
  const answers: Record<string, unknown> = {};

  beforeAll(async () => {
    await cleanDb(db);
    await seedOrganizations(db, 12);
    for (const [name, caller] of Object.entries(CALLERS)) {
      for (const limit of [3, 12]) {
        const list = await ask(caller, ORGANIZATIONS_DOCUMENT, { limit, offset: 0 });
        counts[`${name} list ${limit}`] = list.count;
        answers[`${name} list ${limit}`] = list.answer;
      }
      for (const j of [0, 1, 2, 3]) {
        const one = await ask(caller, AGENT_DOCUMENT, { ref: agentId(0, j) });
        counts[`${name} agent ${j}`] = one.count;
        answers[`${name} agent ${j}`] = one.answer;
      }
    }
    if (process.env.DUMP_6293) writeFileSync(process.env.DUMP_6293, JSON.stringify({ counts, answers }, null, 1));
  }, 240_000);

  it('the fixture answers rows, so the budgets below measure real work', () => {
    const list = answers['admin list 12'] as { data: { organizations: { items: Array<{ agents: unknown[]; apps: unknown[] }> } } };
    expect(list.data.organizations.items).toHaveLength(12);
    expect(list.data.organizations.items[0]!.agents.length).toBeGreaterThan(0);
    expect(list.data.organizations.items[0]!.apps.length).toBeGreaterThan(0);
  });

  it.each(['admin', 'owner', 'reader'])('%s: four times the organizations costs fewer than twenty more statements', (name) => {
    expect(counts[`${name} list 12`]! - counts[`${name} list 3`]!).toBeLessThan(20);
  });
});
