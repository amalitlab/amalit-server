/**
 * #7423 F8 (BLIND of #7384; cor:api:010:02 "Previewing it"): an `app-memory-link` collision row with a null `appId` is
 * impossible (the query reads `app_memory_links.app_id`), and the preview says so loudly instead of dropping the row.
 *
 * - `readableUserMergeCollisions` throws an `Error` whose message names only the row's `resourceId`.
 * - Through the GraphQL server, the caller gets the redacted internal error and no preview at all, never a partial one.
 * - CONTROL: the same stubbed row with its `appId` is listed, so the refusal comes from the null and not from the stub.
 *
 * The row is fed through a stubbed `$queryRaw`: the live query cannot produce it, which is also why QA runs no stack here.
 * Here, not in `platform`: the GraphQL case needs the assembled server and its error formatter.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { INTERNAL_ERROR_CODE, INTERNAL_ERROR_MESSAGE } from '../../shared/lib/internalFault.js';
import { approvedMergeProof } from '../../modules/auth/test/mergeConsent.js';
import type { AuthRequest } from '../../modules/auth/lib/auth/authRequest.js';
import { readableUserMergeCollisions } from '../../modules/platform/lib/userMergeCollisions.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

let admin: string;
let source: string;
let target: string;
let appId: string;
let memoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  const person = async (h: string, roles: Array<'ADMIN' | 'READER'> = ['READER']) =>
    (await db.user.create({ data: { handle: `${h}-${n}`, roles } })).id;
  admin = await person('n7423-admin', ['ADMIN']);
  source = await person('n7423-source');
  target = await person('n7423-target');
  const org = await db.organization.create({ data: { name: 'N7423', urn: `n7423-${n}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'OWNER' } });
  appId = (await db.app.create({ data: { name: 'linked', urn: `${org.urn}:linked`, organizationId: org.id } })).id;
  memoryId = (await db.memory.create({ data: {
    name: 'linked-k', urn: `${org.urn}:linked-k`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id,
  } })).id;
});

/**
 * The shared client, except that the platform collision query (the one reading `app_memory_links`) answers `row`. Every
 * other read, raw or not, goes to the database.
 */
function stubbedLinkRow(row: { appId: string | null }) {
  const stub = [{ kind: 'app-memory-link', resourceId: memoryId, rule: 'target-wins', appId: row.appId }];
  let served = 0;
  const client = new Proxy(db, {
    get(real, prop) {
      const value: unknown = Reflect.get(real, prop, real);
      if (prop !== '$queryRaw') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(real) : value;
      return (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!strings.join('').includes('app_memory_links')) return real.$queryRaw(strings, ...values);
        served += 1;
        return Promise.resolve(stub);
      };
    },
  });
  return { db: client as typeof db, served: () => served };
}

const asAdmin = (client: typeof db): AuthRequest => ({ db: client, userId: admin, roles: ['ADMIN'] } as AuthRequest);
const noAppIdMessage = () => `app-memory-link collision row for memory ${memoryId} has no appId`;

describe('#7423 F8: a null appId on an app-memory-link row', () => {
  it('CONTROL: the stubbed row with its appId is listed', async () => {
    const stub = stubbedLinkRow({ appId });
    expect(await readableUserMergeCollisions(asAdmin(stub.db), source, target))
      .toEqual([{ kind: 'app-memory-link', resourceId: memoryId, rule: 'target-wins', appId }]);
    expect(stub.served()).toBe(1);
  });

  it('throws an Error naming only the row’s resourceId, instead of dropping the row', async () => {
    const stub = stubbedLinkRow({ appId: null });
    const failure = await readableUserMergeCollisions(asAdmin(stub.db), source, target).then(
      rows => ({ rows }),
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(noAppIdMessage());
    expect(stub.served()).toBe(1);
  });

  it('reaches the caller of mergeUsersPreview as the redacted internal error, with no preview', async () => {
    const proof = await approvedMergeProof(db, source, target, admin);
    const before = await db.userMergeConsent.findFirstOrThrow({ where: { sourceUserId: source, targetUserId: target } });
    const stub = stubbedLinkRow({ appId: null });
    const api = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    await api.start();
    try {
      const response = await api.executeOperation({
        query: `query($input: MergeUsersPreviewInput!) { mergeUsersPreview(input: $input) { entitlements { kind resourceId rule appId } } }`,
        variables: { input: { source, target, consentProof: proof } },
      }, { contextValue: asAdmin(stub.db) as unknown as Context });
      expect(response.body.kind).toBe('single');
      const result = response.body.kind === 'single' ? response.body.singleResult : undefined;
      expect(result?.data).toBeNull();
      expect(result?.errors).toHaveLength(1);
      expect(result?.errors?.[0]).toMatchObject({ message: INTERNAL_ERROR_MESSAGE, extensions: { code: INTERNAL_ERROR_CODE } });
      expect(JSON.stringify(result)).not.toContain(memoryId);
    } finally {
      await api.stop();
    }
    expect(stub.served()).toBe(1);
    // A preview: the proof is neither spent nor extended.
    expect(await db.userMergeConsent.findFirstOrThrow({ where: { sourceUserId: source, targetUserId: target } })).toEqual(before);
  });
});
