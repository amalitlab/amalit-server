/**
 * #8372 item 2: `effectiveAssigneeId` and `effectiveAssignee` on a list of merged questions read the visibility of the
 * routing's two ends once per view. They now share one `canSeeUserPersonalFieldsMany` read per request tick, and
 * every viewer must be told exactly what the one-view-at-a-time path told them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { canSeeUserPersonalFieldsMany } from '../../../../auth/lib/auth/userVisibility.js';
import { approvedMergeProof } from '../../../../auth/test/mergeConsent.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

type Fn = (p: unknown, a: unknown, c: Context) => Promise<any>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;
const Q = resolvers.Query as unknown as Record<string, Fn>;
const D = (resolvers as unknown as { Question: Record<string, (v: any, a: unknown, ctx: Context) => any> }).Question;

const PAIRS = 4;
let views: any[];
let from: { id: string }[], to: { id: string }[];
let viewers: Record<string, () => Context>;
// The names, known when the tests are collected (the viewers themselves need the database).
const viewerNames = Object.fromEntries([
  'a platform admin', 'a reader who shares an organization with every account', 'a reader of only the retired accounts',
  'a reader of only the surviving accounts', 'a reader of half of each pair', 'the surviving account of the first pair',
  'the retired account of the first pair', 'a signed-in reader of another organization', 'an anonymous caller', 'an App key',
].map((n) => [n, 0]));

const as = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra }) as Context;
const user = (n: number, extra: Record<string, unknown> = {}) =>
  db.user.create({ data: { githubId: 8372000 + n, githubUsername: `assignee-batch-${n}`, roles: [], ...extra } });

/** A context whose database counts the membership reads that name the routing's accounts. */
function counting(userId: string | undefined, reads: unknown[][]): Context {
  const orgMember = new Proxy(db.orgMember, {
    get(target, prop, receiver) {
      if (prop !== 'findMany') return Reflect.get(target, prop, receiver);
      return (args: any) => {
        if (Array.isArray(args?.where?.userId?.in)) reads.push(args.where.userId.in);
        return target.findMany(args);
      };
    },
  });
  const counted = new Proxy(db, { get: (target, prop, receiver) => (prop === 'orgMember' ? orgMember : Reflect.get(target, prop, receiver)) });
  return { db: counted, userId, roles: [] } as unknown as Context;
}

/**
 * The account each row names, by the rule itself, asked of the shared predicate one view at a time on a fresh context (not
 * through the resolver's own helper): the survivor to a caller who may see BOTH accounts, else the account the routing started from.
 */
async function expectedIds(make: () => Context) {
  const out: string[] = [];
  for (const v of views) {
    const visible = await canSeeUserPersonalFieldsMany(make(), [v.effectiveAssigneeFromId, v.effectiveAssigneeId]);
    out.push(visible.has(v.effectiveAssigneeFromId) && visible.has(v.effectiveAssigneeId) ? v.effectiveAssigneeId : v.effectiveAssigneeFromId);
  }
  return out;
}
/** The same answers asked the way graphql-js asks a list: every field of every row started together on one context. */
const together = (ctx: Context) => Promise.all(views.flatMap((v) => [D.effectiveAssigneeId(v, {}, ctx), D.effectiveAssignee(v, {}, ctx)]));
/** The ids and the named accounts of `together`, apart. */
const split = (rows: any[]) => ({ ids: rows.filter((_, i) => i % 2 === 0), actors: rows.filter((_, i) => i % 2 === 1).map((a) => a?.id ?? null) });

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Batch Org', urn: 'batch8372.example' } });
  const admin = await user(1, {});
  const platformAdmin = await user(2, { roles: ['ADMIN'] });
  const everyone = await user(3);
  const retiredOnly = await user(4);
  const survivingOnly = await user(5);
  const stranger = await user(6);
  from = []; to = [];
  for (let i = 0; i < PAIRS; i++) { from.push(await user(10 + i)); to.push(await user(20 + i)); }
  const partial = await user(7);
  const members = (orgId: string, ids: string[], role: 'CONTRIBUTOR' | 'READER' | 'ADMIN' = 'CONTRIBUTOR') => ids.map((userId) => ({ organizationId: orgId, userId, role }));
  // Before the merges: the memory's organization, so the retired accounts can be named as deciders and assignees.
  await db.orgMember.createMany({ data: [...members(org.id, [admin.id], 'ADMIN'), ...members(org.id, [...from, ...to].map((u) => u.id))] });
  const memory = await M.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(admin.id));
  await db.memory.update({ where: { id: memory.id }, data: { visibility: 'PUBLIC' } });
  // An assignee must be a decider, so each question has its own log that names its retired account.
  const logs: string[] = [];
  for (let i = 0; i < PAIRS; i++) {
    const log = await M.createQuestionLog(null, { memoryRef: memory.id, loc: `assigned-${i}`, defaultDeciders: [from[i].id] }, as(admin.id));
    logs.push(log.row.id);
    await M.askQuestion(null, { logRef: log.row.id, input: { title: `Who ${i}?`, yesno: true, recommendation: { key: 'yes', reason: 'r' }, assignee: from[i].id } }, as(admin.id));
  }
  for (let i = 0; i < PAIRS; i++) {
    await M.mergeUsers(null, { input: { source: from[i].id, target: to[i].id,
      consentProof: await approvedMergeProof(db, from[i].id, to[i].id, platformAdmin.id) } }, as(platformAdmin.id, { roles: ['ADMIN'] }));
  }
  // After the merges (a merge moves the retired account's memberships away): who shares an organization with which accounts.
  const org2 = async (name: string) => (await db.organization.create({ data: { id: generateId(), name, urn: `${name}8372.example` } })).id;
  const [all, retired, surviving, half, away] = [await org2('all'), await org2('retired'), await org2('surviving'), await org2('half'), await org2('away')];
  const ids = (us: { id: string }[]) => us.map((u) => u.id);
  await db.orgMember.createMany({ data: [
    ...members(all, [everyone.id], 'READER'), ...members(all, [...ids(from), ...ids(to)]),
    ...members(retired, [retiredOnly.id], 'ADMIN'), ...members(retired, ids(from)),
    ...members(surviving, [survivingOnly.id], 'ADMIN'), ...members(surviving, ids(to)),
    // `partial` sees both ends of pair 0, only the retired end of pair 1, only the surviving end of pair 3, neither end of pair 2.
    ...members(half, [partial.id], 'ADMIN'), ...members(half, [from[0].id, to[0].id, from[1].id, to[3].id]),
    ...members(away, [stranger.id], 'ADMIN'),
  ] });
  views = [];
  for (const logRef of logs) views.push(...((await Q.questions(null, { logRef }, as(platformAdmin.id, { roles: ['ADMIN'] }))).items as any[]));
  viewers = {
    'a platform admin': () => as(platformAdmin.id, { roles: ['ADMIN'] }),
    'a reader who shares an organization with every account': () => as(everyone.id),
    'a reader of only the retired accounts': () => as(retiredOnly.id),
    'a reader of only the surviving accounts': () => as(survivingOnly.id),
    'a reader of half of each pair': () => as(partial.id),
    'the surviving account of the first pair': () => as(to[0].id),
    'the retired account of the first pair': () => as(from[0].id),
    'a signed-in reader of another organization': () => as(stranger.id),
    'an anonymous caller': () => as(undefined),
    'an App key': () => as(undefined, { appKeyId: generateId(), appId: generateId() } as Partial<Context>),
  };
}, 120_000);

