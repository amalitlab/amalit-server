/**
 * #9739 part 3 (cor:dmo:140:05, Holger's QASN = b): what a worker asked privately stays with the person it worked for when it asked.
 * A worker's private question and its answer are read by the member (the general memory check, unchanged), by the person the worker
 * worked for at ask time (whoever holds the worker now, acting as themselves), and by the worker only while its current holder is that
 * person. A new holder, and the worker under the new holder, get the answer a missing question gets; they read what is asked after the
 * change. A question with no stored holder is closed to every holder (nothing is back-filled). The holder at ask time is a row of
 * `private_question_holders`, written in the ask's own transaction from the worker row.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let holger: { id: string }; // the worker's holder at ask time ("A")
let mia: { id: string }; // the worker's later holder ("B")
let rupali: { id: string }; // the member the question is asked of
let manager: { id: string };
let appId: string;
let agentId: string;
let logId: string;
const W1 = 'worker-9739-three';

const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
/** The worker, acting as that worker under `userId` (its session binding sets the actor; the user behind it is the holder). */
const asWorker = <T>(userId: string, fn: (c: Context) => Promise<T>): Promise<T> =>
  runAsActor({ workerId: W1, agentId: null, userId }, () => fn(as(userId)));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};
const revOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).revSeq;
const ask = (title = 'May I run the migration on your box?') =>
  asWorker(holger.id, (c) => M.askQuestion(null, { logRef: logId, input: { title, yesno: true, recommendation: { key: 'yes', reason: 'ready' }, private: true, assignee: rupali.id } }, c));
const giveWorkerTo = (userId: string) => db.worker.update({ where: { id: W1 }, data: { heldByUserId: userId } });

/** Every operation that judges the asker of a private question, as each caller reaches it. `read` answers true when the question came back. */
type Op = (ctx: Context, q: { id: string; loc: string; logLoc: string; logId: string }) => Promise<boolean>;
const OPS: Record<string, Op> = {
  question: async (ctx, q) => (await Q.question(null, { ref: q.id }, ctx)) != null,
  questionByCode: async (ctx, q) => (await Q.question(null, { code: q.loc.split(':').pop(), logRef: q.logId }, ctx)) != null,
  verifyQuestion: async (ctx, q) => (await codeOf(Q.verifyQuestion(null, { ref: q.id }, ctx))) !== 'QUESTION_NOT_FOUND',
  amendQuestion: async (ctx, q) => (await codeOf(M.amendQuestion(null, { ref: q.id, input: { title: 'Again?' }, expectedRevision: await revOf(q.id), reason: 'r' }, ctx))) !== 'QUESTION_NOT_FOUND',
  withdrawQuestion: async (ctx, q) => (await codeOf(M.withdrawQuestion(null, { ref: q.id, reason: 'r', expectedRevision: await revOf(q.id) }, ctx))) !== 'QUESTION_NOT_FOUND',
  // The answer doors share one transaction (`answerAct`): the asker is refused as not a decider, anyone else as a missing question.
  answerQuestion: async (ctx, q) => (await codeOf(M.answerQuestion(null, { ref: q.id, input: { optionKey: 'yes' }, expectedRevision: await revOf(q.id) }, ctx))) !== 'QUESTION_NOT_FOUND',
};

