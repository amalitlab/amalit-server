/**
 * amalit-server#10020 item (1): `IdentitySuspension.state` is an enum, in capitals (QAUF A, Holger 2027-01-01T16:09Z,
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QAUF). The pins run through the executable schema, so they see what a client
 * sees on the wire, not only what the resolver returns.
 */
import { ApolloServer } from '@apollo/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../../../shared/lib/log/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { provisionEmailUser } from '../../../../auth/auth/userProvision.js';
import { joinFake, leaveFake, type JoinedFake } from '../../../test/registryFixture.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

let fake: JoinedFake;
let admin: string;
let person: string;
let identityId: string;
let lines: string[];
let restoreLog: () => void;

const ctxOf = (userId: string): Context =>
  ({ workerCredential: null, db, userId, roles: ['ADMIN'], portalHumanUserId: userId, login: { method: 'email', at: Date.now() } }) as unknown as Context;

async function run(field: 'suspendIdentity' | 'unsuspendIdentity', userRef = person) {
  const response = await server.executeOperation(
    { query: `mutation ($u: String!) { ${field}(userRef: $u) { userId state } }`, variables: { u: userRef } },
    { contextValue: ctxOf(admin) },
  );
  if (response.body.kind !== 'single') throw new Error('Expected a single GraphQL result');
  return response.body.singleResult;
}

beforeEach(async () => {
  fake = await joinFake(undefined, { canSuspend: true });
  admin = (await db.user.create({ data: { email: 'admin@example.test', handle: 'adm', roles: ['ADMIN'] } })).id;
  person = (await provisionEmailUser(db, 'person@example.test')).id;
  identityId = (await db.user.findUniqueOrThrow({ where: { id: person }, select: { identityId: true } })).identityId!;
  lines = [];
  restoreLog = redirectLogOutput((l) => lines.push(l), 'debug');
});
afterEach(() => { restoreLog(); leaveFake(); });

describe('#10020 (1) IdentitySuspension.state is an enum in capitals', () => {
  it('the schema types state as the enum IdentitySuspensionState, non-null, with exactly the registry\'s three identity states', async () => {
    const response = await server.executeOperation({
      query: `{ t: __type(name: "IdentitySuspension") { fields { name type { kind ofType { kind name } } } }
                e: __type(name: "IdentitySuspensionState") { kind enumValues { name } } }`,
    }, { contextValue: ctxOf('nobody') });
    if (response.body.kind !== 'single') throw new Error('Expected a single GraphQL result');
    const data = response.body.singleResult.data as { t: { fields: { name: string; type: unknown }[] }; e: { kind: string; enumValues: { name: string }[] } | null };
    expect(data.t.fields.find((f) => f.name === 'state')!.type).toEqual({ kind: 'NON_NULL', ofType: { kind: 'ENUM', name: 'IdentitySuspensionState' } });
    expect(data.e?.enumValues.map((v) => v.name).sort()).toEqual(['ACTIVE', 'DELETED', 'SUSPENDED']);
  });

  it('a suspend answers SUSPENDED and a lift answers ACTIVE', async () => {
    expect(await run('suspendIdentity')).toEqual({ data: { suspendIdentity: { userId: person, state: 'SUSPENDED' } } });
    expect(await run('unsuspendIdentity')).toEqual({ data: { unsuspendIdentity: { userId: person, state: 'ACTIVE' } } });
  });

  it('a lift answers SUSPENDED while the operator\'s suspension still stands', async () => {
    await run('suspendIdentity');
    fake.fake.blockIdentity(identityId, 'suspended');
    expect(await run('unsuspendIdentity')).toEqual({ data: { unsuspendIdentity: { userId: person, state: 'SUSPENDED' } } });
  });

  it('an identity the operator deleted answers DELETED (the registry\'s third state, cor:urn:010:06)', async () => {
    fake.fake.blockIdentity(identityId, 'deleted');
    expect(await run('suspendIdentity')).toEqual({ data: { suspendIdentity: { userId: person, state: 'DELETED' } } });
  });

  /** Runs `field` while the registry answers `word` as the state; restores fetch after. */
  async function runWithWord(field: 'suspendIdentity' | 'unsuspendIdentity', word: string) {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const real = await inner(input, init);
      if (!String(input instanceof Request ? input.url : input).match(/\/v1\/identities\/(un)?suspend$/)) return real;
      return new Response(JSON.stringify({ state: word }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try { return await run(field); } finally { globalThis.fetch = inner; }
  }

  it('a word the registry should not send is a loud error, logged as fed.suspend.state_unknown without the word, id or user', async () => {
    const result = await runWithWord('suspendIdentity', 'frozen');
    expect(result.data).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(JSON.stringify(result.errors)).not.toContain('frozen');
    // The registry applied the call: the record says so, with the answer unknown (Xan's ruling on #10020): not rolled back, not dropped.
    expect(await db.registryAdminAction.findMany({ select: { action: true, detail: true } })).toEqual([{ action: 'suspend', detail: { outcome: 'applied-unknown' } }]);
    // The identity is suspended at the registry all the same, and the pull still brought the flag here.
    expect((await db.user.findUniqueOrThrow({ where: { id: person } })).registrySuspendedAt).not.toBeNull();
    const line = lines.find((l) => l.includes('fed.suspend.state_unknown'));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ event: 'fed.suspend.state_unknown', action: 'suspend' });
    for (const secret of ['frozen', identityId, person]) expect(line).not.toContain(secret);
  });

  // amalit-server#10127 (BLIND F1, F4; what a caller gets through formatGraphQLError is pinned in src/composition/test/suspensionUnknownState10127.test.ts): both mutations, and the wrong-case word (the table is exact: `Suspended` is not `suspended`).
  describe.each(['suspendIdentity', 'unsuspendIdentity'] as const)('%s with a word outside the three', (field) => {
    it.each(['frozen', 'Suspended'])('the word %j is refused; the error says the registry applied the change and leaks neither word, id nor user', async (word) => {
      if (field === 'unsuspendIdentity') await run('suspendIdentity');
      await db.registryAdminAction.deleteMany({});
      const result = await runWithWord(field, word);
      expect(result.data).toBeNull();
      expect(result.errors).toHaveLength(1);
      const error = result.errors![0]!;
      expect(error.extensions?.code).toBe('REGISTRY_CHANGE_APPLIED_UNKNOWN_STATE');
      expect(error.message).toMatch(/registry applied the change/);
      for (const secret of [word, identityId, person, admin]) expect(JSON.stringify(result.errors)).not.toContain(secret);
      expect(await db.registryAdminAction.findMany({ select: { detail: true } })).toEqual([{ detail: { outcome: 'applied-unknown' } }]);
      expect(lines.filter((l) => l.includes('fed.suspend.state_unknown')).length).toBeGreaterThan(0);
    });

    // The registry client itself refuses an empty state before this code sees it: a different door, not the applied-unknown one.
    it('the empty word is refused by the registry client (REGISTRY_UNAVAILABLE), never recorded as applied', async () => {
      if (field === 'unsuspendIdentity') await run('suspendIdentity');
      await db.registryAdminAction.deleteMany({});
      const result = await runWithWord(field, '');
      expect(result.data).toBeNull();
      expect(result.errors![0]!.extensions?.code).toBe('REGISTRY_UNAVAILABLE');
      expect(JSON.stringify(await db.registryAdminAction.findMany({ select: { detail: true } }))).not.toContain('"applied');
    });
  });
});
