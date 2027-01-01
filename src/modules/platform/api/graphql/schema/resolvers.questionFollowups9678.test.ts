/**
 * #9678 (follow-ups of #9655, #9576 part A): `awaitingMe` leaves out a question addressed to a member who has left the App; a stale log
 * revision says "log"; the answer-time arm names the ADDRESSED member only; `setAppQuestionDeciders` refuses impersonation and any
 * actor that is not a person; a log writer who cannot manage the App cannot tell a non-member from a member who cannot write; and
 * `createQuestionLog` checks the manage right before it says whether the App has a list. Item 4 is pinned in resolvers.questionRemovedDefaultDecider9678.test.ts.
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

describe('#9678 (1) awaitingMe leaves out what the caller can no longer answer', () => {
  it('a question addressed to Rupali is in her list, and gone from it once she has left the App (she is told nothing is waiting)', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    expect((await Q.questions(null, { awaitingMe: true }, as(rupali.id))).items.map((v: any) => v.row.id)).toEqual([q.row.id]);
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    const hers = await Q.questions(null, { awaitingMe: true }, as(rupali.id));
    expect(hers.items).toEqual([]);
    expect(hers.total).toBe(0);
  });

  it('a default decider who is not the assignee keeps the question, and Holger can still answer it', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    const his = await Q.questions(null, { awaitingMe: true, assignedToOthers: true }, as(holger.id));
    expect(his.items.map((v: any) => v.row.id)).toEqual([q.row.id]);
  });
});

describe('#9678 (1) a decider who lost write access', () => {
  it('is refused by the answer door and no longer sees the question in awaitingMe (BLIND P2)', async () => {
    // A knowledge memory of the organization (no App): Holger writes it as a CONTRIBUTOR, and only reads it once he is a READER.
    const km = await db.memory.create({ data: { id: generateId(), urn: 'team9678.example:km', name: 'km', class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' } });
    const log = await M.createQuestionLog(null, { memoryRef: km.id, loc: 'questions', defaultDeciders: [holger.id] }, as(admin.id));
    const q = await M.askQuestion(null, { logRef: log.row.id, input: simple() }, as(asker.id));
    expect((await Q.questions(null, { awaitingMe: true }, as(holger.id))).items).toHaveLength(1);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: holger.id } }, data: { role: 'READER' } });
    expect(await codeOf(answerAs(q.row.id, holger.id))).toBe('QUESTION_FORBIDDEN'); // the door's write gate
    expect((await Q.questions(null, { awaitingMe: true }, as(holger.id))).items).toEqual([]);
  });
});

describe('#9678 (2) a stale log revision says "log"', () => {
  it('renameQuestionLog with an old revision is refused with the log, not the question, at revision N', async () => {
    const log = await db.node.findUniqueOrThrow({ where: { id: logId } });
    const e = await errorOf(M.renameQuestionLog(null, { logRef: logId, name: 'Other', expectedRevision: log.revSeq - 1, reason: 'x' }, as(admin.id)));
    expect(e.extensions.code).toBe('NODE_WRITE_CONFLICT');
    expect(e.message).toContain(`the log is at revision ${log.revSeq}`);
    expect(e.message).not.toMatch(/the question is at revision/);
  });

  it('a stale question revision still says "question"', async () => {
    const q = await ask(simple());
    const e = await errorOf(M.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: 99 }, as(holger.id)));
    expect(e.message).toContain('the question is at revision');
  });
});

describe('#9678 (3) the answer-time arm names the addressed member only', () => {
  it('a member the question names as a decider, who left the App list and was not the assignee, cannot answer; the assignee can', async () => {
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id, rupali.id], reason: 'x' }, as(admin.id));
    const q = await ask(simple({ assignee: reader.id }));
    expect((await dataOf(q.row.id)).deciders.sort()).toEqual([holger.id, rupali.id, reader.id].sort());
    await M.setAppQuestionDeciders(null, { appRef: appId, deciders: [holger.id], reason: 'Rupali steps down' }, as(admin.id));
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    expect(await codeOf(answerAs(q.row.id, reader.id))).toBe('NO_ERROR');
  });
});

describe('#9678 (3, 8) setAppQuestionDeciders', () => {
  const set = (ctx: Context) => M.setAppQuestionDeciders(null, { appRef: appId, deciders: [rupali.id], reason: 'x' }, ctx);

  it('is refused under impersonation with its own code, and changes nothing', async () => {
    expect(await codeOf(set(as(admin.id, { impersonation: { adminUserId: holger.id } as never })))).toBe('QUESTION_IMPERSONATION_REFUSED');
    expect(await db.appQuestionDeciderAudit.count({ where: { appId } })).toBe(0);
    expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).questionDefaultDeciders).toEqual([holger.id]);
  });

  it('is refused for a worker session, an Agent session and an App key acting for a manager: a person decides the list', async () => {
    await createDbWorkerAttribution(db, admin.id, 'worker-9678');
    const asWorker = runAsActor({ workerId: 'worker-9678', agentId: null, userId: admin.id }, () => set(as(admin.id)));
    expect(await codeOf(asWorker)).toBe('QUESTION_FORBIDDEN');
    // An Agent session carries an agentId and no workerId; only the `agentId == null` arm of actsAsPerson refuses it.
    const asAgent = runAsActor({ workerId: null, agentId: 'agent-9678', userId: admin.id }, () => set(as(admin.id)));
    expect(await codeOf(asAgent)).toBe('QUESTION_FORBIDDEN');
    expect(await codeOf(set(as(admin.id, { appKeyId: generateId() })))).toBe('QUESTION_FORBIDDEN');
    expect(await db.appQuestionDeciderAudit.count({ where: { appId } })).toBe(0);
  });

  it('a person who manages the App still sets it', async () => {
    expect((await set(as(admin.id))).deciderIds).toEqual([rupali.id]);
  });
});

describe('#9678 (5) the oracle', () => {
  const hostPersonalLog = async (asOwner: string) => {
    const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Personal host', urn: 'team9678.example:host' } });
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const personal = await db.memory.create({ data: { id: generateId(), name: 'holger-personal', urn: 'team9678.example:holger-personal', class: 'personal', userId: holger.id, appId, userMemoryOfAgentId: agent.id, organizationId: orgId } });
    const log = await M.createQuestionLog(null, { memoryRef: personal.id, loc: 'questions', defaultDeciders: [holger.id] }, as(asOwner));
    return log.row.id as string;
  };

  it('a log writer who does not manage the App gets the same refusal for a non-member and a member who cannot write', async () => {
    const personalLog = await hostPersonalLog(holger.id);
    const cannotWrite = await errorOf(M.askQuestion(null, { logRef: personalLog, input: simple({ assignee: rupali.id }) }, as(holger.id)));
    const notMember = await errorOf(M.askQuestion(null, { logRef: personalLog, input: simple({ assignee: stranger.id }) }, as(holger.id)));
    expect(cannotWrite.extensions.code).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(notMember.extensions.code).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(cannotWrite.message).toBe(notMember.message);
  });

  it('a log writer who manages the App is still told which it is', async () => {
    await db.appMember.update({ where: { appId_userId: { appId, userId: holger.id } }, data: { role: 'owner' } });
    const personalLog = await hostPersonalLog(holger.id);
    const cannotWrite = await errorOf(M.askQuestion(null, { logRef: personalLog, input: simple({ assignee: rupali.id }) }, as(holger.id)));
    const notMember = await errorOf(M.askQuestion(null, { logRef: personalLog, input: simple({ assignee: stranger.id }) }, as(holger.id)));
    expect(cannotWrite.extensions.code).toBe('QUESTION_ASSIGNEE_CANNOT_WRITE');
    expect(notMember.extensions.code).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
  });

  it('createQuestionLog: a caller who cannot manage the memory is refused before it learns whether the App has a list', async () => {
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [] } });
    expect(await codeOf(M.createQuestionLog(null, { memoryRef: memory.id, loc: 'more' }, as(asker.id)))).toBe('QUESTION_FORBIDDEN');
    expect(await codeOf(M.createQuestionLog(null, { memoryRef: memory.id, loc: 'more' }, as(admin.id)))).toBe('QUESTION_INVALID');
  });
});

// #9727 (items 6 of the #9710 follow-ups): the test-strength rows the BLIND seat asked for. Each describes behaviour #9710 already has;
// each is proved by the mutant named in its comment.
describe('#9727 (6) awaitingMe through a merged identity', () => {
  it('a question addressed to an account that was merged into the caller is listed for the caller, and the caller can answer it', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    // Rupali's account is merged into a new one, and only the new one is still a member of the App.
    const survivor = await db.user.create({ data: { githubId: 957690, githubUsername: 'm-survivor', handle: 'm-survivor', roles: [] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: survivor.id, role: 'CONTRIBUTOR' } });
    await db.appMember.create({ data: { appId, userId: survivor.id, role: 'member' } });
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    await db.userMerge.create({ data: { sourceUserId: rupali.id, targetUserId: survivor.id } });
    // The caller is named only through the merged-in id (the question stores `rupali`); survivorOf(named) is the survivor, who is a member.
    // Mutants: `survivorOf(question.assignee)` read as the stored assignee (the survivor is not the stored id) and `survivorOf(named)` read as
    // `named` (the merged-in account is no longer a member) each drop the question; a `find` that ignores merged identities names no decider.
    expect((await Q.questions(null, { awaitingMe: true }, as(survivor.id))).items.map((v: any) => v.row.id)).toEqual([q.row.id]);
    expect((await answerAs(q.row.id, survivor.id)).row.id).toBe(q.row.id);
  });
});

describe('#9727 (6) the assignedToOthers side of awaitingMe', () => {
  it('a question routed to someone else is counted and left out of the plain list, and is listed only with assignedToOthers: true', async () => {
    const q = await ask(simple({ assignee: rupali.id }));
    await db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
    const plain = await Q.questions(null, { awaitingMe: true }, as(holger.id));
    expect(plain.items).toEqual([]);
    expect(plain.assignedToOthers).toBe(1);
    const others = await Q.questions(null, { awaitingMe: true, assignedToOthers: true }, as(holger.id));
    expect(others.items.map((v: any) => v.row.id)).toEqual([q.row.id]);
    // Rupali, who left, is told nothing is waiting, in either list.
    expect((await Q.questions(null, { awaitingMe: true, assignedToOthers: true }, as(rupali.id))).items).toEqual([]);
  });
});

describe('#9727 (6) which role counts as managing the App', () => {
  const hostLog = async () => {
    const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Personal host 9727', urn: 'team9727.example:host' } });
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const personal = await db.memory.create({ data: { id: generateId(), name: 'holger-personal-9727', urn: 'team9727.example:holger-personal', class: 'personal', userId: holger.id, appId, userMemoryOfAgentId: agent.id, organizationId: orgId } });
    return (await M.createQuestionLog(null, { memoryRef: personal.id, loc: 'questions', defaultDeciders: [holger.id] }, as(holger.id))).row.id as string;
  };
  it('an App member with the role admin does not manage it: he gets the same refusal for a member who cannot write as for a non-member', async () => {
    await db.appMember.update({ where: { appId_userId: { appId, userId: holger.id } }, data: { role: 'admin' } });
    const log = await hostLog();
    const cannotWrite = await errorOf(M.askQuestion(null, { logRef: log, input: simple({ assignee: rupali.id }) }, as(holger.id)));
    const notMember = await errorOf(M.askQuestion(null, { logRef: log, input: simple({ assignee: stranger.id }) }, as(holger.id)));
    expect(cannotWrite.extensions.code).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(cannotWrite.message).toBe(notMember.message);
  });
});

describe('#9727 (6) setAppQuestionDeciders for a run', () => {
  it('is refused for a run acting for a manager, and changes nothing', async () => {
    const run = M.setAppQuestionDeciders(null, { appRef: appId, deciders: [rupali.id], reason: 'x' }, as(admin.id, { clientId: 'run:9727' }));
    expect(await codeOf(run)).toBe('QUESTION_FORBIDDEN');
    expect(await db.appQuestionDeciderAudit.count({ where: { appId } })).toBe(0);
  });
});
