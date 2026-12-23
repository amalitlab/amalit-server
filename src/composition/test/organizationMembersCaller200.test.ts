/**
 * hadron-internal#200 (QXL B, cor:api:120:03, cor:dmo:040:03): `Organization.members` answers for the callers the organization's
 * own read admits as people. An App key reads its own App's organization row (the `organizations` list scopes it to that
 * organization) and `members` answers an empty list, as the organization's other lists do for a key. A person who is a
 * member, and a platform admin, read the roster.
 *
 * Every row also asserts that the organization is in the list, so an empty `members` cannot come from a missing parent.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

let orgO: { id: string }, orgP: { id: string };
let appX: { id: string }, appY: { id: string };
let alice: { id: string }, bob: { id: string }, carol: { id: string }, pat: { id: string };
const user = (handle: string) => db.user.create({ data: { handle: `${handle}-${generateId().slice(-6).toLowerCase()}`, githubUsername: `gh-${generateId()}` } });
const ctx = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });

const LIST = '{ organizations(limit: 50) { items { id members { id role createdAt user { id handle githubUsername } } } } }';
async function listed(c: Context): Promise<Map<string, any[]>> {
  const result = await server.executeOperation({ query: LIST }, { contextValue: c });
  if (result.body.kind !== 'single') throw Error('Expected single response');
  expect(result.body.singleResult.errors).toBeUndefined();
  return new Map((result.body.singleResult.data as any).organizations.items.map((o: any) => [o.id, o.members]));
}

beforeEach(async () => {
  await cleanDb(db);
  [alice, bob, carol, pat] = await Promise.all([user('alice'), user('bob'), user('carol'), user('pat')]);
  [orgO, orgP] = await Promise.all([
    db.organization.create({ data: { name: 'Org O', urn: `org-o-${generateId().toLowerCase()}.example` } }),
    db.organization.create({ data: { name: 'Org P', urn: `org-p-${generateId().toLowerCase()}.example` } }),
  ]);
  await db.orgMember.create({ data: { organizationId: orgO.id, userId: alice.id, role: 'OWNER', createdAt: new Date('2026-01-01T00:00:00Z') } });
  await db.orgMember.create({ data: { organizationId: orgO.id, userId: bob.id, role: 'READER', createdAt: new Date('2026-01-02T00:00:00Z') } });
  await db.orgMember.create({ data: { organizationId: orgP.id, userId: carol.id, role: 'OWNER' } });
  appX = await db.app.create({ data: { organizationId: orgO.id, name: 'X', urn: `${orgO.id.toLowerCase()}:x` } });
  appY = await db.app.create({ data: { organizationId: orgP.id, name: 'Y', urn: `${orgP.id.toLowerCase()}:y` } });
});

const rosterOfO = () => [alice.id, bob.id];
const ids = (members: any[]) => members.map((m) => m.user.id);

describe('hadron-internal#200: the roster of an organization, by caller', () => {
  it('a co-member reads the roster, with the organization in the list', async () => {
    const seen = await listed(ctx(bob.id));
    expect([...seen.keys()]).toEqual([orgO.id]);
    expect(ids(seen.get(orgO.id)!)).toEqual(rosterOfO());
  });

  it('a platform admin reads the roster of every organization', async () => {
    const seen = await listed(ctx(pat.id, { roles: ['ADMIN'] }));
    expect(ids(seen.get(orgO.id)!)).toEqual(rosterOfO());
    expect(ids(seen.get(orgP.id)!)).toEqual([carol.id]);
  });

  it('an App key of the organization reads the organization row and an empty roster', async () => {
    const seen = await listed(ctx(undefined, { appKeyId: generateId(), appId: appX.id }));
    expect([...seen.keys()]).toEqual([orgO.id]);
    expect(seen.get(orgO.id)).toEqual([]);
  });

  it('an App key of another organization reads that organization alone, with an empty roster', async () => {
    const seen = await listed(ctx(undefined, { appKeyId: generateId(), appId: appY.id }));
    expect([...seen.keys()]).toEqual([orgP.id]);
    expect(seen.get(orgP.id)).toEqual([]);
  });

  it('a run with no user reads the organization row and an empty roster', async () => {
    const seen = await listed(ctx(undefined, { clientId: 'run:synthetic', appId: appX.id }));
    expect([...seen.keys()]).toEqual([orgO.id]);
    expect(seen.get(orgO.id)).toEqual([]);
  });

  it('an App key that carries a person (a key bound to a user) reads an empty roster as well', async () => {
    const seen = await listed(ctx(bob.id, { appKeyId: generateId(), appId: appX.id }));
    expect([...seen.values()].every((m) => m.length === 0)).toBe(true);
    expect(seen.has(orgO.id)).toBe(true);
  });
});
