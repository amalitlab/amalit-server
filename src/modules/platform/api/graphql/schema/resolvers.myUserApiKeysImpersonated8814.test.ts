/**
 * #8814: an impersonated read of the user's own API-key inventory (`myUserApiKeys`,
 * `myUserApiKeysPage`) answers `IMPERSONATION_READ_ONLY`, thrown in `userApiKeyInventoryScope` before any key row or
 * count is read. The refusal carries no row, preview, label or count. A non-impersonated owner still lists their keys
 * and a caller with no user still answers `UNAUTHENTICATED` (the order of the two checks is unchanged).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
const PREVIEW = 'hdr_u_SECRETPREVIEW8814';
const LABEL = 'label-8814-visible-only-to-the-owner';

let user: string;
let admin: string;

const ctx = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra } as Context);
const imp = (): Partial<Context> => ({
  impersonation: { sessionId: generateId(), actorUserId: admin, orgId: generateId(), expiresAt: new Date(Date.now() + 60_000) } as never,
});

async function refusalOf(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal, the call resolved');
}

async function gql(query: string, c: Context) {
  const res = await server.executeOperation({ query }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult;
}

beforeEach(async () => {
  await cleanDb(db);
  user = (await db.user.create({ data: { id: generateId(), handle: `ik-${generateId()}` } })).id;
  admin = (await db.user.create({ data: { id: generateId(), handle: `ia-${generateId()}`, roles: ['ADMIN'] } })).id;
  await db.userApiKey.createMany({
    data: Array.from({ length: 3 }, () => ({ id: generateId(), userId: user, keyHash: generateId(), keyPreview: PREVIEW, label: LABEL, oauthScopes: [] })),
  });
});
afterEach(() => vi.restoreAllMocks());

describe('#8814 an impersonated read of the key inventory answers IMPERSONATION_READ_ONLY', () => {
  it.each([
    ['myUserApiKeys', {}],
    ['myUserApiKeysPage', {}],
    ['myUserApiKeysPage', { limit: 0, includeHidden: true }],
  ])('%s %j', async (field, args) => {
    const err = await refusalOf(Q[field]({}, args, ctx(user, imp())));
    expect(err.extensions?.code).toBe('IMPERSONATION_READ_ONLY');
  });

  it('refuses before any key row or count is read', async () => {
    const find = vi.spyOn(db.userApiKey, 'findMany');
    const count = vi.spyOn(db.userApiKey, 'count');
    const tx = vi.spyOn(db, '$transaction');
    for (const field of ['myUserApiKeys', 'myUserApiKeysPage']) {
      await refusalOf(Q[field]({}, {}, ctx(user, imp())));
    }
    expect(find).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
    // Control: the same spies see the reads of a non-impersonated owner, so a spy that missed the delegate could not pass above.
    await Q.myUserApiKeys({}, {}, ctx(user));
    await Q.myUserApiKeysPage({}, {}, ctx(user));
    expect(find).toHaveBeenCalled();
    expect(count).toHaveBeenCalled();
    expect(tx).toHaveBeenCalled();
  });

  it('carries the HTTP 403 extension on both fields, as an impersonated mutation does', async () => {
    for (const field of ['myUserApiKeys', 'myUserApiKeysPage']) {
      const err = await refusalOf(Q[field]({}, {}, ctx(user, imp())));
      expect(err.extensions).toMatchObject({ code: 'IMPERSONATION_READ_ONLY', http: { status: 403 } });
    }
  });

  it('the refusal carries no row, preview, label or count (resolver and wire)', async () => {
    const err = await refusalOf(Q.myUserApiKeysPage({}, {}, ctx(user, imp())));
    const wire = await gql('{ myUserApiKeysPage { total items { id keyPreview label } } }', ctx(user, imp()));
    for (const text of [JSON.stringify({ message: err.message, extensions: err.extensions }), JSON.stringify(wire)]) {
      expect(text).not.toContain(PREVIEW);
      expect(text).not.toContain(LABEL);
      expect(text).not.toMatch(/"total"\s*:\s*\d/);
    }
    expect(wire.errors?.[0]?.extensions?.code).toBe('IMPERSONATION_READ_ONLY');
    expect(wire.data?.myUserApiKeysPage ?? null).toBeNull();
  });
});

describe('#8814 the other callers are unchanged', () => {
  it('a non-impersonated owner still lists their keys', async () => {
    expect(await Q.myUserApiKeys({}, {}, ctx(user))).toHaveLength(3);
    expect((await Q.myUserApiKeysPage({}, {}, ctx(user))).total).toBe(3);
  });

  it('a caller with no user is still UNAUTHENTICATED, with or without an impersonation context', async () => {
    for (const c of [ctx(undefined), ctx(undefined, imp())]) {
      expect((await refusalOf(Q.myUserApiKeys({}, {}, c))).extensions?.code).toBe('UNAUTHENTICATED');
      expect((await refusalOf(Q.myUserApiKeysPage({}, {}, c))).extensions?.code).toBe('UNAUTHENTICATED');
    }
  });
});
