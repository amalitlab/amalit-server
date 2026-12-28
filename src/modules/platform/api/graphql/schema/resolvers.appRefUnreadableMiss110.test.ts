/**
 * hadron-internal#110 (cor:api:120:01, Holger on QCW, 2026-12-08): `app(ref:)` answers an App the caller may not read
 * exactly as it answers an App that does not exist: `null`, by id and by address alike, with no error. A readable App is
 * unchanged, and a database fault is still an error.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const as = (userId: string | undefined, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;
const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
async function read(ref: string, ctx: Context) {
  const res = await apollo.executeOperation({ query: 'query($r: ID!) { app(ref: $r) { id name } }', variables: { r: ref } }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult;
}

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });
let member: { id: string }, stranger: { id: string }, soloOwner: { id: string };
let orgApp: { id: string; urn: string };
let soloApp: { id: string; urn: string };
const MISSING_ID = 'c0000000000000000000miss1';
const MISSING_URN = 'nonesuch-110.test:gone';

beforeEach(async () => {
  await cleanDb(db);
  [member, stranger, soloOwner] = await Promise.all(['m110member', 'm110stranger', 'm110solo'].map(user));
  const org = await db.organization.create({ data: { id: generateId(), name: 'Org110', urn: `org110-${generateId().slice(-6)}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'READER' } as never });
  orgApp = await db.app.create({ data: { id: generateId(), name: 'orgapp110', urn: `${org.urn}:orgapp`, organizationId: org.id } });
  soloApp = await db.app.create({ data: { id: generateId(), name: 'soloapp110', urn: `solo110-${generateId().slice(-6)}:app`, ownerUserId: soloOwner.id } });
});

const refsOf = (a: { id: string; urn: string }) => [['id', a.id], ['bare URN', a.urn], ['prefixed URN', `hrn:app:${a.urn}`]] as const;

describe('hadron-internal#110: an App the caller may not read answers as missing', () => {
  for (const [kind, app] of [['an organization\'s App', () => orgApp], ['a user-owned App', () => soloApp]] as const) {
    for (const [how, pick] of [['id', 0], ['bare URN', 1], ['prefixed URN', 2]] as const) {
      it(`${kind}, by ${how}: null for a stranger, the same answer as a missing App`, async () => {
        const ref = refsOf(app())[pick][1];
        expect(await Q.app({}, { ref }, as(stranger.id))).toBeNull();
        const missing = how === 'id' ? MISSING_ID : how === 'bare URN' ? MISSING_URN : `hrn:app:${MISSING_URN}`;
        const unreadable = await read(ref, as(stranger.id));
        const gone = await read(missing, as(stranger.id));
        expect(unreadable.errors).toBeUndefined();
        expect(unreadable).toEqual(gone);
        expect(unreadable.data).toEqual({ app: null });
      });
    }
  }

  it('a caller with no user answers null too, as a missing App does', async () => {
    expect(await Q.app({}, { ref: orgApp.id }, as(undefined))).toBeNull();
    expect(await Q.app({}, { ref: MISSING_ID }, as(undefined))).toBeNull();
  });

  it('a deleted App stays missing (null)', async () => {
    await db.app.update({ where: { id: orgApp.id }, data: { deletedAt: new Date() } });
    expect(await Q.app({}, { ref: orgApp.id }, as(member.id))).toBeNull();
  });
});

describe('hadron-internal#110: a readable App is unchanged', () => {
  it('an organization member reads the organization\'s App by id and by URN', async () => {
    for (const [, ref] of refsOf(orgApp)) expect((await Q.app({}, { ref }, as(member.id)))?.id).toBe(orgApp.id);
    const r = await read(orgApp.id, as(member.id));
    expect(r.errors).toBeUndefined();
    expect(r.data).toEqual({ app: { id: orgApp.id, name: 'orgapp110' } });
  });
  it('the owner reads a user-owned App by id and by URN', async () => {
    for (const [, ref] of refsOf(soloApp)) expect((await Q.app({}, { ref }, as(soloOwner.id)))?.id).toBe(soloApp.id);
  });
});

describe('hadron-internal#110: only a denial is the miss', () => {
  // A db whose named models fault on every call; everything else is the real client.
  const faultOn = (...models: string[]) => new Proxy(db, {
    get: (t, p, r) => (typeof p === 'string' && models.includes(p) ? new Proxy({}, { get: () => async () => { throw new Error('connection terminated'); } }) : Reflect.get(t, p, r)),
  });
  it('a database fault while the read gate runs is still an error', async () => {
    await expect(Q.app({}, { ref: orgApp.id }, { ...as(stranger.id), db: faultOn('orgMember', 'appMember') } as Context)).rejects.toThrow('connection terminated');
  });
  // A stranger's read of a user-owned App runs ONE gate query, the App-member point read (`isUserOwnedAppMember`,
  // appMember.findFirst); it never reads orgMember. Fault exactly that one, by id and by address: the fault propagates.
  for (const [how, pick] of [['id', 0], ['bare URN', 1], ['prefixed URN', 2]] as const) {
    it(`a database fault on a user-owned App's member read is still an error, by ${how}`, async () => {
      await expect(Q.app({}, { ref: refsOf(soloApp)[pick][1] }, { ...as(stranger.id), db: faultOn('appMember') } as Context)).rejects.toThrow('connection terminated');
    });
  }
  it('the same stranger with a healthy database still gets null on the user-owned App (the fault pin above is the only difference)', async () => {
    expect(await Q.app({}, { ref: soloApp.id }, as(stranger.id))).toBeNull();
  });
});
