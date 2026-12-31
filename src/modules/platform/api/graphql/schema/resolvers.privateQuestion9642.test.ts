/**
 * #9642 (part B of #9576; Holger's QAQA, QAQV a, QAQW a; Xabat's CHECKED T3 conditions): a question asked privately to ONE member
 * of the App lives in a log at `questions` in that member's personal memory in the App. The member answers it; the asker (the worker
 * that asked, in any of its sessions, and the person it works for) reads that one question and its answer through the question
 * operations, and nothing else in the memory. Everyone else gets the answer a missing question gets.
 *
 * The right to read is judged in ONE place, a predicate of its own (`privateQuestionAsker.ts`), never a branch in the general memory
 * read check: the pins at the end show the general check still says no to the asker.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { questionDataSchema } from '../../../lib/questions/codec.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { RUN_CLIENT_PREFIX } from '../../../../auth/lib/auth/runPrincipal.js';
import { getAccessibleMemoryIds, isMemoryReadableCached } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { mayReadPrivateQuestion } from '../../../lib/questions/privateQuestionAsker.js';
import { questionFieldResolvers } from './resolvers.questions.js';

let holger: { id: string };
let rupali: { id: string };
let mia: { id: string };
let manager: { id: string };
let root: { id: string };
let stranger: { id: string };
let orgId: string;
let appId: string;
let agentId: string;
let shared: { id: string };
let logId: string;
const W1 = 'worker-9642-one';
const W2 = 'worker-9642-two';

const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const F = questionFieldResolvers.Question as unknown as Record<string, (v: unknown, a: unknown, c: Context) => Promise<unknown> | unknown>;

/** Holger's worker, acting as that worker (its session binding sets the actor; the user behind it is Holger). */
const asWorker = <T>(workerId: string, fn: (c: Context) => Promise<T>): Promise<T> =>
  runAsActor({ workerId, agentId: null, userId: holger.id }, () => fn(as(holger.id)));

const errorOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};
/** What a client sees of a refusal: the message and every extension. */
const bodyOf = async (p: Promise<unknown>) => {
  const e = await errorOf(p);
  return { message: e.message, extensions: e.extensions };
};
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'May I run the migration on your box?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });
const privately = (extra: Record<string, unknown> = {}) => simple({ private: true, assignee: rupali.id, ...extra });
const askAs = (c: Context, input: Record<string, unknown> = privately()) => M.askQuestion(null, { logRef: logId, input }, c);
const workerAsks = (input: Record<string, unknown> = privately(), workerId = W1) => asWorker(workerId, (c) => askAs(c, input));
const dataOf = async (id: string) => questionDataSchema.parse((await db.node.findUniqueOrThrow({ where: { id } })).data);
const revOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).revSeq;
const answerAs = async (id: string, by: string) =>
  M.answerQuestion(null, { ref: id, input: { optionKey: 'yes' }, expectedRevision: await revOf(id) }, as(by));
const holdingOf = (userId: string) => db.memory.findFirst({ where: { appId, userId, appMemberHolding: true, deletedAt: null } });

async function mkWorker(id: string, heldBy: string) {
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId, name: id, slug: id, heldByUserId: heldBy } });
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Team Org', urn: 'team9642.example' } });
  orgId = org.id;
  const mk = (n: number, name: string, roles: Array<'ADMIN'> = []) =>
    db.user.create({ data: { githubId: 964200 + n, githubUsername: `p-${name}`, handle: `p-${name}`, roles } });
  holger = await mk(1, 'holger'); rupali = await mk(2, 'rupali'); mia = await mk(3, 'mia');
  manager = await mk(4, 'manager'); root = await mk(5, 'root', ['ADMIN']); stranger = await mk(6, 'stranger');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: manager.id, role: 'ADMIN' },
    ...[holger, rupali, mia, stranger].map((u) => ({ organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' as const })),
  ] });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team agent', urn: 'team9642.example:agent' } });
  agentId = agent.id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'team9642.example:team', questionDefaultDeciders: [holger.id], mainAgentId: agent.id } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(manager.id));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...[holger, rupali, mia].map((u) => ({ appId, userId: u.id, role: 'member' })),
    { appId, userId: manager.id, role: 'owner' },
  ] });
  logId = (await M.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, as(manager.id))).row.id;
  await mkWorker(W1, holger.id);
  await mkWorker(W2, holger.id);
});

