/**
 * amalit-server#10154: `openSignInRemovalsPage` run as a GraphQL operation against the real schema (BLIND F7): the typed fields, the
 * notice enum, the DateTime output and the default page. It lives here because it needs the assembled schema (the auth module's own
 * tests may not import the composition). The door, order and paging are pinned in src/modules/auth/lib/signIns/signInRemovalList10154.test.ts.
 * Mutant: a field, the enum or the default page size of the typeDef differs from the resolver's answer: the operation errors or the counts differ.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { portalPersonCtx } from '../../modules/auth/test/portalPerson.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

let admin: string;
let sue: string;
const mkUser = async (handle: string, roles: ('ADMIN' | 'READER')[]) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles, googleId: `g-${handle}`, appleId: `a-${handle}` } })).id;

async function seed(user: string, daysAgo: number, status: 'PENDING' | 'SENT', sentDaysAgo: number | null, provider: 'apple' | 'google' = 'apple') {
  const requestId = generateId();
  const [{ t }] = await db.$queryRaw<{ t: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${daysAgo}::int) AS t`;
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${user}, ${provider}, ${admin}, 'administrator', 'verified by video call', ${t}::timestamp + interval '7 days', ${t}::timestamp)`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, ${provider}, ${t}::timestamp + interval '7 days', ${status}::"UserDeletionNoticeStatus",
      CASE WHEN ${status} = 'SENT' AND ${sentDaysAgo}::int IS NOT NULL THEN (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${sentDaysAgo}::int) END,
      (clock_timestamp() AT TIME ZONE 'UTC'))`;
}

beforeEach(async () => {
  await cleanDb(db);
  admin = await mkUser('admin10154g', ['ADMIN']);
  sue = await mkUser('sue10154g', ['READER']);
});

describe('openSignInRemovalsPage as a GraphQL operation', () => {
  it('answers the typed fields, the notice enum and the default page of 20 through the schema', async () => {
    await seed(sue, 30, 'PENDING', null);
    await seed(sue, 3, 'SENT', null, 'google');
    for (let i = 0; i < 24; i++) await seed(await mkUser(`bulk${i}g`, ['READER']), 1, 'PENDING', null);
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const ctx = { ...(await portalPersonCtx(db, admin)), db } as unknown as Context;
    const res = await server.executeOperation(
      { query: '{ openSignInRemovalsPage { total hasMore nextCursor items { id userId provider reason requestedBy requestedAt effectiveAt state notice noticeSentAt waitingPastDate } } }' },
      { contextValue: ctx });
    const body = res.body.kind === 'single' ? res.body.singleResult : null;
    expect(body?.errors).toBeUndefined();
    const page = (body!.data as any).openSignInRemovalsPage;
    expect(page.items).toHaveLength(20);
    expect(page.total).toBe(26);
    expect(page.hasMore).toBe(true);
    expect(typeof page.nextCursor).toBe('string');
    expect(page.items[0]).toMatchObject({ state: 'OPEN', notice: 'WAITING', waitingPastDate: true, userId: sue, requestedBy: admin });
    expect(typeof page.items[0].requestedAt).toBe('string');
    expect(page.items[1]).toMatchObject({ notice: 'SENT_TIME_UNKNOWN', noticeSentAt: null, waitingPastDate: false });
  });
});