async function asked() {
  const q = await ask();
  const row = await db.node.findUniqueOrThrow({ where: { id: q.row.id }, select: { id: true, loc: true, memoryId: true } });
  const log = await db.node.findFirstOrThrow({ where: { memoryId: row.memoryId, role: 'question.log' }, select: { id: true, loc: true } });
  return { id: row.id, loc: row.loc, logLoc: log.loc, logId: log.id };
}
/** Who reads the question, per operation. Withdrawing comes last: it ends the question for the rest. */
async function readers(q: Awaited<ReturnType<typeof asked>>, who: Record<string, Context>, ops = Object.keys(OPS)) {
  const out: Record<string, Record<string, boolean>> = {};
  for (const [name, ctx] of Object.entries(who)) {
    out[name] = {};
    for (const op of ops) out[name]![op] = await OPS[op]!(ctx, q);
  }
  return out;
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Team Org', urn: 'team9739c.example' } });
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 973900 + n, githubUsername: `h-${name}`, handle: `h-${name}` } });
  holger = await mk(1, 'holger'); rupali = await mk(2, 'rupali'); mia = await mk(3, 'mia'); manager = await mk(4, 'manager');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: manager.id, role: 'ADMIN' },
    ...[holger, rupali, mia].map((u) => ({ organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' as const })),
  ] });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team agent', urn: 'team9739c.example:agent' } });
  agentId = agent.id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'team9739c.example:team', questionDefaultDeciders: [holger.id], mainAgentId: agent.id } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  const shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(manager.id));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...[holger, rupali, mia].map((u) => ({ appId, userId: u.id, role: 'member' })),
    { appId, userId: manager.id, role: 'owner' },
  ] });
  logId = (await M.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, as(manager.id))).row.id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: W1, appId, agentId, name: W1, slug: W1, heldByUserId: holger.id } });
});