describe('#9642 asking privately (acceptance 1)', () => {
  it('Holger\'s worker asks Rupali privately: the question lives in a log at `questions` in her personal memory in the App, she is its only decider and the assignee', async () => {
    const q = await workerAsks();
    const holding = await holdingOf(rupali.id);
    expect(holding).not.toBeNull();
    expect(holding!.class).toBe('personal');
    expect(q.row.memoryId).toBe(holding!.id);
    expect(q.row.loc).toBe('questions:QA');
    const log = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'questions', memoryId: holding!.id } } });
    expect(log.role).toBe('question.log');
    const data = await dataOf(q.row.id);
    expect(data.deciders).toEqual([rupali.id]);
    expect(data.assignee).toBe(rupali.id);
    expect(data.askedBy).toEqual({ userId: holger.id, workerId: W1, appId: null });
    // Nothing in the App's shared log.
    expect(await db.node.count({ where: { memoryId: shared.id, role: 'question' } })).toBe(0);
  });

  it('Rupali sees it under "awaiting me", marked private and with who asked; she answers; the worker and Holger read the question and the answer', async () => {
    const q = await workerAsks();
    const page = await Q.questions(null, { awaitingMe: true }, as(rupali.id));
    expect(page.items.map((v: { row: { id: string } }) => v.row.id)).toEqual([q.row.id]);
    expect(await F.private(page.items[0], {}, as(rupali.id))).toBe(true);
    const askedBy = await F.askedBy(page.items[0], {}, as(rupali.id)) as { workerId: string | null; userId: string | null };
    expect(askedBy.userId).toBe(holger.id);
    // #9739 (BLIND F10): before the answer it is OPEN for her; after it, the worker and Holger read the very state she left it in.
    expect(page.items[0].evaluation.state).toBe('OPEN');
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('NO_ERROR');
    const byWorker = await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c));
    expect(byWorker?.evaluation.state).toBe('DECIDED');
    expect((await F.answer(byWorker, {}, as(holger.id)) as { key: string }).key).toBe('yes');
    const byHolger = await Q.question(null, { ref: q.row.id }, as(holger.id));
    expect(byHolger?.row.id).toBe(q.row.id);
    expect(byHolger?.evaluation.state).toBe('DECIDED');
    // Answered, it no longer awaits her.
    expect((await Q.questions(null, { awaitingMe: true }, as(rupali.id))).items).toEqual([]);
  });

  it('a question in a shared log is not private', async () => {
    const q = await M.askQuestion(null, { logRef: logId, input: simple() }, as(mia.id));
    expect(await F.private(q, {}, as(mia.id))).toBe(false);
  });

  it('a second private ask to Rupali goes into the same log with the next code', async () => {
    await workerAsks();
    const second = await workerAsks(privately({ title: 'And the other box?' }));
    expect(second.row.loc).toBe('questions:QB');
    expect(await db.memory.count({ where: { appId, userId: rupali.id, deletedAt: null } })).toBe(1);
  });

  it('a private ask needs exactly one member: no assignee, or a list of deciders, is refused and nothing is made', async () => {
    expect(await codeOf(workerAsks(simple({ private: true })))).toBe('QUESTION_INVALID');
    expect(await codeOf(workerAsks(privately({ deciders: [rupali.id] })))).toBe('QUESTION_INVALID');
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('the asker must be a member of the App as well as able to ask in its shared log (QUESTION_FORBIDDEN, nothing made)', async () => {
    // An organization writer outside the App may write the shared log, but asks no member privately: they could never read it.
    expect(await codeOf(askAs(as(stranger.id)))).toBe('QUESTION_FORBIDDEN');
    expect(await holdingOf(rupali.id)).toBeNull();
  });
});

