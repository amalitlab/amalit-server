/**
 * #6618: `App.teamDarkWindowSeconds` reads the stored per-App dark-team window back (cor:agt:050:34; the setter is
 * `updateApp`, #6569). It is a settings column with no resolver of its own, so it is withheld from a plain member through
 * MEMBER_WITHHELD_APP_COLUMNS (cor:dmo:050:02): value for a manager, an org member and the App's own key, null for a plain
 * member. It does not join the member projection without a ruling (a plain member reads TeamHealth.windowSeconds).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { MEMBER_WITHHELD_APP_COLUMNS } from '../../../../../composition/api/graphql/schema/resolvers.types.js';

const as = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const asKey = (appId: string): Context => ({ db, appId, roles: ['READER'] }) as unknown as Context;

const WINDOW = 5400;
let owner: { id: string }, boss: { id: string }, cook: { id: string }, orgReader: { id: string };
let userApp: { id: string }, orgApp: { id: string };

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });

beforeEach(async () => {
  await cleanDb(db);
  [owner, boss, cook, orgReader] = await Promise.all(['tdowner', 'tdboss', 'tdcook', 'tdorg'].map(user));
  userApp = await db.app.create({
    data: { id: generateId(), name: 'tdapp', urn: `tdapp-${generateId().slice(-6)}:papp`, ownerUserId: owner.id, teamDarkWindowSeconds: WINDOW },
  });
  await createDbAppMember(db, userApp.id, owner.id, 'owner');
  await createDbAppMember(db, userApp.id, boss.id, 'owner');
  await createDbAppMember(db, userApp.id, cook.id, 'cook');
  const org = await db.organization.create({ data: { id: generateId(), name: 'TdOrg', urn: `tdorg-${generateId().slice(-6)}` } });
  orgApp = await db.app.create({ data: { id: generateId(), name: 'tdorgapp', urn: `${org.urn}:orgapp`, organizationId: org.id, teamDarkWindowSeconds: WINDOW } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgReader.id, role: 'READER' } as never });
});

const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
async function read(ctx: Context, ref: string) {
  const res = await apollo.executeOperation({ query: `query($r: ID!) { app(ref: $r) { teamDarkWindowSeconds } }`, variables: { r: ref } }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult;
}

describe('#6618 App.teamDarkWindowSeconds', () => {
  it('the App owner and an owner-role member (managers) read the stored value', async () => {
    for (const who of [owner, boss]) {
      const r = await read(as(who.id), userApp.id);
      expect(r.errors?.map((e) => e.message), who.id).toBeUndefined();
      expect((r.data as any).app.teamDarkWindowSeconds, who.id).toBe(WINDOW);
    }
  });
  it('an organization member reads the stored value of the organization App', async () => {
    const r = await read(as(orgReader.id), orgApp.id);
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app.teamDarkWindowSeconds).toBe(WINDOW);
  });
  it('the App\'s own key reads the stored value (app(ref:) refuses a key, so through the column resolver every nested route uses)', async () => {
    const row = await db.app.findUniqueOrThrow({ where: { id: userApp.id } });
    expect(await (resolvers as any).App.teamDarkWindowSeconds(row, {}, asKey(userApp.id))).toBe(WINDOW);
  });
  it('the column default reads back as 1800 for an App nobody has set', async () => {
    const fresh = await db.app.create({ data: { id: generateId(), name: 'tdfresh', urn: `tdfresh-${generateId().slice(-6)}:papp`, ownerUserId: owner.id } });
    const r = await read(as(owner.id), fresh.id);
    expect((r.data as any).app.teamDarkWindowSeconds).toBe(1800);
  });
  it('a plain member reads null (withheld, not unset)', async () => {
    const r = await read(as(cook.id), userApp.id);
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app.teamDarkWindowSeconds).toBeNull();
  });
  it('is on the withheld-column list, and the App type serves that column guard', () => {
    expect(MEMBER_WITHHELD_APP_COLUMNS).toContain('teamDarkWindowSeconds');
    expect((resolvers as any).App.teamDarkWindowSeconds).toBeTypeOf('function');
  });

  // #7654: the field's description is the contract a client reads; it must say who gets null and where the rule lives,
  // and must not restate a bound or default that the setter owns (a copy drifts).
  it('its description names who reads null, says null is withheld, cites the rule, and states no bound or default (#7654)', async () => {
    const r = await apollo.executeOperation({ query: '{ __type(name: "App") { fields { name description } } }' }, { contextValue: as(owner.id) });
    const fields = ((r as any).body.singleResult.data.__type.fields as { name: string; description: string | null }[]);
    const d = fields.find((f) => f.name === 'teamDarkWindowSeconds')?.description ?? '';
    expect(d).toMatch(/plain member/);
    // One clause per reader that gets null (appViewIsMemberOnly): each is pinned, so deleting one fails here.
    expect(d).toMatch(/plain member of a user-owned App/);
    expect(d).toMatch(/organization's App/);
    expect(d).toMatch(/outside/i);
    expect(d).toMatch(/platform admin who manages a user-owned App/);
    expect(d).toMatch(/null/);
    expect(d).toMatch(/withheld/);
    expect(d).toContain('MEMBER_WITHHELD_APP_COLUMNS');
    expect(d).not.toMatch(/\b(600|1800|86400)\b/);
    expect(d).not.toMatch(/from \d+ to \d+/);
  });
});
