/**
 * #9678 item 4 (the author's answer, cor:dmo:140:05, #9576 part A): a removed default decider who is the ASSIGNEE of an open, non-authorizing
 * question still decides it, while they are an App member who can write the log as themselves. An authorizing question never takes that arm.
 * `awaitingMe` lists the question for exactly the people the answer door admits on this ground (both go through `namedDeciderStands`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { createDbWorkerAttribution } from '../../../test/workerAttribution.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { questionDataSchema } from '../../../lib/questions/codec.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let admin: { id: string };
let asker: { id: string };
let holger: { id: string };
let rupali: { id: string };
let reader: { id: string };
let stranger: { id: string };
let orgId: string;
let appId: string;
let memory: { id: string };
let logId: string;

const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};
const errorOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'Can you run the migration?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });
const ask = (input: Record<string, unknown> = simple(), userId = asker.id, extra: Partial<Context> = {}) =>
  M.askQuestion(null, { logRef: logId, input }, as(userId, extra));
const dataOf = async (id: string) => questionDataSchema.parse((await db.node.findUniqueOrThrow({ where: { id } })).data);
const answerAs = async (id: string, by: string) =>
  M.answerQuestion(null, { ref: id, input: { optionKey: 'yes' }, expectedRevision: (await db.node.findUniqueOrThrow({ where: { id } })).revSeq }, as(by));
const questionCount = () => db.node.count({ where: { memoryId: memory.id, role: 'question' } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Team Org', urn: 'team9576.example' } });
  orgId = org.id;
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 957600 + n, githubUsername: `m-${name}`, handle: `m-${name}`, roles: [] } });
  admin = await mk(1, 'admin'); asker = await mk(2, 'asker'); holger = await mk(3, 'holger');
  rupali = await mk(4, 'rupali'); reader = await mk(5, 'reader'); stranger = await mk(6, 'stranger');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: asker.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: holger.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: rupali.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: stranger.id, role: 'CONTRIBUTOR' },
  ] });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'team9576.example:team', questionDefaultDeciders: [holger.id] } });
  appId = app.id;
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(admin.id));
  await db.memory.update({ where: { id: memory.id }, data: { appId: app.id, class: 'app', visibility: null } });
  // Members of the App: the asker, Holger, Rupali and a reader. The stranger is in the organization, not in the App.
  await db.appMember.createMany({ data: [asker, holger, rupali, reader].map((u) => ({ appId: app.id, userId: u.id, role: 'member' })) });
  logId = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, as(admin.id))).row.id;
});

const listed = async (userId: string) => (await Q.questions(null, { awaitingMe: true, assignedToOthers: true }, as(userId))).items.map((v: any) => v.row.id);
const awaiting = async (userId: string) => (await Q.questions(null, { awaitingMe: true }, as(userId))).items.map((v: any) => v.row.id);

/** Rupali is a default decider and the assignee when the question is asked; the managers then take her off the App's list. */
async function askThenRemoveFromDefaults(extra: Record<string, unknown> = {}) {
  await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id, rupali.id], reason: 'x' }, as(admin.id));
  const q = await ask(simple({ assignee: rupali.id, ...extra }));
  expect([...(await dataOf(q.row.id)).deciders].sort()).toEqual([holger.id, rupali.id].sort());
  await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id], reason: 'Rupali steps down' }, as(admin.id));
  return q.row.id as string;
}

describe('#9678 (4) a removed default decider who is the assignee', () => {
  it('(a) still answers the open non-authorizing question addressed to her, and awaitingMe lists it for her', async () => {
    const id = await askThenRemoveFromDefaults();
    expect(await awaiting(rupali.id)).toEqual([id]);
    expect(await codeOf(answerAs(id, rupali.id))).toBe('NO_ERROR');
    expect((await dataOf(id)).answers).toHaveLength(1);
  });

  it('(a) the arm is the ASSIGNEE and no one else: a named decider who was removed and is not the assignee is refused and not listed, the assignee is not', async () => {
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id, rupali.id], reason: 'x' }, as(admin.id));
    const q = await ask(simple({ assignee: reader.id }));
    expect([...(await dataOf(q.row.id)).deciders].sort()).toEqual([holger.id, rupali.id, reader.id].sort());
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id], reason: 'Rupali steps down' }, as(admin.id));
    // Rupali is still named by the question and is still an App member who writes the log, but she is not its assignee.
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await awaiting(rupali.id)).toEqual([]);
    expect(await awaiting(reader.id)).toEqual([q.row.id]);
    expect(await codeOf(answerAs(q.row.id, reader.id))).toBe('NO_ERROR');
  });

  it('(a) a member who was never named is not admitted either, and is not listed', async () => {
    const id = await askThenRemoveFromDefaults();
    expect(await codeOf(answerAs(id, reader.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await awaiting(reader.id)).toEqual([]);
  });

  it('(b) is refused on an AUTHORIZING question, and it is not listed for her', async () => {
    const id = await askThenRemoveFromDefaults({ authorizes: true, grant: { kind: 'x' } });
    expect(await codeOf(answerAs(id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await awaiting(rupali.id)).toEqual([]);
    expect(await listed(rupali.id)).toEqual([]);
    expect((await dataOf(id)).answers).toHaveLength(0);
    expect(await codeOf(answerAs(id, holger.id))).toBe('NO_ERROR');
  });

  it('(c) is refused once she has left the App, and it is not listed for her', async () => {
    const id = await askThenRemoveFromDefaults();
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    expect(await codeOf(answerAs(id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await awaiting(rupali.id)).toEqual([]);
    expect((await dataOf(id)).answers).toHaveLength(0);
  });

  it('(d) is refused when she has lost access to the log as herself, and it is not listed for her', async () => {
    const id = await askThenRemoveFromDefaults();
    expect(await awaiting(rupali.id)).toEqual([id]); // the control: she writes the log, so the question is hers
    // Honest limit: no memory shape found where an App member READS the log and cannot WRITE it, so the door's own read/write gate answers
    // before `mayWriteAsSelf` does and this test does not isolate that predicate (the mutants of it that matter are pinned by the (1) test above
    // in resolvers.questionFollowups9678.test.ts, for `awaitingMe`). It pins that an assignee with no access to the log is not admitted or listed.
    // The log's memory stops being App-wide: she is still an App member and the question still names her, but she cannot write the log as herself.
    await db.memory.update({ where: { id: memory.id }, data: { class: 'knowledge', visibility: 'ORGANIZATION' } });
    expect(await db.appMember.count({ where: { appId, userId: rupali.id } })).toBe(1);
    expect(['QUESTION_FORBIDDEN', 'QUESTION_NOT_FOUND']).toContain(await codeOf(answerAs(id, rupali.id))); // the door's own gate answers first
    expect(await awaiting(rupali.id)).toEqual([]); // awaitingMe asks mayWriteAsSelf itself
    expect((await dataOf(id)).answers).toHaveLength(0);
  });
});
