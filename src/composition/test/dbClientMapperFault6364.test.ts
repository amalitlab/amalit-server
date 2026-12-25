/**
 * #6364 (cor:api:260:01): when the `refusalOfDatabaseError` filler itself throws, the database client lets the
 * database's own error pass, unchanged, and sends the filler's fault to the server log only.
 *
 * What is lost without it is the original error: a database error that a caller further up turns into a typed
 * refusal comes out as an internal error instead. So the pins hold the error object itself at the client, and one
 * typed refusal made from a real unique violation on each of GraphQL and MCP.
 */
import { ApolloServer } from '@apollo/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { provideDbClientNeeds } from '../hooks.js';
import { createTestableMcpServer } from '../mcp/server.js';

const MAPPER_FAULT = 'mapper-fault-6364 /srv/secret.ts';

const fault = new Error(MAPPER_FAULT);
/** Fills the slot with a mapper that throws, and records what the database threw at it. */
function breakTheMapper(): unknown[] {
  const seen: unknown[] = [];
  dbClientNeeds.provide('refusalOfDatabaseError', 'platform', (error) => {
    seen.push(error);
    throw fault;
  });
  return seen;
}

let userId: string;

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { handle: `db6364-${generateId().slice(-8)}`, roles: ['ADMIN'] } })).id;
});

afterEach(() => {
  provideDbClientNeeds();
  vi.restoreAllMocks();
});

describe('the client keeps the database\'s own error', () => {
  it('a model write throws the original error object, and the mapper\'s fault goes to the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen = breakTheMapper();
    const thrown = await db.user.create({ data: { id: userId, handle: 'twice-db6364', roles: [] } }).catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(thrown).toBe(seen[0]);
    expect((thrown as { code?: string }).code).toBe('P2002');
    expect(log).toHaveBeenCalledWith('[db] internal_fault', expect.objectContaining({ site: 'refusalOfDatabaseError', error: fault }));
  });

  it('a raw query does the same', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen = breakTheMapper();
    const thrown = await db.$queryRawUnsafe('SELECT no_such_column_6364').catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(thrown).toBe(seen[0]);
    expect(String((thrown as Error).message)).toContain('no_such_column_6364');
  });
});

describe('a typed refusal further up still applies, and no answer carries the mapper\'s message', () => {
  it('GraphQL: a taken preset name is still refused as taken', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    const create = () => graphql.executeOperation(
      {
        query: 'mutation($c: JSON!) { createDashboardWidgetPreset(type: USAGE_ACTIVITY, name: "taken", config: $c) { id } }',
        variables: { c: { windowDays: 30 } },
      },
      { contextValue: { workerCredential: null, db, userId, roles: ['READER'] } },
    );
    await create();
    const seen = breakTheMapper();
    const answer = await create();
    expect(seen).toHaveLength(1);
    if (answer.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(answer.body.singleResult.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(answer.body.singleResult.errors?.[0]?.message).toContain('taken');
    expect(JSON.stringify(answer.body.singleResult)).not.toContain('mapper-fault-6364');
  });

  it('MCP: a taken chat seq is still [chat_message_seq_conflict]', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const org = await db.organization.create({ data: { name: 'db6364', urn: `db6364-${generateId().slice(-8)}.test` } });
    await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
    const memory = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'db6364' }, { db, userId, roles: ['ADMIN'] } as Context);
    // A seq-less create is handed the seq of the soft-deleted top message, which the unique index refuses (#2622).
    for (const [loc, seq, deletedAt] of [['qa:messages:003-live', 3, null], ['qa:messages:004-gone', 4, new Date()]] as const) {
      await db.node.create({ data: { memoryId: memory.id, loc, name: loc, nodeType: 'chat-message', content: 'seeded', seq, deletedAt, createdBy: userId } });
    }
    const srv = createTestableMcpServer({ workerCredential: null, userId, roles: ['ADMIN'], clientId: `user:${userId}` });
    const seen = breakTheMapper();
    const text = await srv.callToolText('amalit_create_node', {
      urn: `urn:node:${memory.urn}:qa:messages:006-next`,
      name: '006-next',
      nodeType: 'chat-message',
      content: 'next',
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(text).toContain('[chat_message_seq_conflict]');
    expect(text).not.toContain('mapper-fault-6364');
  });
});
