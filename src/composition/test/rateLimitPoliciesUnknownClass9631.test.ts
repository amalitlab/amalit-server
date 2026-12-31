import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

/** #9631: `rateLimitPolicies` lists the classes this release knows; a row of a class a later release added is neither validated nor listed. */
const server = new ApolloServer<Context>({ typeDefs, resolvers });
let userId: string;
beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { id: generateId(), githubId: 963100, githubUsername: 'rate-admin-9631', roles: ['ADMIN'] } })).id;
});
describe('#9631 rateLimitPolicies beside a row of an unknown class', () => {
  it('lists the six known classes and nothing else, and does not refuse', async () => {
    // Only seeds: the first read makes the server write the six known policy rows; the assertions are on the second read, after the unknown row is added.
    await server.executeOperation({ query: '{ rateLimitPolicies { fieldClass } }' }, { contextValue: { db, userId, roles: ['ADMIN'] } as Context });
    await db.$executeRaw`
      INSERT INTO rate_limit_policies (field_class, principal_limit, key_limit, ip_limit, window_seconds, retention_seconds, enforcement_mode)
      VALUES ('NEWER_CLASS', 1, 1, 1, 3600, 86400, 'LOG_ONLY')`;
    const r = await server.executeOperation({ query: '{ rateLimitPolicies { fieldClass } }' }, { contextValue: { db, userId, roles: ['ADMIN'] } as Context });
    if (r.body.kind !== 'single') throw new Error('single response required');
    expect(r.body.singleResult.errors).toBeUndefined();
    expect((r.body.singleResult.data as any).rateLimitPolicies.map((p: any) => p.fieldClass).sort())
      .toEqual(['CREDENTIALS', 'FAN_OUT_READS', 'OTHER_READS', 'OUTBOUND', 'SESSION_CREDENTIALS', 'WRITES']);
  });
});
