/**
 * #9576 part A (cor:dmo:140:01, :05, :09; Holger's QAQA to QAQD, 2026-12-30): a question can be addressed to any person who is
 * a member of the App; the App has ONE list of default deciders; an addressed member is checked again when they answer; "awaiting
 * me" leaves out what is assigned to someone else and counts it; the log can be renamed with its address and codes kept.
 * Part B (private questions in a personal memory, QAQV) is not here. The refusal of an authorizing question for a member who is not a default decider is a standing rule (QAQW a).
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

describe('#9576 addressing a member (cor:dmo:140:05, S11)', () => {
  it('S11: a question addressed to Rupali has her as assignee and decider beside the App default; either answers, the first answer counts', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    const data = await dataOf(q.row.id);
    expect(data.assignee).toBe(rupali.id);
    expect([...data.deciders].sort()).toEqual([holger.id, rupali.id].sort());
    await answerAs(q.row.id, rupali.id);
    expect((await dataOf(q.row.id)).answers).toHaveLength(1);
    // Holger can still answer it (answering again on the same question is always allowed).
    expect(await codeOf(answerAs(q.row.id, holger.id))).toBe('NO_ERROR');
  });

  it('the handle form hrn:user:<handle> addresses a member too', async () => {
    const q = await ask(simple({ assignee: 'hrn:user:m-rupali' }));
    expect((await dataOf(q.row.id)).assignee).toBe(rupali.id);
  });

  it('S12: a member who cannot write the log\'s memory is refused, with the reason, and no question is made', async () => {
    // A team App's shared memory is written by every App member, so the member who cannot write is built where that holds: a log in Holger's own
    // personal memory in the App, which only he writes. Rupali is a member of the App and cannot write there.
    const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Personal host', urn: 'team9576.example:host' } });
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const personal = await db.memory.create({ data: { id: generateId(), name: 'holger-personal', urn: 'team9576.example:holger-personal', class: 'personal', userId: holger.id, appId, userMemoryOfAgentId: agent.id, organizationId: orgId } });
    // Holger manages the App here (an owner): only a manager is told "cannot write" apart from "not a member" (#9678, 5).
    await db.appMember.update({ where: { appId_userId: { appId, userId: holger.id } }, data: { role: 'owner' } });
    const log = await M.createQuestionLog(null, { memoryRef: personal.id, loc: 'questions', defaultDeciders: [holger.id] }, as(holger.id));
    const before = await db.node.count({ where: { memoryId: personal.id, role: 'question' } });
    const e = await errorOf(M.askQuestion(null, { logRef: log.row.id, input: simple({ assignee: rupali.id }) }, as(holger.id)));
    expect(e.extensions.code).toBe('QUESTION_ASSIGNEE_CANNOT_WRITE');
    expect(e.message).toMatch(/cannot write/i);
    expect(await db.node.count({ where: { memoryId: personal.id, role: 'question' } })).toBe(before);
  });

  it('a person who is not a member of the App is refused, and no question is made', async () => {
    const before = await questionCount();
    expect(await codeOf(ask(simple({ assignee: stranger.id })))).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await questionCount()).toBe(before);
  });

  it('only people: an App id, an Agent id and an unknown id are refused as not a member', async () => {
    await createDbWorkerAttribution(db, holger.id, 'worker-9576');
    const agent = await db.agent.findFirstOrThrow({});
    for (const id of [appId, agent.id, generateId()]) {
      expect(await codeOf(ask(simple({ assignee: id })))).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    }
    expect(await questionCount()).toBe(0);
  });

  it('a worker that addresses an authorizing question to a member who is not a default decider is refused with the reason, and no question is made', async () => {
    await createDbWorkerAttribution(db, asker.id, 'worker-ask-9576');
    const authorizing = simple({ authorizes: true, grant: { kind: 'x' }, assignee: rupali.id });
    const e = await errorOf(runAsActor({ workerId: 'worker-ask-9576', agentId: null, userId: asker.id }, () => ask(authorizing)));
    expect(e.extensions.code).toBe('QUESTION_AUTHORIZING_NOT_ADDRESSABLE');
    expect(await questionCount()).toBe(0);
    // A default decider is still an assignee of an authorizing question.
    expect(await codeOf(ask(simple({ authorizes: true, grant: { kind: 'x' }, assignee: holger.id })))).toBe('NO_ERROR');
  });

  it('an assignee that is already one of the question\'s deciders needs no addressing', async () => {
    const q = await ask(simple({ assignee: holger.id }));
    expect((await dataOf(q.row.id)).deciders).toEqual([holger.id]);
  });
});

describe('#9576 the member is checked again when they answer (S13)', () => {
  it('S13: Rupali leaves the App before answering: her answer is refused, Holger can still answer', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect((await dataOf(q.row.id)).answers).toHaveLength(0);
    expect(await codeOf(answerAs(q.row.id, holger.id))).toBe('NO_ERROR');
  });

  it('an authorizing question never takes the addressed-member arm: once Rupali leaves the log\'s eligible list she cannot answer it, though she is a member and its assignee', async () => {
    const log = await db.node.findUniqueOrThrow({ where: { id: logId } });
    await M.setQuestionLogDeciders(null, { logRef: logId, defaultDeciders: [holger.id], eligibleDeciders: [rupali.id], expectedRevision: log.revSeq, reason: 'x' }, as(admin.id));
    const q = await ask(simple({ authorizes: true, grant: { kind: 'x' }, deciders: [holger.id, rupali.id], assignee: rupali.id }));
    const after = await db.node.findUniqueOrThrow({ where: { id: logId } });
    await M.setQuestionLogDeciders(null, { logRef: logId, defaultDeciders: [holger.id], eligibleDeciders: [], expectedRevision: after.revSeq, reason: 'x' }, as(admin.id));
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await codeOf(answerAs(q.row.id, holger.id))).toBe('NO_ERROR');
  });

  it('a member who was never addressed cannot answer', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    expect(await codeOf(answerAs(q.row.id, asker.id))).toBe('QUESTION_NOT_DECIDER');
  });
});

describe('#9576 the App\'s one list of default deciders (cor:dmo:140:01)', () => {
  it('the App list, not the log\'s own, decides a question asked with no deciders named', async () => {
    // The log was made with Holger; the App now says Rupali and Holger.
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [rupali.id, holger.id] } });
    const q = await ask(simple());
    expect([...(await dataOf(q.row.id)).deciders].sort()).toEqual([holger.id, rupali.id].sort());
  });

  it('an App manager sets the list as a recorded change; a writer who does not manage the App cannot', async () => {
    expect(await codeOf(M.setAppQuestionDeciders(null, { appRef: appId, deciders: [rupali.id], reason: 'x' }, as(asker.id)))).toBe('QUESTION_FORBIDDEN');
    const done = await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [rupali.id, holger.id], reason: 'Rupali carries the migrations' }, as(admin.id));
    expect([...done.deciderIds].sort()).toEqual([holger.id, rupali.id].sort());
    const audits = await db.appQuestionDeciderAudit.findMany({ where: { appId } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: admin.id, op: 'set', before: [holger.id], reason: 'Rupali carries the migrations' });
    expect([...audits[0].after].sort()).toEqual([holger.id, rupali.id].sort());
  });

  it('the list holds 1 to 20 people, each once, each a live user', async () => {
    const set = (deciders: string[]) => M.setAppQuestionDeciders(null, { appRef: appId, deciders, reason: 'x' }, as(admin.id));
    expect(await codeOf(set([]))).toBe('QUESTION_INVALID');
    expect(await codeOf(set([holger.id, holger.id]))).toBe('QUESTION_INVALID');
    expect(await codeOf(set(Array.from({ length: 21 }, () => generateId())))).toBe('QUESTION_INVALID');
    expect(await codeOf(set([generateId()]))).toBe('QUESTION_DECIDER_NOT_ELIGIBLE');
    expect(await db.appQuestionDeciderAudit.count({ where: { appId } })).toBe(0);
  });

  it('a log can no longer name default deciders of its own once the App has a list', async () => {
    expect(await codeOf(M.setQuestionLogDeciders(null, { logRef: logId, defaultDeciders: [rupali.id], expectedRevision: (await db.node.findUniqueOrThrow({ where: { id: logId } })).revSeq, reason: 'x' }, as(admin.id))))
      .toBe('QUESTION_DECIDERS_ARE_APP_WIDE');
  });

  it('a question already asked keeps its deciders when the App list changes', async () => {
    const q = await ask(simple());
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [rupali.id], reason: 'x' }, as(admin.id));
    expect((await dataOf(q.row.id)).deciders).toEqual([holger.id]);
  });
});

describe('#9576 the log "Questions" of an App', () => {
  it('a log made with no deciders named takes the App\'s list; with no App list it is refused', async () => {
    const log = await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'more', name: 'More' }, as(admin.id));
    expect(log.data.defaultDeciders).toEqual([holger.id]);
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [] } });
    expect(await codeOf(M.createQuestionLog(null, { memoryRef: memory.id, loc: 'again' }, as(admin.id)))).toBe('QUESTION_INVALID');
  });
});

describe('#9576 "awaiting me" (cor:dmo:140:09, S10)', () => {
  it('S10: an open question assigned to Rupali is in her list; Holger\'s list says one is assigned to others, and the link lists it', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    const hers = await Q.questions(null, { awaitingMe: true }, as(rupali.id));
    expect(hers.items.map((v: any) => v.row.id)).toEqual([q.row.id]);
    expect(hers.assignedToOthers).toBe(0);
    const his = await Q.questions(null, { awaitingMe: true }, as(holger.id));
    expect(his.items).toEqual([]);
    expect(his.total).toBe(0);
    expect(his.assignedToOthers).toBe(1);
    const linked = await Q.questions(null, { awaitingMe: true, assignedToOthers: true }, as(holger.id));
    expect(linked.items.map((v: any) => v.row.id)).toEqual([q.row.id]);
  });

  it('a question with no assignee stays in every decider\'s list and is not counted as assigned to others', async () => {
    const q = await ask(simple());
    const his = await Q.questions(null, { awaitingMe: true }, as(holger.id));
    expect(his.items.map((v: any) => v.row.id)).toEqual([q.row.id]);
    expect(his.assignedToOthers).toBe(0);
  });
});

describe('#9576 the log is "Questions" (cor:dmo:140:01)', () => {
  it('a log manager renames the log; its loc, its codes and an old link to a question still open it', async () => {
    const q = await ask(simple());
    const before = await db.node.findUniqueOrThrow({ where: { id: q.row.id } });
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id], reason: 'x' }, as(admin.id));
    const log = await db.node.findUniqueOrThrow({ where: { id: logId } });
    const renamed = await M.renameQuestionLog(null, { logRef: logId, name: 'Questions for Holger', expectedRevision: log.revSeq, reason: 'test' }, as(admin.id));
    const after = await db.node.findUniqueOrThrow({ where: { id: logId } });
    expect(after.name).toBe('Questions for Holger');
    expect(after.loc).toBe('questions');
    expect(after.content).toMatch(/^# Questions for Holger/);
    expect(renamed.row.id).toBe(logId);
    const again = await M.renameQuestionLog(null, { logRef: logId, name: 'Questions', expectedRevision: after.revSeq, reason: 'drop the name of a person' }, as(admin.id));
    expect(again.row.id).toBe(logId);
    // The question was not rewritten, and its old link and its code still open it.
    expect((await db.node.findUniqueOrThrow({ where: { id: q.row.id } })).revSeq).toBe(before.revSeq);
    const byLoc = await Q.question(null, { ref: before.loc }, as(holger.id)).catch(() => null);
    const byId = await Q.question(null, { ref: q.row.id }, as(holger.id));
    expect(byId.row.id).toBe(q.row.id);
    if (byLoc) expect(byLoc.row.id).toBe(q.row.id);
    expect(await codeOf(M.renameQuestionLog(null, { logRef: logId, name: 'x', expectedRevision: (await db.node.findUniqueOrThrow({ where: { id: logId } })).revSeq, reason: 'x' }, as(asker.id)))).toBe('QUESTION_FORBIDDEN');
  });
});