describe('#8372 item 2: the effective assignee of a list of merged questions', () => {
  it('has a merged routing on every row (harness control)', () => {
    expect(views).toHaveLength(PAIRS);
    expect(views.map((v) => [v.effectiveAssigneeFromId, v.effectiveAssigneeId])).toEqual(from.map((f, i) => [f.id, to[i].id]));
  });

  it('is shown differently to different viewers (harness control: the pin is not vacuous)', async () => {
    const answers = await Promise.all(Object.values(viewers).map((make) => expectedIds(make)));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBeGreaterThan(2);
  });

  it.each(Object.keys(viewerNames))('tells %s the same thing for every row, batched or one at a time', async (who) => {
    const make = viewers[who];
    const want = await expectedIds(make);
    const got = split(await together(make()));
    expect(got.ids).toEqual(want);
    // Which callers may be NAMED an account at all is the actor gate's own rule (not this change's): each row's named account is what the
    // same field says for that row alone on a fresh context, and is never other than the id the rule above chose.
    const named = await Promise.all(views.map(async (v) => (await D.effectiveAssignee(v, {}, make()))?.id ?? null));
    expect(got.actors).toEqual(named);
    got.actors.forEach((id, i) => { if (id !== null) expect(id).toBe(want[i]); });
  });

  it.each(['a platform admin', 'a reader who shares an organization with every account', 'a reader of only the retired accounts', 'a reader of half of each pair', 'a signed-in reader of another organization'])(
    'reads the visibility of the routing accounts once for %s, however many rows the list has', async (who) => {
      const reads: unknown[][] = [];
      const ctx = counting(viewers[who]().userId, reads);
      Object.assign(ctx, { roles: viewers[who]().roles });
      await together(ctx);
      // The platform admin sees everyone without a membership read; the others ask once, naming every account at once.
      expect(reads.length).toBeLessThanOrEqual(1);
      if (who !== 'a platform admin') {
        expect(reads).toHaveLength(1);
        expect(new Set(reads[0] as string[])).toEqual(new Set([...from, ...to].map((u) => u.id).filter((id) => id !== ctx.userId)));
      }
    });
  // The sharing is per context: two viewers whose lists are read in the same tick each get their own answers, not each other's.
  it.each([
    ['a platform admin', 'a signed-in reader of another organization'],
    ['a reader of only the retired accounts', 'a reader of only the surviving accounts'],
    ['a reader of half of each pair', 'a reader who shares an organization with every account'],
  ])('two viewers read in the same tick (%s, %s) are each told their own answers', async (first, second) => {
    const [a, b] = [viewers[first], viewers[second]];
    const [gotA, gotB] = (await Promise.all([together(a()), together(b())])).map((rows) => split(rows).ids);
    expect(gotA).toEqual(await expectedIds(a));
    expect(gotB).toEqual(await expectedIds(b));
  });
});