describe('#9739 part 3: a worker\'s new holder does not read what it asked privately before', () => {
  it('stores who held the worker when it asked, from the worker row, in the ask', async () => {
    const q = await asked();
    expect(await db.privateQuestionHolder.findUnique({ where: { nodeId: q.id } })).toMatchObject({ holderUserId: holger.id });
  });

  it('before the handover every caller reads it as before (the holder as themselves and as the worker, the member)', async () => {
    const q = await asked();
    const got = await readers(q, { holder: as(holger.id), worker: as(holger.id), member: as(rupali.id) }, ['question', 'questionByCode', 'verifyQuestion']);
    for (const who of Object.values(got)) expect(who).toEqual({ question: true, questionByCode: true, verifyQuestion: true });
  });

  it('the worker itself, in a session under the holder it asked for, reads it before the handover', async () => {
    const q = await asked();
    for (const op of ['question', 'questionByCode', 'verifyQuestion']) expect(await asWorker(holger.id, (c) => OPS[op]!(c, q)), op).toBe(true);
  });

  it('an account merged after the ask: the holder\'s merged-into account, and the worker under it, read the question (the comparison goes through identitiesOf)', async () => {
    const q = await asked();
    await db.userMerge.create({ data: { sourceUserId: holger.id, targetUserId: mia.id, mergedBy: mia.id } });
    await giveWorkerTo(mia.id);
    for (const op of ['question', 'questionByCode', 'verifyQuestion']) {
      expect(await OPS[op]!(as(mia.id), q), `${op} as the merged-into account`).toBe(true);
      expect(await asWorker(mia.id, (c) => OPS[op]!(c, q)), `${op} as the worker under it`).toBe(true);
    }
  });

  for (const op of Object.keys(OPS)) {
    it(`${op}: after the handover the new holder and the worker under the new holder get the missing-question answer; the previous holder and the member still reach it`, async () => {
      const q = await asked();
      await giveWorkerTo(mia.id);
      const newHolder = as(mia.id);
      const previous = as(holger.id);
      const member = as(rupali.id);
      // The worker's session now belongs to the new holder.
      const workerUnderNew = (fn: (c: Context) => Promise<boolean>) => asWorker(mia.id, fn);
      expect(await OPS[op]!(newHolder, q)).toBe(false);
      expect(await workerUnderNew((c) => OPS[op]!(c, q))).toBe(false);
      // The previous holder still reaches it, as themselves (not as the worker: it no longer works for them).
      if (op !== 'answerQuestion') {
        expect(await OPS[op]!(previous, q)).toBe(true);
        expect(await OPS[op]!(member, q)).toBe(true);
      } else {
        expect(await OPS[op]!(previous, q)).toBe(true); // refused as not a decider, not as missing
        expect(await OPS[op]!(member, q)).toBe(true);
      }
    });
  }

  it('the refusal of the new holder is the answer of a question that does not exist (code and message)', async () => {
    const q = await asked();
    await giveWorkerTo(mia.id);
    const refusal = async (ref: string) => {
      try { await M.amendQuestion(null, { ref, input: { title: 'x' }, expectedRevision: 1, reason: 'r' }, as(mia.id)); } catch (e) { return { code: (e as GraphQLError).extensions.code, message: (e as GraphQLError).message }; }
      return null;
    };
    const missing = await refusal(generateId());
    expect(missing).toMatchObject({ code: 'QUESTION_NOT_FOUND' });
    expect((await refusal(q.id))?.code).toBe(missing!.code);
  });

  it('a question asked after the handover is read by the new holder and the worker under them, and not by the previous holder', async () => {
    await giveWorkerTo(mia.id);
    const later = await asWorker(mia.id, (c) => M.askQuestion(null, { logRef: logId, input: { title: 'And this?', yesno: true, recommendation: { key: 'yes', reason: 'r' }, private: true, assignee: rupali.id } }, c));
    const id = later.row.id as string;
    expect(await db.privateQuestionHolder.findUnique({ where: { nodeId: id } })).toMatchObject({ holderUserId: mia.id });
    expect((await Q.question(null, { ref: id }, as(mia.id))) != null).toBe(true);
    expect((await asWorker(mia.id, (c) => Q.question(null, { ref: id }, c))) != null).toBe(true);
    expect(await Q.question(null, { ref: id }, as(holger.id))).toBeNull();
  });

  it('when the worker goes back to the holder it had when it asked, the worker reads the earlier question again', async () => {
    const q = await asked();
    await giveWorkerTo(mia.id);
    expect(await asWorker(holger.id, (c) => OPS.question!(c, q))).toBe(false);
    await giveWorkerTo(holger.id);
    expect(await asWorker(holger.id, (c) => OPS.question!(c, q))).toBe(true);
  });

  it('a question with no stored holder (asked before the table) is closed to every holder and open to the member; nothing is back-filled', async () => {
    const q = await asked();
    await db.privateQuestionHolder.delete({ where: { nodeId: q.id } });
    expect(await OPS.question!(as(holger.id), q)).toBe(false);
    expect(await asWorker(holger.id, (c) => OPS.question!(c, q))).toBe(false);
    expect(await OPS.question!(as(rupali.id), q)).toBe(true);
    expect(await db.privateQuestionHolder.count()).toBe(0);
  });

  it('a person who asked directly is unchanged: they read their own question, and a worker of theirs does not', async () => {
    const direct = await M.askQuestion(null, { logRef: logId, input: { title: 'Direct?', yesno: true, recommendation: { key: 'yes', reason: 'r' }, private: true, assignee: rupali.id } }, as(holger.id));
    expect(await db.privateQuestionHolder.count({ where: { nodeId: direct.row.id } })).toBe(0);
    expect((await Q.question(null, { ref: direct.row.id }, as(holger.id))) != null).toBe(true);
    expect((await asWorker(holger.id, (c) => Q.question(null, { ref: direct.row.id }, c))) == null).toBe(true);
  });

  it('a previous holder who has left the App loses access like any member who has left', async () => {
    const q = await asked();
    await giveWorkerTo(mia.id);
    await db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } });
    expect(await OPS.question!(as(holger.id), q)).toBe(false);
  });

  it('every operation that judges the asker is in this file\'s table (a new one fails here until it is added)', () => {
    const src = readFileSync(join(__dirname, 'resolvers.questions.ts'), 'utf8').split('\n');
    const names = new Set<string>();
    let current = '';
    for (const line of src) {
      const m = /^  (\w+): async /.exec(line) ?? /^(?:export )?async function (\w+)/.exec(line);
      if (m) current = m[1]!;
      if (/resolveQuestionForCaller\(|mayReadPrivateQuestion\(|requirePrivateAsker\(/.test(line) && !/^\s*(\*|\/\/|async function|function)/.test(line) && current !== 'resolveQuestionForCaller' && current !== 'requirePrivateAsker') names.add(current);
    }
    const covered = new Set(['question', 'verifyQuestion', 'amendQuestion', 'withdrawQuestion', 'answerAct', 'questionTargetGate']);
    expect([...names].filter((n) => !covered.has(n))).toEqual([]);
    expect(Object.keys(OPS).sort()).toEqual(['amendQuestion', 'answerQuestion', 'question', 'questionByCode', 'verifyQuestion', 'withdrawQuestion']);
  });
});