describe('#9642 the asker reads that one question and nothing else (acceptance 2, 8)', () => {
  it('the worker cannot open Rupali\'s memory, her other questions, the node behind the question or the log', async () => {
    const mine = await workerAsks();
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: mine.row.memoryId, role: 'question.log' } });
    // Her own question in the same log: a private ask of herself (a plain ask into a private log is refused, below).
    const hers = await askAs(as(rupali.id), privately({ title: 'Her own note to self' }));
    expect((await db.node.findUniqueOrThrow({ where: { id: hers.row.id } })).memoryId).toBe(mine.row.memoryId);
    await asWorker(W1, async (c) => {
      expect(await Q.question(null, { ref: hers.row.id }, c)).toBeNull();
      expect(await Q.memory(null, { ref: mine.row.memoryId }, c)).toBeNull();
      expect(await Q.questionLog(null, { ref: privateLog.id }, c)).toBeNull();
      const view = await Q.question(null, { ref: mine.row.id }, c);
      expect(view).not.toBeNull();
      // The Node behind it is under the ordinary read gate: the asker gets nothing through it.
      expect(await F.node(view, {}, c)).toBeNull();
      expect(await codeOf(M.amendQuestion(null, { ref: hers.row.id, input: { title: 'x' }, expectedRevision: await revOf(hers.row.id), reason: 'r' }, c))).toBe('QUESTION_NOT_FOUND');
      expect(await codeOf(M.withdrawQuestion(null, { ref: hers.row.id, reason: 'r', expectedRevision: await revOf(hers.row.id) }, c))).toBe('QUESTION_NOT_FOUND');
    });
  });

  it('the asker\'s lists leave it out: questions by App and askedByMe, question logs of the App', async () => {
    const q = await workerAsks();
    await asWorker(W1, async (c) => {
      const page = await Q.questions(null, { appRef: appId, askedByMe: true }, c);
      expect(page.items.map((v: { row: { id: string } }) => v.row.id)).not.toContain(q.row.id);
      const logs = await Q.questionLogs(null, { appRef: appId }, c);
      expect(logs.map((l: { row: { memoryId: string } }) => l.row.memoryId)).not.toContain(q.row.memoryId);
    });
  });

  it('the code and the link work for the member and the asker, and for nobody else', async () => {
    const q = await workerAsks();
    const logRow = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' } });
    const logUrn = await questionFieldResolvers.QuestionLog.urn({ row: logRow } as never, {}, as(rupali.id));
    const memberView = await Q.question(null, { code: 'QA', logRef: logUrn }, as(rupali.id));
    expect(memberView?.row.id).toBe(q.row.id);
    const askerView = await asWorker(W1, (c) => Q.question(null, { code: 'QA', logRef: logUrn }, c));
    expect(askerView?.row.id).toBe(q.row.id);
    const urn = await F.urn(memberView, {}, as(rupali.id));
    expect(await asWorker(W1, (c) => Q.question(null, { ref: urn }, c))).not.toBeNull();
    expect(await F.portalUrl(askerView, {}, as(holger.id))).toBe(await F.portalUrl(memberView, {}, as(rupali.id)));
    for (const c of [as(mia.id), as(manager.id), as(root.id, { roles: ['ADMIN'] })]) {
      expect(await Q.question(null, { code: 'QA', logRef: logUrn }, c)).toBeNull();
      expect(await Q.question(null, { ref: urn }, c)).toBeNull();
    }
    expect(await asWorker(W2, (c) => Q.question(null, { code: 'QA', logRef: logUrn }, c))).toBeNull();
  });

  it('until it is first answered the asker may amend or withdraw it; after, only Rupali may', async () => {
    const q = await workerAsks();
    const amended = await asWorker(W1, async (c) => M.amendQuestion(null, { ref: q.row.id, input: { title: 'May I run it tonight?' }, expectedRevision: await revOf(q.row.id), reason: 'clearer' }, c));
    expect((await dataOf(amended.row.id)).title).toBe('May I run it tonight?');
    // The member stays the one assignee and decider.
    expect(await codeOf(asWorker(W1, async (c) => M.amendQuestion(null, { ref: q.row.id, input: { assignee: mia.id }, expectedRevision: await revOf(q.row.id), reason: 'r' }, c)))).toBe('QUESTION_INVALID');
    expect(await codeOf(asWorker(W1, async (c) => M.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: await revOf(q.row.id) }, c)))).toBe('QUESTION_NOT_DECIDER');
    await answerAs(q.row.id, rupali.id);
    expect(await codeOf(asWorker(W1, async (c) => M.amendQuestion(null, { ref: q.row.id, input: { title: 'x' }, expectedRevision: await revOf(q.row.id), reason: 'r' }, c)))).toBe('QUESTION_NOT_DECIDER');
    expect(await codeOf(asWorker(W1, async (c) => M.withdrawQuestion(null, { ref: q.row.id, reason: 'r', expectedRevision: await revOf(q.row.id) }, c)))).toBe('QUESTION_NOT_DECIDER');
    const other = await workerAsks(privately({ title: 'Withdraw me' }));
    const withdrawn = await asWorker(W1, async (c) => M.withdrawQuestion(null, { ref: other.row.id, reason: 'not needed', expectedRevision: await revOf(other.row.id) }, c));
    expect(withdrawn.evaluation.state).toBe('WITHDRAWN');
  });
});

