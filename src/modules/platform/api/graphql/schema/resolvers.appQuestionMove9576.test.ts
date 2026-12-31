/**
 * #9576 part A, acceptance 6 (cor:dmo:140:01, QAQA): the move of the logs' default deciders up to the App
 * (`move_question_default_deciders_to_apps()`, run by migration 20261230170000): an App whose question logs ALL hold the same list gets that list, an
 * App whose logs differ is left alone, a second run changes nothing, two runs at once change each App once, one audit row per App changed, and no
 * question already asked is touched.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let orgId: string;
let admin: { id: string };
let u1: { id: string };
let u2: { id: string };
const as = (userId: string): Context => ({ db, userId, roles: [], workerCredential: null });
const move = () => db.$queryRaw<Array<{ moved: number }>>`SELECT move_question_default_deciders_to_apps() AS moved`;

/** An App with one log per memory, each log naming `lists[i]` as its default deciders; one question asked in the first log. */
async function appWithLogs(name: string, lists: string[][]) {
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name, urn: `m9576.example:${name}` } });
  const logs: string[] = [];
  for (const [i, list] of lists.entries()) {
    const memory = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: `${name}-m${i}` }, as(admin.id));
    await db.memory.update({ where: { id: memory.id }, data: { appId: app.id, class: 'app', visibility: null } });
    logs.push((await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', defaultDeciders: list }, as(admin.id))).row.id);
  }
  const q = await M.askQuestion(null, { logRef: logs[0], input: { title: 'Q?', yesno: true, recommendation: { key: 'yes', reason: 'r' } } }, as(admin.id));
  return { app, logs, question: q.row.id as string };
}
const listOf = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId } })).questionDefaultDeciders;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Move Org', urn: 'm9576.example' } })).id;
  const mk = (n: number) => db.user.create({ data: { githubId: 959000 + n, githubUsername: `mv${n}`, handle: `mv${n}`, roles: [] } });
  admin = await mk(1); u1 = await mk(2); u2 = await mk(3);
  await db.orgMember.createMany({ data: [admin, u1, u2].map((u, i) => ({ organizationId: orgId, userId: u.id, role: i === 0 ? 'ADMIN' : 'CONTRIBUTOR' })) });
});

describe('#9576 the move of the logs\' lists up to the App', () => {
  it('equal lists move (in any order), different lists are left alone, a second run changes nothing, and no question is touched', async () => {
    const equal = await appWithLogs('equal', [[u1.id, u2.id], [u2.id, u1.id]]);
    const differ = await appWithLogs('differ', [[u1.id], [u2.id]]);
    const before = await db.node.findMany({ where: { id: { in: [equal.question, differ.question] } }, orderBy: { id: 'asc' } });

    expect(Number((await move())[0].moved)).toBe(1);
    expect([...(await listOf(equal.app.id))].sort()).toEqual([u1.id, u2.id].sort());
    expect(await listOf(differ.app.id)).toEqual([]);
    const audits = await db.appQuestionDeciderAudit.findMany({});
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ appId: equal.app.id, actorId: null, op: 'move', before: [] });

    // A second run: nothing changes, no second audit row.
    expect(Number((await move())[0].moved)).toBe(0);
    expect(await db.appQuestionDeciderAudit.count()).toBe(1);

    // Every question asked before has the same deciders (the very same row).
    const after = await db.node.findMany({ where: { id: { in: [equal.question, differ.question] } }, orderBy: { id: 'asc' } });
    expect(after.map((r) => [r.id, r.revSeq, r.data])).toEqual(before.map((r) => [r.id, r.revSeq, r.data]));
  });

  it('an App the managers already chose a list for is not overwritten', async () => {
    const chosen = await appWithLogs('chosen', [[u1.id], [u1.id]]);
    await db.app.update({ where: { id: chosen.app.id }, data: { questionDefaultDeciders: [u2.id] } });
    expect(Number((await move())[0].moved)).toBe(0);
    expect(await listOf(chosen.app.id)).toEqual([u2.id]);
    expect(await db.appQuestionDeciderAudit.count()).toBe(0);
  });

  it('two runs at once change each App once and write one audit row per App', async () => {
    const a = await appWithLogs('one', [[u1.id], [u1.id]]);
    const b = await appWithLogs('two', [[u2.id], [u2.id]]);
    const runs = await Promise.all([move(), move()]);
    expect(runs.map((r) => Number(r[0].moved)).sort()).toEqual([0, 2]);
    expect(await listOf(a.app.id)).toEqual([u1.id]);
    expect(await listOf(b.app.id)).toEqual([u2.id]);
    expect(await db.appQuestionDeciderAudit.count({ where: { appId: a.app.id } })).toBe(1);
    expect(await db.appQuestionDeciderAudit.count({ where: { appId: b.app.id } })).toBe(1);
  });
});
