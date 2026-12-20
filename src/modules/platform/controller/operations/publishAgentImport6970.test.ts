/**
 * #6970: publishing an import provisions the organization's own-org grant
 * (hrn:node:hadronmemory.com:specs:cor:dmo:050:07 applied to one more act; the spec record of this case is Proposed).
 *
 * Red on main: `publishAgentImport` looked the grant up and refused when there was none, so an organization could not
 * import its own never-licensed Agent, and every refusal said "Subscribe to it first", even where subscribing is
 * refused (an own Agent, an inactive grant, a non-PUBLIC foreign Agent).
 *
 * The gate's four acceptance pins, plus the wording of each refusal and a pin on the re-judgement after the write:
 *   1. a never-licensed own-org Agent: the publish succeeds; the import and an ACTIVE own-org grant exist;
 *   2. an inactive own-org grant (revoked, expired, never activated): refused, the grant unchanged, no import;
 *   3. another organization's Agent with no subscription: refused, no grant row; "Subscribe to it first" only for a
 *      PUBLIC one with no grant row (SUBSCRIBABLE);
 *   4. a position conflict on a never-licensed own-org Agent: refused, no import and no grant row;
 *   5. the grant the publish writes is judged again: when the written row is not active, the publish refuses and the
 *      row rolls back with it.
 * The refusal code stays `MissingGrantError` throughout (the portal shows the server's text for that code only).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { MissingGrantError, PositionConflictError, publishAgentImport } from './publishAgentImport.js';

const SUBSCRIBE = /Subscribe to it first/;

let org: { id: string; urn: string };
let other: { id: string; urn: string };
let parentId: string;
let ownId: string;
let siblingId: string;
let admin: string;

async function agent(o: { id: string; urn: string }, slug: string, visibility: 'ORGANIZATION' | 'PUBLIC' = 'ORGANIZATION') {
  return (await db.agent.create({ data: { id: generateId(), organizationId: o.id, urn: `${o.urn}:${slug}`, name: slug, visibility } })).id;
}

async function grantOf(orgId: string, agentId: string) {
  return db.agentOrgGrant.findUnique({ where: { orgId_agentId: { orgId, agentId } } });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'own', urn: `pai6970-${n}.example` }, select: { id: true, urn: true } });
  other = await db.organization.create({ data: { name: 'other', urn: `pai6970-o-${n}.example` }, select: { id: true, urn: true } });
  parentId = await agent(org, 'parent');
  ownId = await agent(org, 'child');
  siblingId = await agent(org, 'sibling');
  admin = (await db.user.create({ data: { id: generateId(), name: 'admin', handle: `admin-6970-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
});

describe('#6970 1: a never-licensed own-org Agent', () => {
  it('publishes, and the import and an active own-org grant exist', async () => {
    expect(await grantOf(org.id, ownId)).toBeNull();
    const created = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: ownId, position: 1, actorId: admin });
    expect(created).toMatchObject({ parentAgentId: parentId, importedAgentId: ownId, agentOrgGrantOrgId: org.id });
    const grant = await grantOf(org.id, ownId);
    expect(grant).toMatchObject({ revokedAt: null, expiresAt: null, createdBy: admin });
    expect(grant?.activatedAt).toBeInstanceOf(Date);
    expect(await db.agentImport.count({ where: { parentAgentId: parentId, importedAgentId: ownId } })).toBe(1);
  });

  it('publishes through the GraphQL mutation the CLI calls, for the org admin', async () => {
    const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    const res = await graphql.executeOperation(
      {
        query: 'mutation($p: ID!, $r: ID!) { publishAgentImport(parentAgentRef: $p, importedAgentRef: $r, position: 1) { parentAgentId importedAgentId } }',
        variables: { p: `hrn:agent:${org.urn}:parent`, r: `hrn:agent:${org.urn}:child` },
      },
      { contextValue: { db, userId: admin, roles: ['READER'] } as Context },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(res.body.singleResult.errors).toBeUndefined();
    expect(res.body.singleResult.data).toEqual({ publishAgentImport: { parentAgentId: parentId, importedAgentId: ownId } });
    expect(await grantOf(org.id, ownId)).toMatchObject({ revokedAt: null });
  });

  it('an already active own-org grant is used as it is (no second row, not rewritten)', async () => {
    const before = await createDbAgentOrgGrant(db, org.id, ownId);
    await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: ownId, position: 1, actorId: admin });
    expect(await grantOf(org.id, ownId)).toEqual(before);
  });
});

describe('#6970 2: an inactive own-org grant refuses and is never reactivated', () => {
  const past = () => new Date(Date.now() - 60_000);
  for (const [label, state] of [
    ['revoked', () => ({ revokedAt: past() })],
    ['expired', () => ({ expiresAt: past() })],
    ['never activated', () => ({ activatedAt: null })],
  ] as const) {
    it(`${label}: MissingGrantError without subscribe advice, the grant unchanged, no import`, async () => {
      const before = await createDbAgentOrgGrant(db, org.id, ownId, state());
      const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: ownId, position: 1, actorId: admin }).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(MissingGrantError);
      expect((refusal as Error).message).not.toMatch(SUBSCRIBE);
      expect((refusal as Error).message).toMatch(/inactive/);
      expect(await grantOf(org.id, ownId)).toEqual(before);
      expect(await db.agentImport.count()).toBe(0);
    });
  }
});

describe('#6970 3: another organization\'s Agent with no subscription', () => {
  it('a PUBLIC one with no grant row (SUBSCRIBABLE): refused with the subscribe advice, no grant row', async () => {
    const foreign = await agent(other, 'market', 'PUBLIC');
    const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: foreign, position: 1, actorId: admin }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MissingGrantError);
    expect((refusal as Error).message).toMatch(SUBSCRIBE);
    expect(await grantOf(org.id, foreign)).toBeNull();
    expect(await db.agentImport.count()).toBe(0);
  });

  it('a non-PUBLIC one: refused without the subscribe advice (subscribing to it is refused), no grant row', async () => {
    const foreign = await agent(other, 'private');
    const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: foreign, position: 1, actorId: admin }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MissingGrantError);
    expect((refusal as Error).message).not.toMatch(SUBSCRIBE);
    expect(await grantOf(org.id, foreign)).toBeNull();
    expect(await db.agentImport.count()).toBe(0);
  });

  it('a PUBLIC one whose grant is inactive: refused without the subscribe advice, the grant unchanged', async () => {
    const foreign = await agent(other, 'lapsed', 'PUBLIC');
    const before = await createDbAgentOrgGrant(db, org.id, foreign, { revokedAt: new Date(Date.now() - 60_000) });
    const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: foreign, position: 1, actorId: admin }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MissingGrantError);
    expect((refusal as Error).message).not.toMatch(SUBSCRIBE);
    expect(await grantOf(org.id, foreign)).toEqual(before);
    expect(await db.agentImport.count()).toBe(0);
  });

  it('a PUBLIC one with an active subscription still publishes (unchanged)', async () => {
    const foreign = await agent(other, 'subscribed', 'PUBLIC');
    await createDbAgentOrgGrant(db, org.id, foreign);
    await expect(publishAgentImport(db, { parentAgentId: parentId, importedAgentId: foreign, position: 1, actorId: admin })).resolves.toMatchObject({ importedAgentId: foreign });
  });
});

describe('#6970 4: a refused publish leaves no grant row', () => {
  it('a position conflict on a never-licensed own-org Agent: PositionConflictError, no import and no grant row', async () => {
    await createDbAgentOrgGrant(db, org.id, siblingId);
    await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: siblingId, position: 1, actorId: admin });
    const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: ownId, position: 1, actorId: admin }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(PositionConflictError);
    expect(await grantOf(org.id, ownId)).toBeNull();
    expect(await db.agentImport.count({ where: { importedAgentId: ownId } })).toBe(0);
  });
});

describe('#6970 5: the provisioned grant is judged again after the write', () => {
  // Stands in for a row that is not active once written (a concurrent writer's inactive row the insert left in place,
  // or a revoke landing between the two judgements): every grant inserted while it exists is stored revoked.
  const FN = 'test_grant_revoked_on_insert_6970';
  const TRIGGER = 'test_grant_revoked_on_insert_6970';
  afterEach(async () => {
    // Drop the function too, not only the trigger: a function left in public fails guardSearchPath5096 later on this
    // worker's database (train 156, chat #192927).
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${TRIGGER} ON agent_org_grants`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FN}()`);
  });

  it('a written grant that is not active refuses the publish, and the row rolls back with it', async () => {
    await db.$executeRawUnsafe(
      `CREATE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$ BEGIN NEW.revoked_at := now(); RETURN NEW; END $$`,
    );
    await db.$executeRawUnsafe(`CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON agent_org_grants FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
    const refusal = await publishAgentImport(db, { parentAgentId: parentId, importedAgentId: ownId, position: 1, actorId: admin }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MissingGrantError);
    expect(await grantOf(org.id, ownId)).toBeNull();
    expect(await db.agentImport.count()).toBe(0);
  });
});