describe('#9642 nobody else reads it: the answer of a missing question (acceptance 3)', () => {
  it('another worker of Holger, another member, the App\'s manager and a platform admin get exactly what a missing question gets', async () => {
    const q = await workerAsks();
    const missing = generateId();
    const callers: Array<[string, <T>(fn: (c: Context) => Promise<T>) => Promise<T>]> = [
      ['other worker', (fn) => asWorker(W2, fn)],
      ['another member', (fn) => fn(as(mia.id))],
      ['the App\'s manager', (fn) => fn(as(manager.id))],
      ['a platform admin', (fn) => fn(as(root.id, { roles: ['ADMIN'] }))],
    ];
    for (const [who, run] of callers) {
      expect(await run((c) => Q.question(null, { ref: q.row.id }, c)), who).toBeNull();
      for (const door of [
        (c: Context, ref: string) => M.amendQuestion(null, { ref, input: { title: 'x' }, expectedRevision: 1, reason: 'r' }, c),
        (c: Context, ref: string) => M.withdrawQuestion(null, { ref, reason: 'r', expectedRevision: 1 }, c),
        (c: Context, ref: string) => M.answerQuestion(null, { ref, input: { optionKey: 'yes' }, expectedRevision: 1 }, c),
        (c: Context, ref: string) => Q.verifyQuestion(null, { ref }, c),
      ]) {
        expect(await run((c) => bodyOf(door(c, q.row.id))), who).toEqual(await run((c) => bodyOf(door(c, missing))));
      }
    }
  });

  it('impersonating the asker reads nothing', async () => {
    const q = await workerAsks();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id, { impersonation: { adminUserId: root.id } } as unknown as Partial<Context>))).toBeNull();
  });
});

