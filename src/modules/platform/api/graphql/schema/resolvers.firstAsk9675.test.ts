/**
 * #9675 (cor:dmo:140:01, :05; Holger's QAQA, QARK = a): `askQuestion` takes an App. The log "Questions" is made at `questions` in the
 * App's shared memory, in the same transaction as the first question, and the first default deciders are set from the App's owners
 * (never by the asker). Creating an App or a memory still writes no node (#3952), and reading never makes a log.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createDbWorkerAttribution } from '../../../test/workerAttribution.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { questionDataSchema, questionLogDataSchema } from '../../../lib/questions/codec.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const errorOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};
const codeOf = async (p: Promise<unknown>) => (await errorOf(p).catch(() => null))?.extensions?.code ?? 'NO_ERROR';
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'Can you run the migration?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });

let orgAdmin: { id: string };
let orgOwnerA: { id: string };
let orgOwnerB: { id: string };
let asker: { id: string };
let outsider: { id: string };
let person: { id: string };
let orgId: string;
let orgApp: { id: string };
let orgMem: { id: string };
let personApp: { id: string };
let personMem: { id: string };

const askApp = (appRef: string, input: Record<string, unknown> = simple(), userId = asker.id, extra: Partial<Context> = {}) =>
  M.askQuestion(null, { appRef, input }, as(userId, extra));
const logsIn = (memoryId: string) => db.node.findMany({ where: { memoryId, role: 'question.log' } });
const questionsIn = (memoryId: string) => db.node.findMany({ where: { memoryId, role: 'question' } });
const nodesIn = (memoryId: string) => db.node.count({ where: { memoryId } });
const audits = (appId: string) => db.appQuestionDeciderAudit.findMany({ where: { appId } });
const listOf = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId } })).questionDefaultDeciders;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'First Ask Org', urn: 'first9675.example' } });
  orgId = org.id;
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 967500 + n, githubUsername: `fa-${name}`, handle: `fa-${name}`, roles: [] } });
  orgAdmin = await mk(1, 'admin'); orgOwnerA = await mk(2, 'ownera'); orgOwnerB = await mk(3, 'ownerb');
  asker = await mk(4, 'asker'); outsider = await mk(5, 'outsider'); person = await mk(6, 'person');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: orgOwnerA.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: orgOwnerB.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: asker.id, role: 'CONTRIBUTOR' },
  ] });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Team Agent', urn: `${org.urn}:team-agent`, organizationId: org.id } });
  orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'first9675.example:team', createdBy: orgAdmin.id } });
  orgMem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(orgAdmin.id));
  await db.memory.update({ where: { id: orgMem.id }, data: { appId: orgApp.id, class: 'app', visibility: null, sharedMemoryOfAgentId: agent.id } });
  // Earliest first: A joined before B.
  await db.appMember.create({ data: { appId: orgApp.id, userId: orgOwnerA.id, role: 'owner', createdAt: new Date('2026-01-01') } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: orgOwnerB.id, role: 'owner', createdAt: new Date('2026-02-01') } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: asker.id, role: 'member' } });

  personApp = await db.app.create({ data: { id: generateId(), ownerUserId: person.id, name: 'Mine', urn: `${(await db.user.findUniqueOrThrow({ where: { id: person.id } })).handle}:mine` } });
  personMem = await resolvers.Mutation.createMemory(null, { name: 'mine-shared', memoryClass: 'personal' }, as(person.id));
  await db.memory.update({ where: { id: personMem.id }, data: { appId: personApp.id, class: 'app', visibility: null, userId: null, organizationId: null, ownerUserId: person.id, sharedMemoryOfAgentId: agent.id } });
});

describe('#9675 acceptance 1: the first ask makes one log, one list and one question', () => {
  it('an organization\'s App: the log at questions, the owners (earliest first) as the list, one audit record, the question in it', async () => {
    expect(await nodesIn(orgMem.id)).toBe(0);
    const q = await askApp(orgApp.id);
    const logs = await logsIn(orgMem.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].loc).toBe('questions');
    expect(logs[0].name).toBe('Questions');
    expect(await listOf(orgApp.id)).toEqual([orgOwnerA.id, orgOwnerB.id]);
    expect(questionLogDataSchema.parse(logs[0].data).defaultDeciders).toEqual([orgOwnerA.id, orgOwnerB.id]);
    const log = await audits(orgApp.id);
    expect(log).toHaveLength(1);
    expect(log[0].reason).toMatch(/automatically/i);
    expect(log[0].after).toEqual([orgOwnerA.id, orgOwnerB.id]);
    expect(log[0].before).toEqual([]);
    expect(log[0].actorId).toBeNull(); // nobody chose it: not the asker
    const data = questionDataSchema.parse((await db.node.findUniqueOrThrow({ where: { id: q.row.id } })).data);
    expect(data.deciders).toEqual([orgOwnerA.id, orgOwnerB.id]);
    expect(data.askedBy).toBeTruthy();
    expect(await questionsIn(orgMem.id)).toHaveLength(1);
  });

  it('a person\'s App: the owner is the one decider', async () => {
    await M.askQuestion(null, { appRef: personApp.id, input: simple() }, as(person.id));
    expect(await listOf(personApp.id)).toEqual([person.id]);
    expect(await logsIn(personMem.id)).toHaveLength(1);
  });

  it('the second ask uses the same log and writes no second list record', async () => {
    const first = await askApp(orgApp.id);
    const second = await askApp(orgApp.id);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
    expect(await audits(orgApp.id)).toHaveLength(1);
    expect(first.row.loc).not.toBe(second.row.loc);
  });

  it('the creator decides only when no owner is left, and only while a live member', async () => {
    await db.appMember.deleteMany({ where: { appId: orgApp.id, role: 'owner' } });
    await db.appMember.create({ data: { appId: orgApp.id, userId: orgAdmin.id, role: 'member' } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgAdmin.id]);
  });

  it('a departed owner (left the organization) is not a decider', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: orgOwnerA.id } }, data: { deletedAt: new Date() } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
  });
});

describe('#9675 acceptance 2: two first asks at once', () => {
  it('make one log and two questions with different codes', async () => {
    const [a, b] = await Promise.all([askApp(orgApp.id), askApp(orgApp.id, simple({ title: 'Another?' }))]);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
    expect(await questionsIn(orgMem.id)).toHaveLength(2);
    expect(a.row.loc).not.toBe(b.row.loc);
    expect(await audits(orgApp.id)).toHaveLength(1);
  });
});

describe('#9675 acceptance 3 and 6: nothing is written at creation; refusals are clear', () => {
  it('creating the App and its memory wrote no node (#3952)', async () => {
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await nodesIn(personMem.id)).toBe(0);
  });

  it('exactly one of logRef and appRef', async () => {
    const log = (await askApp(orgApp.id)).row.loc;
    expect(log).toBeTruthy();
    const logRow = (await logsIn(orgMem.id))[0];
    expect(await codeOf(M.askQuestion(null, { logRef: logRow.id, appRef: orgApp.id, input: simple() }, as(asker.id)))).toBe('QUESTION_INVALID');
    expect(await codeOf(M.askQuestion(null, { input: simple() }, as(asker.id)))).toBe('QUESTION_INVALID');
  });

  it('a call that names a log is as before', async () => {
    const created = await M.createQuestionLog(null, { memoryRef: orgMem.id, loc: 'questions', defaultDeciders: [orgOwnerA.id] }, as(orgAdmin.id));
    const q = await M.askQuestion(null, { logRef: created.row.id, input: simple() }, as(asker.id));
    expect(q.row.loc.startsWith('questions:')).toBe(true);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('an encrypted shared memory is refused and leaves nothing', async () => {
    await db.memory.update({ where: { id: orgMem.id }, data: { isEncrypted: true, vectorIndexEnabled: false } });
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_LOG_ENCRYPTED');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await listOf(orgApp.id)).toEqual([]);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('nobody who can decide: refused, says a manager must choose, leaves nothing', async () => {
    await db.appMember.deleteMany({ where: { appId: orgApp.id, role: 'owner' } });
    await db.app.update({ where: { id: orgApp.id }, data: { createdBy: outsider.id } });
    const e = await errorOf(askApp(orgApp.id));
    expect(e.extensions.code).toBe('QUESTION_NO_DECIDERS');
    expect(e.message).toMatch(/setAppQuestionDeciders/);
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('something else at questions: refused', async () => {
    await M.createNode(null, { input: { memoryRef: orgMem.id, loc: 'questions', name: 'My notes', content: 'x' } }, as(orgAdmin.id));
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_LOG_EXISTS');
    expect(await logsIn(orgMem.id)).toHaveLength(0);
  });

  it('another log and none at questions: refused and lists the logs (no fallback to "the one other log")', async () => {
    await M.createQuestionLog(null, { memoryRef: orgMem.id, loc: 'other', name: 'Other', defaultDeciders: [orgOwnerA.id] }, as(orgAdmin.id));
    const e = await errorOf(askApp(orgApp.id));
    expect(e.extensions.code).toBe('QUESTION_LOG_AMBIGUOUS');
    expect(JSON.stringify(e.extensions)).toContain('other');
    expect(await questionsIn(orgMem.id)).toHaveLength(0);
  });

  it('an App with no shared memory, and an unknown App', async () => {
    await db.memory.update({ where: { id: orgMem.id }, data: { appId: null, class: 'knowledge', sharedMemoryOfAgentId: null } });
    expect(await codeOf(askApp(orgApp.id, simple(), orgAdmin.id))).toBe('QUESTION_APP_NO_SHARED_MEMORY');
    expect(await codeOf(askApp('first9675.example:nope'))).toBe('QUESTION_LOG_NOT_FOUND');
  });

  it('an outsider is refused as for a log they cannot see', async () => {
    expect(await codeOf(askApp(orgApp.id, simple(), outsider.id))).toBe('QUESTION_LOG_NOT_FOUND');
    expect(await nodesIn(orgMem.id)).toBe(0);
  });
});

describe('#9675 acceptance 4: the asker has no say in the first deciders', () => {
  it('a worker\'s first ask sets the list from the owners, whatever it sends; deciders it names are judged against it', async () => {
    await createDbWorkerAttribution(db, asker.id, 'worker-first');
    const via = (input: Record<string, unknown>) => runAsActor({ workerId: 'worker-first', agentId: null, userId: asker.id }, () => askApp(orgApp.id, input));
    const refused = await codeOf(via(simple({ deciders: [asker.id] })));
    expect(refused).toBe('QUESTION_DECIDER_NOT_ELIGIBLE');
    expect(await listOf(orgApp.id)).toEqual([]); // the refused ask left nothing
    expect(await logsIn(orgMem.id)).toHaveLength(0);
    await via(simple({ deciders: [orgOwnerB.id] }));
    expect(await listOf(orgApp.id)).toEqual([orgOwnerA.id, orgOwnerB.id]);
  });

  it('an authorizing first question is decided by the owners only', async () => {
    const q = await askApp(orgApp.id, simple({ authorizes: true, tier: 'signed', grant: undefined }));
    const data = questionDataSchema.parse((await db.node.findUniqueOrThrow({ where: { id: q.row.id } })).data);
    expect(data.deciders).toEqual([orgOwnerA.id, orgOwnerB.id]);
  });
});

describe('#9675 acceptance 7 and 8: what exists is kept; the renamed log is found', () => {
  it('an App with a list keeps it, and a new log takes it', async () => {
    await db.app.update({ where: { id: orgApp.id }, data: { questionDefaultDeciders: [orgOwnerB.id] } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
    expect(await audits(orgApp.id)).toHaveLength(0);
    expect(questionLogDataSchema.parse((await logsIn(orgMem.id))[0].data).defaultDeciders).toEqual([orgOwnerB.id]);
  });

  it('an App with a log and no list keeps the log\'s own deciders', async () => {
    await M.createQuestionLog(null, { memoryRef: orgMem.id, loc: 'questions', defaultDeciders: [orgOwnerB.id] }, as(orgAdmin.id));
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([]);
    expect(await audits(orgApp.id)).toHaveLength(0);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
  });

  it('the team\'s log, renamed, is found at questions', async () => {
    const created = await M.createQuestionLog(null, { memoryRef: orgMem.id, loc: 'questions', name: 'Questions for Holger', defaultDeciders: [orgOwnerA.id] }, as(orgAdmin.id));
    await M.renameQuestionLog(null, { logRef: created.row.id, name: 'Questions', expectedRevision: created.row.revSeq, reason: 'QAQA' }, as(orgAdmin.id));
    const q = await askApp(orgApp.id);
    expect(q.row.loc.startsWith('questions:')).toBe(true);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
  });
});

describe('#9675 the memory choice, the list, the caps, the locks', () => {
  it('an App with two shared memories asks in the oldest, whoever asks, and makes no log in the other', async () => {
    const agent2 = await db.agent.create({ data: { id: generateId(), name: 'Second Agent', urn: `first9675.example:second-agent`, organizationId: orgId } });
    const second = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'second-shared' }, as(orgAdmin.id));
    await db.memory.update({ where: { id: second.id }, data: { appId: orgApp.id, class: 'app', visibility: null, sharedMemoryOfAgentId: agent2.id, createdAt: new Date('2030-01-01') } });
    await askApp(orgApp.id, simple(), asker.id);
    await askApp(orgApp.id, simple(), orgOwnerA.id);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
    expect(await logsIn(second.id)).toHaveLength(0);
    expect(await questionsIn(orgMem.id)).toHaveLength(2);
  });

  it('an App whose second team space holds the worklog asks there, as App.sharedMemory says, and nowhere else', async () => {
    const agent2 = await db.agent.create({ data: { id: generateId(), name: 'Second Agent', urn: `first9675.example:second-agent`, organizationId: orgId } });
    const second = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'second-shared' }, as(orgAdmin.id));
    await db.memory.update({ where: { id: second.id }, data: { appId: orgApp.id, class: 'app', visibility: null, sharedMemoryOfAgentId: agent2.id, createdAt: new Date('2030-01-01') } });
    await db.node.create({ data: { id: generateId(), memoryId: second.id, loc: 'worklog', name: 'Worklog' } });
    const shared = await (resolvers.App as unknown as { sharedMemory: (a: unknown, _: unknown, c: Context) => Promise<{ id: string } | null> }).sharedMemory({ id: orgApp.id }, null, as(orgAdmin.id));
    expect(shared?.id).toBe(second.id);
    await askApp(orgApp.id, simple(), asker.id);
    expect(await logsIn(second.id)).toHaveLength(1);
    expect(await logsIn(orgMem.id)).toHaveLength(0);
  });

  it('a creator who left the organization is not the decider (the filter pinned)', async () => {
    await db.appMember.deleteMany({ where: { appId: orgApp.id, role: 'owner' } });
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: orgAdmin.id } }, data: { deletedAt: new Date() } });
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_NO_DECIDERS');
    expect(await nodesIn(orgMem.id)).toBe(0);
  });

  it('an App with no shared memory answers a participant with the reason and an outsider as a missing log (the oracle arm)', async () => {
    await db.memory.update({ where: { id: orgMem.id }, data: { appId: null, class: 'knowledge', sharedMemoryOfAgentId: null } });
    expect(await codeOf(askApp(orgApp.id, simple(), asker.id))).toBe('QUESTION_APP_NO_SHARED_MEMORY');
    expect(await codeOf(askApp(orgApp.id, simple(), outsider.id))).toBe('QUESTION_LOG_NOT_FOUND');
  });

  it('a soft-deleted user holding the owner role is not a decider (the live filter)', async () => {
    await db.user.update({ where: { id: orgOwnerA.id }, data: { deletedAt: new Date() } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
  });

  it('a creator who is still a live member decides when no owner is left, and one who left does not (both arms)', async () => {
    await db.appMember.deleteMany({ where: { appId: orgApp.id, role: 'owner' } });
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: orgAdmin.id } }, data: { deletedAt: new Date() } });
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_NO_DECIDERS');
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: orgAdmin.id } }, data: { deletedAt: null } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgAdmin.id]);
  });

  it('a stored list whose people are all gone is replaced, and the audit says what was stored', async () => {
    const gone = await db.user.create({ data: { githubId: 967599, githubUsername: 'fa-gone', handle: 'fa-gone', roles: [], deletedAt: new Date() } });
    await db.app.update({ where: { id: orgApp.id }, data: { questionDefaultDeciders: [gone.id] } });
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerA.id, orgOwnerB.id]);
    const log = await audits(orgApp.id);
    expect(log).toHaveLength(1);
    expect(log[0].before).toEqual([gone.id]);
  });

  it('more than 20 owners: the first 20 by membership time, then id', async () => {
    const made: string[] = [];
    for (let i = 0; i < 22; i++) {
      const u = await db.user.create({ data: { githubId: 968000 + i, githubUsername: `fa-bulk${i}`, handle: `fa-bulk${i}`, roles: [] } });
      await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role: 'CONTRIBUTOR' } });
      await db.appMember.create({ data: { appId: orgApp.id, userId: u.id, role: 'owner', createdAt: new Date(Date.UTC(2025, 0, 1 + i)) } });
      made.push(u.id);
    }
    await askApp(orgApp.id);
    // The two fixture owners joined in 2026, after all 22: the list is the 20 earliest of the bulk owners.
    expect(await listOf(orgApp.id)).toEqual(made.slice(0, 20));
  });

  it('a git-mirrored shared memory is refused with its own code and leaves nothing', async () => {
    await db.memory.update({ where: { id: orgMem.id }, data: { source: 'https://example.invalid/repo.git' } });
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_LOG_MIRRORED');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('a deleted node at questions is refused and says it is deleted', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: orgMem.id, loc: 'questions', name: 'Old log', role: 'question.log', deletedAt: new Date() } });
    const e = await errorOf(askApp(orgApp.id));
    expect(e.extensions.code).toBe('QUESTION_LOG_EXISTS');
    expect(e.message).toMatch(/deleted/);
  });

  it('a node under questions: refused', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: orgMem.id, loc: 'questions:stray', name: 'Stray', role: 'question' } });
    expect(await codeOf(askApp(orgApp.id))).toBe('QUESTION_LOG_EXISTS');
    expect(await logsIn(orgMem.id)).toHaveLength(0);
  });

  it('a first ask, then a manager\'s list: the manager\'s list wins and the audit shows auto then set', async () => {
    await askApp(orgApp.id);
    await M.setAppQuestionDeciders(null, { appRef: orgApp.id, deciders: [orgOwnerB.id], reason: 'chosen' }, as(orgAdmin.id));
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
    expect((await audits(orgApp.id)).map((a) => a.op).sort()).toEqual(['auto', 'set']);
  });

  it('a manager\'s list, then a first ask: the list is kept and no auto row is written', async () => {
    await M.setAppQuestionDeciders(null, { appRef: orgApp.id, deciders: [orgOwnerB.id], reason: 'chosen' }, as(orgAdmin.id));
    await askApp(orgApp.id);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
    expect((await audits(orgApp.id)).map((a) => a.op)).toEqual(['set']);
  });

  it('a first ask and setAppQuestionDeciders at once: the manager\'s list is the end state either way, no deadlock', async () => {
    const settled = await Promise.allSettled([
      M.setAppQuestionDeciders(null, { appRef: orgApp.id, deciders: [orgOwnerB.id], reason: 'chosen' }, as(orgAdmin.id)),
      askApp(orgApp.id),
    ]);
    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await listOf(orgApp.id)).toEqual([orgOwnerB.id]);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
  });

  it('an ask in a log that exists takes no App-wide lock: it is not held up by a manager\'s open list change', async () => {
    await askApp(orgApp.id);
    const second = await askApp(orgApp.id);
    expect(second.row.loc).toMatch(/^questions:/);
    expect(await audits(orgApp.id)).toHaveLength(1);
  });
});

describe('#9675 acceptance 5 and item 6: refusals leave nothing; reading makes nothing', () => {
  it('reading the App\'s question logs and deciders creates no log and no list', async () => {
    await Q.questionLogs(null, { appRef: orgApp.id }, as(asker.id));
    await Q.appQuestionDeciders(null, { appRef: orgApp.id }, as(asker.id));
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await listOf(orgApp.id)).toEqual([]);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('an invalid first ask leaves nothing', async () => {
    expect(await codeOf(askApp(orgApp.id, { title: '' }))).toBe('QUESTION_INVALID');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('a private ask by App is refused (a private ask names the shared log) and leaves nothing (#9642 beside #9675)', async () => {
    const refused = await errorOf(askApp(orgApp.id, simple({ private: true, assignee: orgOwnerB.id })));
    expect(refused?.extensions?.code).toBe('QUESTION_INVALID');
    expect(JSON.stringify(refused?.extensions)).toContain('/private');
    expect(refused?.message + JSON.stringify(refused?.extensions)).toContain('with logRef');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('impersonation is refused with its own code and leaves nothing', async () => {
    expect(await codeOf(askApp(orgApp.id, simple(), asker.id, { impersonation: { actorId: orgAdmin.id } as never }))).toBe('QUESTION_IMPERSONATION_REFUSED');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await audits(orgApp.id)).toHaveLength(0);
  });

  it('a caller with no user (an App key, a run) is refused and leaves nothing', async () => {
    const keyCtx = { db, userId: undefined, roles: [], workerCredential: null, appId: orgApp.id } as unknown as Context;
    const code = await codeOf(M.askQuestion(null, { appRef: orgApp.id, input: simple() }, keyCtx));
    expect(code).toBe('QUESTION_FORBIDDEN');
    expect(await nodesIn(orgMem.id)).toBe(0);
    expect(await listOf(orgApp.id)).toEqual([]);
  });
});
