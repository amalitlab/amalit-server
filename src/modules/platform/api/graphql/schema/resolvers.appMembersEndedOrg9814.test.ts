/**
 * amalit-server#9814 (a diagnosis; pins today's behaviour, changes none): an organization-owned App, two App members, one organization
 * membership ended by `removeOrgMember`. What `App.members` returns, whether the `AppMember` row stays, and what the two decider doors say
 * about the person (`setAppQuestionDeciders`, `createQuestionLog`). The written answer is on the issue; the remedies are not chosen here.
 *
 * What the rows show (each is a test below):
 * 1. `App.members` reads the App's OWN `AppMember` rows (`appMember.findMany({ where: { appId } })`); it never reads `OrgMember`.
 * 2. A soft-deleted organization membership ends the person's `owner`-role `AppMember` rows only (#6516, cor:dmo:050:04: "other roles
 *    stay"); a `member`-role row stays, so `App.members` still lists the person.
 * 3. The person still reads and writes the App's memories: App participation (the `AppMember` row) is the arm that admits them.
 * 4. So `setAppQuestionDeciders` (a live user) and `createQuestionLog` (a live user who can write the memory) both accept them: the picker's
 *    list and the eligibility rule agree for that person. Whether they SHOULD is the rule question for Victor, not this test's.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { canReadMemory, canWriteToMemory } from '../../../../core/mcp/access-control.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

type Fields = Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const M = resolvers.Mutation as unknown as Fields;
const AppFields = (resolvers as unknown as { App: Fields }).App;
const as = (userId: string): Context => ({ db, userId, roles: [], workerCredential: null }) as Context;
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};

let orgId: string;
let appId: string;
let memoryId: string;
let owner: { id: string };
let alice: { id: string };
let bob: { id: string };
let carol: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Ended Org', urn: 'ended9814.example' } })).id;
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 981400 + n, githubUsername: `e-${name}`, handle: `e-${name}`, roles: [] } });
  owner = await mk(1, 'owner'); alice = await mk(2, 'alice'); bob = await mk(3, 'bob'); carol = await mk(4, 'carol');
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: owner.id, role: 'OWNER' },
    { organizationId: orgId, userId: alice.id, role: 'CONTRIBUTOR' },
    { organizationId: orgId, userId: bob.id, role: 'CONTRIBUTOR' },
    { organizationId: orgId, userId: carol.id, role: 'CONTRIBUTOR' },
  ] });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Team', urn: 'ended9814.example:team', questionDefaultDeciders: [bob.id] } })).id;
  const memory = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'team-shared' }, as(owner.id));
  memoryId = memory.id;
  await db.memory.update({ where: { id: memoryId }, data: { appId, class: 'app', visibility: null } });
  // Two App members of the role `member` (alice, bob) and one `owner` (carol).
  await db.appMember.createMany({ data: [
    { appId, userId: alice.id, role: 'member' },
    { appId, userId: bob.id, role: 'member' },
    { appId, userId: carol.id, role: 'owner' },
  ] });
});

const listed = async () => ((await AppFields.members!({ id: appId }, {}, as(owner.id))) as Array<{ userId: string }>).map((m) => m.userId).sort();
const endMembership = (userId: string) => M.removeOrgMember!(null, { orgRef: orgId, userRef: userId }, as(owner.id));
const orgRowEnded = async (userId: string) => !!(await db.orgMember.findFirst({ where: { organizationId: orgId, userId } }))?.deletedAt;

describe('#9814 App.members and an ended organization membership (current behaviour)', () => {
  it('members comes from the App\'s own AppMember rows: a person with no AppMember row is not listed, whatever their organization role', async () => {
    expect(await listed()).toEqual([alice.id, bob.id, carol.id].sort());
    expect(await listed()).not.toContain(owner.id); // an organization OWNER, in no AppMember row
  });

  it('removeOrgMember soft-deletes the organization row and leaves the person\'s member-role AppMember row', async () => {
    await endMembership(alice.id);
    expect(await orgRowEnded(alice.id)).toBe(true);
    expect(await db.appMember.count({ where: { appId, userId: alice.id } })).toBe(1);
  });

  it('App.members still lists the person whose organization membership ended (and the one who stayed)', async () => {
    await endMembership(alice.id);
    expect(await listed()).toEqual([alice.id, bob.id, carol.id].sort());
  });

  it('what does end is the owner-role AppMember row (#6516: other roles stay), so that person leaves the list', async () => {
    await endMembership(carol.id);
    expect(await orgRowEnded(carol.id)).toBe(true);
    expect(await db.appMember.count({ where: { appId, userId: carol.id } })).toBe(0);
    expect(await listed()).toEqual([alice.id, bob.id].sort());
  });
});

describe('#9814 the person with an ended organization membership at the two decider doors (current behaviour)', () => {
  it('the person still reads and writes the App\'s memory: the AppMember row is the arm that admits them', async () => {
    await endMembership(alice.id);
    const caller = { workerCredential: null, userId: alice.id, roles: [] } as never;
    expect(await canReadMemory(db, caller, memoryId)).toBe(true);
    expect(await canWriteToMemory(db, caller, memoryId)).toBe(true);
  });

  it('setAppQuestionDeciders judges only that the user is live: it accepts the person and stores them', async () => {
    await endMembership(alice.id);
    expect(await codeOf(M.setAppQuestionDeciders!(null, { appRef: appId, deciders: [alice.id], reason: 'ended membership' }, as(owner.id)))).toBe('NO_ERROR');
    expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).questionDefaultDeciders).toEqual([alice.id]);
  });

  it('createQuestionLog (live user who can write the memory) accepts them too: the list and the eligibility rule agree for this person', async () => {
    await endMembership(alice.id);
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [alice.id] } }); // a log's deciders are the App's one list
    expect(await codeOf(M.createQuestionLog!(null, { memoryRef: memoryId, loc: 'questions', name: 'Questions', defaultDeciders: [alice.id] }, as(owner.id)))).toBe('NO_ERROR');
  });

  it('a person who is not a live user is refused by both doors (QUESTION_DECIDER_NOT_ELIGIBLE), so the live-user test is the one both share', async () => {
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [alice.id] } });
    await db.user.update({ where: { id: alice.id }, data: { deletedAt: new Date() } });
    expect(await codeOf(M.setAppQuestionDeciders!(null, { appRef: appId, deciders: [alice.id], reason: 'gone' }, as(owner.id)))).toBe('QUESTION_DECIDER_NOT_ELIGIBLE');
    expect(await codeOf(M.createQuestionLog!(null, { memoryRef: memoryId, loc: 'questions', name: 'Questions', defaultDeciders: [alice.id] }, as(owner.id)))).toBe('QUESTION_DECIDER_NOT_ELIGIBLE');
  });
});