describe('#9642 refusals that make nothing and show nothing (acceptance 4, 6, condition 6)', () => {
  it('asking a person who is not a member of the App is refused and no memory is made', async () => {
    expect(await codeOf(workerAsks(privately({ assignee: stranger.id })))).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await codeOf(workerAsks(privately({ assignee: generateId() })))).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
  });

  it('an encrypted personal memory: the ask is refused, says why, and nothing in it is shown or written', async () => {
    const holding = await db.memory.create({ data: { id: generateId(), name: 'Member memory (Team)', urn: 'team9642.example:rupali-holding', class: 'private', userId: rupali.id, appId, userMemoryOfAgentId: agentId, organizationId: orgId, appMemberHolding: true, isEncrypted: true } });
    const before = await db.node.count({ where: { memoryId: holding.id } });
    const e = await errorOf(workerAsks());
    expect(e.extensions.code).toBe('QUESTION_LOG_ENCRYPTED');
    expect(e.message).toMatch(/encrypted/);
    expect(JSON.stringify(e.extensions)).not.toContain(holding.id);
    expect(await db.node.count({ where: { memoryId: holding.id } })).toBe(before);
  });

  it('an authorizing private question to a member who is not a default decider is refused and no question (or memory) is made', async () => {
    expect(await codeOf(workerAsks(privately({ authorizes: true, grant: { kind: 'x' } })))).toBe('QUESTION_AUTHORIZING_NOT_ADDRESSABLE');
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
    // A default decider may be asked an authorizing question privately; then too they alone decide it.
    const q = await askAs(as(mia.id), privately({ assignee: holger.id, authorizes: true, grant: { kind: 'x' } }));
    expect((await dataOf(q.row.id)).deciders).toEqual([holger.id]);
  });

  it('an App key and a run cannot ask privately: refused before anything is made', async () => {
    for (const c of [
      { db, userId: null, appId, appKeyId: generateId(), roles: [], workerCredential: null } as unknown as Context,
      { db, userId: null, appId, clientId: `${RUN_CLIENT_PREFIX}${generateId()}`, roles: [], workerCredential: null } as unknown as Context,
    ]) {
      expect(await codeOf(askAs(c))).toBe('QUESTION_PRIVATE_ASKER_REFUSED');
    }
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
  });
});

describe('#9642 the asker\'s access is checked on every read (acceptance 5)', () => {
  it('ends when Holger leaves the App, for the worker and for him', async () => {
    const q = await workerAsks();
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).not.toBeNull();
    await db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } });
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id))).toBeNull();
  });

  it('ends when the worker is retired', async () => {
    const q = await workerAsks();
    await db.worker.update({ where: { id: W1 }, data: { retiredAt: new Date() } });
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id))).toBeNull();
  });

  it('within one request: a read after the access ended says no, never a remembered yes', async () => {
    const q = await workerAsks();
    await asWorker(W1, async (c) => {
      expect(await Q.question(null, { ref: q.row.id }, c)).not.toBeNull();
      await db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } });
      expect(await Q.question(null, { ref: q.row.id }, c)).toBeNull();
    });
  });

  it('a person who asked directly is the asker themselves', async () => {
    const q = await askAs(as(mia.id));
    expect(await Q.question(null, { ref: q.row.id }, as(mia.id))).not.toBeNull();
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id))).toBeNull();
  });
});

describe('#9642 two first asks at once (acceptance 7)', () => {
  it('make one memory and one log, and two questions with two codes', async () => {
    const [a, b] = await Promise.all([workerAsks(privately({ title: 'One' })), askAs(as(mia.id), privately({ title: 'Two' }))]);
    expect(a.row.memoryId).toBe(b.row.memoryId);
    expect(await db.memory.count({ where: { appId, userId: rupali.id, appMemberHolding: true } })).toBe(1);
    expect(await db.node.count({ where: { memoryId: a.row.memoryId, role: 'question.log' } })).toBe(1);
    expect([a.row.loc, b.row.loc].sort()).toEqual(['questions:QA', 'questions:QB']);
  });
});

describe('#9642 deletion (acceptance 10)', () => {
  it('when Rupali deletes the memory, the question is gone for the asker too', async () => {
    const q = await workerAsks();
    await db.memory.update({ where: { id: q.row.memoryId }, data: { deletedAt: new Date() } });
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
  });

  it('when Rupali deletes her account, the question is gone for the asker too', async () => {
    const q = await workerAsks();
    await db.user.update({ where: { id: rupali.id }, data: { deletedAt: new Date() } });
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
  });
});

