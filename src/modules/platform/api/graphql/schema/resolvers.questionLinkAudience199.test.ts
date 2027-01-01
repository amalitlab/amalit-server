/**
 * hadron-internal#199: `identityMerges` on a question and on a question log states a link only to a caller who
 * may see the personal fields of BOTH ends (`canSeeUserPersonalFieldsMany`); for anyone else the list is empty.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { approvedMergeProof } from '../../../../auth/test/mergeConsent.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

type Fn = (p: unknown, a: unknown, c: Context) => Promise<any>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;
const Q = resolvers.Query as unknown as Record<string, Fn>;
const D = (resolvers as unknown as { Question: Record<string, (v: any, a: unknown, ctx: Context) => any> }).Question;
const L = (resolvers as unknown as { QuestionLog: Record<string, (v: any, a: unknown, ctx: Context) => any> }).QuestionLog;

let admin: { id: string }, writer: { id: string }, source: { id: string }, target: { id: string };
let otherOrgUser: { id: string }, platformAdmin: { id: string };
let orgId: string, memoryId: string, logId: string, questionId: string;

const as = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra }) as Context;
const user = (n: number, extra: Record<string, unknown> = {}) =>
  db.user.create({ data: { githubId: 199000 + n, githubUsername: `link-aud-${n}`, roles: [], ...extra } });

/** Both producers' links, as the caller sees them. */
async function linksFor(ctx: Context) {
  const q = await Q.question(null, { ref: questionId }, ctx);
  const l = await Q.questionLog(null, { ref: logId }, ctx);
  return { question: await D.identityMerges(q, {}, ctx), log: await L.identityMerges(l, {}, ctx), q, l };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Link Org', urn: 'link.example' } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other.example' } });
  orgId = org.id;
  admin = await user(1);
  writer = await user(2);
  source = await user(3);
  target = await user(4);
  otherOrgUser = await user(6);
  platformAdmin = await user(7, { roles: ['ADMIN'] });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: source.id, role: 'CONTRIBUTOR' },
    { organizationId: other.id, userId: otherOrgUser.id, role: 'ADMIN' },
  ] });
  const memory = await M.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(admin.id));
  memoryId = memory.id;
  const log = await M.createQuestionLog(null, { memoryRef: memoryId, loc: 'questions', defaultDeciders: [source.id] }, as(admin.id));
  logId = log.row.id;
  const q = await M.askQuestion(null, { logRef: logId, input: { title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } }, as(writer.id));
  questionId = q.row.id;
  await M.mergeUsers(null, { input: { source: source.id, target: target.id,
    consentProof: await approvedMergeProof(db, source.id, target.id, platformAdmin.id) } }, as(platformAdmin.id, { roles: ['ADMIN'] }));
});

const expectLink = (links: any[]) => expect(links).toEqual([expect.objectContaining({ fromUserId: source.id, toUserId: target.id })]);

