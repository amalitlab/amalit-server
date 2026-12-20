/**
 * #6153 (Holger's answer A to question QLE, 2026-12-15): the agent-addressed v1 begin of an asset upload,
 * `Mutation.beginAssetUpload(input: BeginAssetUploadInput!)`, is removed from the API. It was marked as replaced by
 * `beginAssetUploadV2` (memory-addressed) since spec 006, no first-party client called it, and its code was the memory
 * layer's last import from the modules above it.
 *
 * Pinned here:
 *   1. The mutation and its input type are gone from the schema; the memory-addressed begin, the result type both
 *      answered, and the other asset doors (v1 `agentAssets` and `setAgentAssetUploadEnabled` included) stay.
 *   2. No composed resolver is left for the removed field.
 *   3. A client that still sends the old mutation gets a GraphQL validation error naming the field, before any resolver
 *      runs (no data, and the context's database is an empty object no resolver could use).
 *   4. The memory layer (`core`) has no recorded upward import left.
 */
import { readFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';

const OLD_BEGIN = `mutation { beginAssetUpload(input: { agentUrn: "acme:buno", filename: "a.png", mimeType: "image/png",
  sizeBytes: 10, uploadIntent: USER }) { uploadId putUrl } }`;

describe('#6153 the agent-addressed beginAssetUpload is removed', () => {
  const schema = buildSchema(typeDefs);
  const mutation = schema.getMutationType() as GraphQLObjectType;

  it('leaves the schema with its input type; the memory-addressed begin and the other asset doors stay', () => {
    const fields = mutation.getFields();
    expect(fields.beginAssetUpload).toBeUndefined();
    expect(schema.getType('BeginAssetUploadInput')).toBeUndefined();
    expect(String(fields.beginAssetUploadV2?.type)).toBe('BeginAssetUploadResult!');
    expect(String(fields.beginAssetUploadV2?.args.find((a) => a.name === 'input')?.type)).toBe('BeginAssetUploadV2Input!');
    for (const kept of ['completeAssetUpload', 'setAgentAssetUploadEnabled', 'setAssetPublicLink', 'softDeleteAsset', 'restoreAsset']) {
      expect(fields[kept], kept).toBeDefined();
    }
    expect(schema.getQueryType()?.getFields().agentAssets).toBeDefined();
  });

  it('leaves no composed resolver for the removed field', () => {
    const composed = resolvers.Mutation as Record<string, unknown>;
    expect(composed).not.toHaveProperty('beginAssetUpload');
    expect(typeof composed.beginAssetUploadV2).toBe('function');
    expect(typeof composed.setAgentAssetUploadEnabled).toBe('function');
  });

  it('answers a client that still sends it with a validation error naming the field, before any resolver runs', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    const res = await server.executeOperation(
      { query: OLD_BEGIN },
      { contextValue: { db: {} as Context['db'], userId: 'u-6153', roles: ['READER'] } as Context },
    );
    if (res.body.kind !== 'single') throw new Error('expected a single result');
    const errors = res.body.singleResult.errors ?? [];
    expect(errors).toHaveLength(1);
    expect(errors[0].extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
    expect(errors[0].message).toContain('beginAssetUpload');
    expect(res.body.singleResult.data).toBeUndefined();
  });

  it('leaves the memory layer with no recorded upward import', () => {
    const baseline = readFileSync(new URL('../../../scripts/modules/boundary-baseline.tsv', import.meta.url), 'utf8');
    const coreImports = baseline.split('\n').filter((l) => l.startsWith('import\tsrc/modules/core/'));
    expect(coreImports).toEqual([]);
  });
});