describe('#9642 one place judges the right; the general check is unchanged (acceptance 9, condition 1)', () => {
  it('after the ask the general memory checks still refuse the asker the memory', async () => {
    const q = await workerAsks();
    for (const c of [as(holger.id), as(mia.id)]) {
      expect(await isMemoryReadableCached(c, q.row.memoryId)).toBe(false);
      expect(await canReadMemory(db, c, q.row.memoryId)).toBe(false);
      expect(await getAccessibleMemoryIds(c)).not.toContain(q.row.memoryId);
    }
    await asWorker(W1, async (c) => {
      expect(await isMemoryReadableCached(c, q.row.memoryId)).toBe(false);
      expect(await mayReadPrivateQuestion(c, q.row.id)).toBe(true);
    });
    expect(await mayReadPrivateQuestion(as(mia.id), q.row.id)).toBe(false);
  });

  it('the predicate is named only by the question doors, never by a general access module', () => {
    const root = join(process.cwd(), 'src');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && readFileSync(p, 'utf8').includes('mayReadPrivateQuestion')) hits.push(p.slice(root.length + 1));
      }
    };
    walk(root);
    expect(hits.sort()).toEqual([
      'modules/platform/api/graphql/schema/resolvers.questions.ts',
      'modules/platform/lib/questions/privateQuestionAsker.ts',
    ]);
  });
});

describe('#9642 BLIND F1-F3: who decides in a member\'s private log, what a private ask cannot carry, what a refusal says', () => {
  const setAppList = (ids: string[]) => db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: ids } });

  it('an authorizing private question is decided only while its member is on the App\'s list, at the answer too', async () => {
    await setAppList([holger.id, rupali.id]);
    const q = await workerAsks(privately({ authorizes: true }));
    await setAppList([holger.id]);
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    // With no App list chosen, the private log's own seed (the member) does not stand in for it.
    await setAppList([]);
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('QUESTION_NOT_DECIDER');
    await setAppList([holger.id, rupali.id]);
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('NO_ERROR');
  });

  it('an ordinary private question is decided by its member, who is on no list', async () => {
    const q = await workerAsks();
    expect(await codeOf(answerAs(q.row.id, rupali.id))).toBe('NO_ERROR');
  });

  it('with no App list chosen, an authorizing private ask is refused even when the shared log\'s own list names the member', async () => {
    await setAppList([]);
    expect(await codeOf(askAs(as(mia.id), privately({ authorizes: true, assignee: holger.id })))).toBe('QUESTION_AUTHORIZING_NOT_ADDRESSABLE');
    expect(await holdingOf(holger.id)).toBeNull();
  });

  it('a log of private questions takes no plain ask, and is never the shared log of a private ask', async () => {
    const mine = await workerAsks();
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: mine.row.memoryId, role: 'question.log' } });
    const before = await db.node.count({ where: { memoryId: mine.row.memoryId } });
    const plain = await errorOf(M.askQuestion(null, { logRef: privateLog.id, input: simple({ title: 'note' }) }, as(rupali.id)));
    expect(plain.extensions.code).toBe('QUESTION_INVALID');
    expect(JSON.stringify(plain.extensions)).toContain('/private');
    expect(await codeOf(M.askQuestion(null, { logRef: privateLog.id, input: privately({ assignee: mia.id }) }, as(rupali.id)))).toBe('QUESTION_INVALID');
    expect(await holdingOf(mia.id)).toBeNull();
    expect(await db.node.count({ where: { memoryId: mine.row.memoryId } })).toBe(before);
  });

  it('a private ask blocks no task: taskRef is refused before anything is made', async () => {
    const e = await errorOf(workerAsks(privately({ taskRef: 'AT9.1' })));
    expect(e.extensions.code).toBe('QUESTION_INVALID');
    expect(JSON.stringify(e.extensions)).toContain('/taskRef');
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('whatever stands in the member\'s memory at questions, the refusal is one body, naming nothing there', async () => {
    const first = await workerAsks();
    const memoryId = first.row.memoryId;
    const reset = async (rows: Array<{ loc: string; deleted?: boolean }>) => {
      await db.edge.deleteMany({ where: { memoryId } });
      await db.node.deleteMany({ where: { memoryId } });
      for (const r of rows) await db.node.create({ data: { memoryId, loc: r.loc, name: `secret-${r.loc}`, content: 'secret9642', ...(r.deleted ? { deletedAt: new Date() } : {}) } as never });
    };
    const bodies: string[] = [];
    for (const rows of [[{ loc: 'questions' }], [{ loc: 'questions', deleted: true }], [{ loc: 'questions:x' }]]) {
      await reset(rows);
      const body = await bodyOf(workerAsks());
      expect(body.extensions.code).toBe('QUESTION_PRIVATE_UNAVAILABLE');
      expect(JSON.stringify(body)).not.toMatch(/secret|questions:x/);
      bodies.push(JSON.stringify(body));
    }
    expect(new Set(bodies).size).toBe(1);
  });
});