describe('who is told that one account became another', () => {
  it('a platform admin sees the link on both producers', async () => {
    const r = await linksFor(as(platformAdmin.id, { roles: ['ADMIN'] }));
    expectLink(r.question); expectLink(r.log);
  });

  it('a caller who may see neither end gets an empty list on both producers, while the parent still reads', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { visibility: 'PUBLIC' } });
    for (const ctx of [as(otherOrgUser.id), as(undefined)]) {
      const r = await linksFor(ctx);
      expect(r.q).not.toBeNull(); expect(r.l).not.toBeNull(); // harness control: the parent read is admitted
      expect(r.question).toEqual([]); expect(r.log).toEqual([]);
    }
  });

  it('an App key on a PUBLIC log memory gets an empty list', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { visibility: 'PUBLIC' } });
    const r = await linksFor(as(undefined, { appKeyId: generateId(), appId: generateId() } as Partial<Context>));
    expect(r.q).not.toBeNull();
    expect(r.question).toEqual([]); expect(r.log).toEqual([]);
  });

  it.each(['target', 'source'] as const)('a reader of only the %s end gets an empty list (checking one end is not enough)', async end => {
    const solo = await db.organization.create({ data: { id: generateId(), name: 'Solo Org', urn: `solo-${end}.example` } });
    const reader = await user(end === 'target' ? 8 : 10);
    await db.orgMember.createMany({ data: [
      { organizationId: solo.id, userId: reader.id, role: 'ADMIN' },
      { organizationId: solo.id, userId: (end === 'target' ? target : source).id, role: 'CONTRIBUTOR' },
    ] });
    await db.memory.update({ where: { id: memoryId }, data: { visibility: 'PUBLIC' } });
    const r = await linksFor(as(reader.id));
    expect(r.q).not.toBeNull();
    expect(r.question).toEqual([]); expect(r.log).toEqual([]);
  });

  it('a caller who shares an organization with both ends sees the link on both producers', async () => {
    const shared = await db.organization.create({ data: { id: generateId(), name: 'Shared Org', urn: 'shared.example' } });
    const viewer = await user(9);
    await db.orgMember.createMany({ data: [
      { organizationId: shared.id, userId: viewer.id, role: 'READER' },
      { organizationId: shared.id, userId: target.id, role: 'CONTRIBUTOR' },
      { organizationId: shared.id, userId: source.id, role: 'CONTRIBUTOR' },
    ] });
    await db.memory.update({ where: { id: memoryId }, data: { visibility: 'PUBLIC' } });
    const r = await linksFor(as(viewer.id));
    expectLink(r.question); expectLink(r.log);
  });

  it('the surviving account sees no link on its own, because the rule asks for both ends and the retired account is not visible to it', async () => {
    const r = await linksFor(as(target.id));
    expect(r.q).not.toBeNull();
    expect(r.question).toEqual([]); expect(r.log).toEqual([]);
  });

  describe('the effective assignee states the same fact, to the same audience', () => {
    beforeEach(async () => {
      await db.memory.update({ where: { id: memoryId }, data: { visibility: 'PUBLIC' } });
    });
    // The ask comes first, then the merge: a question that names a merged-away account at ask time already stores the survivor.
    const assigned = async () => {
      const [from, to] = [await user(20), await user(21)];
      await db.orgMember.create({ data: { organizationId: orgId, userId: from.id, role: 'CONTRIBUTOR' } });
      const log = await M.createQuestionLog(null, { memoryRef: memoryId, loc: `assigned-${from.id}`, defaultDeciders: [from.id] }, as(admin.id));
      const q = await M.askQuestion(null, { logRef: log.row.id, input: { title: 'Who?', yesno: true, recommendation: { key: 'yes', reason: 'r' }, assignee: from.id } }, as(writer.id));
      await M.mergeUsers(null, { input: { source: from.id, target: to.id,
        consentProof: await approvedMergeProof(db, from.id, to.id, platformAdmin.id) } }, as(platformAdmin.id, { roles: ['ADMIN'] }));
      return { id: q.row.id as string, from, to, logRef: log.row.id as string };
    };
    const effectiveFor = async (id: string, ctx: Context) => {
      const q = await Q.question(null, { ref: id }, ctx);
      return { id: await D.effectiveAssigneeId(q, {}, ctx), actor: await D.effectiveAssignee(q, {}, ctx), stored: D.assigneeId(q, {}, ctx) };
    };
    it('a caller who may see both ends is told the survivor', async () => {
      const { id, from, to } = await assigned();
      const seen = await effectiveFor(id, as(platformAdmin.id, { roles: ['ADMIN'] }));
      expect(seen.stored).toBe(from.id);
      expect(seen.id).toBe(to.id);
      expect(seen.actor).toMatchObject({ id: to.id });
    });
    it.each(['an other-org', 'an anonymous'] as const)('%s reader is shown the stored routing, not the survivor', async who => {
      const { id, from } = await assigned();
      const seen = await effectiveFor(id, who === 'an anonymous' ? as(undefined) : as(otherOrgUser.id));
      expect(seen.id).toBe(from.id);
      // An anonymous caller is named no user at all (the actor gate); a signed-in reader gets the stored account.
      if (who === 'an anonymous') expect(seen.actor).toBeNull();
      else expect(seen.actor).toMatchObject({ id: from.id });
    });

    it.each(['retired', 'surviving'] as const)('a reader of only the %s account is shown the stored routing, on the fields and in the list filter', async end => {
      const { id, from, to, logRef } = await assigned();
      const solo = await db.organization.create({ data: { id: generateId(), name: 'Solo Org', urn: `solo-eff-${end}.example` } });
      const reader = await user(end === 'retired' ? 30 : 31);
      await db.orgMember.createMany({ data: [
        { organizationId: solo.id, userId: reader.id, role: 'ADMIN' },
        { organizationId: solo.id, userId: (end === 'retired' ? from : to).id, role: 'CONTRIBUTOR' },
      ] });
      const ctx = as(reader.id);
      expect((await effectiveFor(id, ctx)).id).toBe(from.id);
      const listed = async (assigneeRef: string) => ((await Q.questions(null, { logRef, assigneeRef }, ctx)).items as { row: { id: string } }[]).map((v) => v.row.id);
      expect(await listed(to.id)).toEqual([]);
      expect(await listed(from.id)).toEqual([id]);
    });
    it('the assignee list filter matches on what the caller is shown', async () => {
      const { id, from, to, logRef } = await assigned();
      const found = async (ctx: Context, assigneeRef: string) =>
        ((await Q.questions(null, { logRef, assigneeRef }, ctx)).items as { row: { id: string } }[]).map((v) => v.row.id);
      const admin = as(platformAdmin.id, { roles: ['ADMIN'] });
      expect(await found(admin, to.id)).toEqual([id]);
      for (const ctx of [as(otherOrgUser.id), as(undefined)]) {
        expect(await found(ctx, to.id)).toEqual([]);
        expect(await found(ctx, from.id)).toEqual([id]);
      }
    });
  });
});
