/**
 * #9156 (hrn:node:hadronmemory.com:specs:cor:dmo:050:06): publishing an import that already exists. The same `position` and
 * `required` answers the existing import unchanged; another of either is refused with AGENT_IMPORT_ALREADY_EXISTS. Every
 * earlier gate still comes first, and no raw P2002 reaches the caller.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { MissingGrantError, PositionConflictError, publishAgentImport } from './publishAgentImport.js';

let org: { id: string; urn: string };
let parentId: string;
let childId: string;
let siblingId: string;
let admin: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'own', urn: `pai9156-${n}.example` }, select: { id: true, urn: true } });
  const agent = async (slug: string) =>
    (await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug } })).id;
  parentId = await agent('parent');
  childId = await agent('child');
  siblingId = await agent('sibling');
  await createDbAgentOrgGrant(db, org.id, childId);
  await createDbAgentOrgGrant(db, org.id, siblingId);
  admin = (await db.user.create({ data: { id: generateId(), name: 'admin', handle: `admin-9156-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
});

const publish = (position: number, opts: { importedAgentId?: string; required?: boolean; actorId?: string } = {}) =>
  publishAgentImport(db, { parentAgentId: parentId, importedAgentId: childId, position, ...opts });
const rows = () => db.agentImport.findMany({ where: { parentAgentId: parentId }, orderBy: { position: 'asc' } });

async function mutate(field: 'publishAgentImport' | 'publishAgentImportWithGrantReport', args: string) {
  const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
  const selection = field === 'publishAgentImport'
    ? '{ position required }'
    : '{ agentImport { position required } grantRequests { written { __typename } alreadyPending { __typename } skipped { __typename } } }';
  const res = await graphql.executeOperation(
    { query: `mutation { ${field}(parentAgentRef: "${parentId}", importedAgentRef: "${childId}", ${args}) ${selection} }` },
    { contextValue: { db, userId: admin, roles: ['READER'] } as Context },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult;
}

describe('#9156: the same import again', () => {
  it('answers the existing import unchanged (required left out means true)', async () => {
    const first = await publish(1, { actorId: admin });
    await expect(publish(1)).resolves.toEqual(first);
    await expect(publish(1, { required: true })).resolves.toEqual(first);
    expect(await rows()).toEqual([first]);
  });

  it('two identical calls at once both succeed and leave one row', async () => {
    const [a, b] = await Promise.all([publish(1), publish(1)]);
    expect(a).toEqual(b);
    expect(await rows()).toHaveLength(1);
  });

  it('reports no grant requests through publishAgentImportWithGrantReport', async () => {
    await publish(1);
    const res = await mutate('publishAgentImportWithGrantReport', 'position: 1');
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({
      publishAgentImportWithGrantReport: { agentImport: { position: 1, required: true }, grantRequests: { written: [], alreadyPending: [], skipped: [] } },
    });
  });

  it('is still refused as MissingGrantError after the licence lapsed', async () => {
    await publish(1);
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId: org.id, agentId: childId } }, data: { revokedAt: new Date() } });
    await expect(publish(1)).rejects.toBeInstanceOf(MissingGrantError);
    await expect(publish(2)).rejects.toBeInstanceOf(MissingGrantError);
  });
});

describe('#9156: a different call for an import that exists', () => {
  const refusal = { name: 'AGENT_IMPORT_ALREADY_EXISTS' };

  it('another position is refused, naming the current one, and nothing is written', async () => {
    const first = await publish(1);
    await expect(publish(2)).rejects.toMatchObject({ ...refusal, message: expect.stringContaining('position 1, required true') });
    expect(await rows()).toEqual([first]);
  });

  it('another required is refused, `required` left out included', async () => {
    const first = await publish(1, { required: false });
    await expect(publish(1)).rejects.toMatchObject({ ...refusal, message: expect.stringContaining('position 1, required false') });
    expect(await rows()).toEqual([first]);
  });

  it('both differences with the asked position held by another import is this refusal, not PositionConflictError', async () => {
    await publish(1);
    await publish(2, { importedAgentId: siblingId });
    const before = await rows();
    await expect(publish(2, { required: false })).rejects.toMatchObject(refusal);
    expect(await rows()).toEqual(before);
  });

  it('a new import at a taken position stays PositionConflictError', async () => {
    await publish(1);
    await expect(publish(1, { importedAgentId: siblingId })).rejects.toBeInstanceOf(PositionConflictError);
  });

  it('carries its code over GraphQL', async () => {
    await publish(1);
    const res = await mutate('publishAgentImport', 'position: 2');
    expect(res.errors?.[0]?.extensions?.code).toBe('AGENT_IMPORT_ALREADY_EXISTS');
  });
});