describe('#9642 LOCAL F1, SECOND F1-F2, SECURITY F1: the predicate\'s other terms', () => {
  it('a session bound to another App reads, amends and asks nothing (the #9074 rule for a person\'s own memory)', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Other', urn: 'team9642.example:other', mainAgentId: agentId } });
    const q = await askAs(as(holger.id));
    const inOther = as(holger.id, { sessionAppId: other.id } as Partial<Context>);
    expect(await Q.question(null, { ref: q.row.id }, inOther)).toBeNull();
    expect(await codeOf(M.amendQuestion(null, { ref: q.row.id, input: { title: 'x' }, expectedRevision: await revOf(q.row.id), reason: 'r' }, inOther))).toBe('QUESTION_NOT_FOUND');
    expect(await codeOf(askAs(inOther, privately({ assignee: mia.id })))).toBe('QUESTION_PRIVATE_ASKER_REFUSED');
    expect(await holdingOf(mia.id)).toBeNull();
    // The control: the same person in a session of this App, and with no session App.
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id, { sessionAppId: appId } as Partial<Context>))).not.toBeNull();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id))).not.toBeNull();
  });

  it('the asker\'s access ends when the member leaves the App, though her memory is kept', async () => {
    const q = await workerAsks();
    await db.appMember.deleteMany({ where: { appId, userId: rupali.id } });
    expect(await asWorker(W1, (c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
    expect(await Q.question(null, { ref: q.row.id }, as(holger.id))).toBeNull();
  });

  it('the predicate says no outside the place of private questions, on an encrypted memory, for a node that is no question, for a run', async () => {
    const shared = await M.askQuestion(null, { logRef: logId, input: simple() }, as(holger.id));
    expect(await mayReadPrivateQuestion(as(holger.id), shared.row.id)).toBe(false);
    const q = await askAs(as(holger.id));
    expect(await mayReadPrivateQuestion(as(holger.id), q.row.id)).toBe(true);
    // A run carries the person's user id; it is still no asker.
    expect(await mayReadPrivateQuestion(as(holger.id, { clientId: `${RUN_CLIENT_PREFIX}${generateId()}` } as Partial<Context>), q.row.id)).toBe(false);
    // The person asked directly: none of his workers is the asker.
    expect(await asWorker(W1, (c) => mayReadPrivateQuestion(c, q.row.id))).toBe(false);
    // A member's personal memory that is not her holding in the App is no place of private questions (LOCAL F1).
    await db.memory.update({ where: { id: q.row.memoryId }, data: { appMemberHolding: false } });
    expect(await mayReadPrivateQuestion(as(holger.id), q.row.id)).toBe(false);
    await db.memory.update({ where: { id: q.row.memoryId }, data: { appMemberHolding: true } });
    const logNode = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' } });
    expect(await mayReadPrivateQuestion(as(holger.id), logNode.id)).toBe(false);
    await db.memory.update({ where: { id: q.row.memoryId }, data: { isEncrypted: true } });
    expect(await mayReadPrivateQuestion(as(holger.id), q.row.id)).toBe(false);
  });
});
