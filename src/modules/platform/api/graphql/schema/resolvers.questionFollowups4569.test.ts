/**
 * #4569 (Questions S3 follow-ups, the #4532 seats' P3s). Spec: cor:dmo:140:03 (answers and their limits),
 * cor:dmo:140:05 (who may act on a question), cor:dmo:140:09 (refusals are typed so a surface can explain them).
 *
 * 1. `viewerMayAnswer` reads the log, its deciders and the caller's write access once per LOG, not once per question,
 *    with the same answer per question; a database error still surfaces.
 * 2. Answer text and reason are trimmed once at input, so the identical-answer no-op ignores surrounding whitespace.
 * 3. The revision labels (answer, take-back, purge) are cut at a code point, never inside a surrogate pair.
 * 4. The amend and withdraw refusals on an answered question, and the not-a-person refusal, name their cause; codes unchanged.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { createDbWorkerAttribution } from '../../../test/workerAttribution.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { questionDataSchema, type AnswerEntry, type QuestionData } from '../../../lib/questions/codec.js';
import { questionName, renderQuestion, renderQuestionAbstract } from '../../../lib/questions/render.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ApolloServer } from '@apollo/server';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

let admin: { id: string };
let writer: { id: string };
let holger: { id: string };
let second: { id: string };
let platformAdmin: { id: string };
let memory: { id: string };

const as = (userId = admin.id, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra, workerCredential: null });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const D = (resolvers as unknown as { Question: Record<string, (v: any, a: unknown, ctx: Context) => any> }).Question;

const errorOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};

const createLog = (deciders: string[] = [holger.id], loc = 'questions') =>
  M.createQuestionLog(null, { memoryRef: memory.id, loc, defaultDeciders: deciders }, as());
const ask = (logRef: string, input: Record<string, unknown> = { title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } }) =>
  M.askQuestion(null, { logRef, input }, as(writer.id));
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
const dataOf = async (id: string) => questionDataSchema.parse((await rowOf(id)).data);
const answer = (id: string, input: Record<string, unknown>, revision: number, ctx = as(holger.id)) =>
  M.answerQuestion(null, { ref: id, input, expectedRevision: revision }, ctx);
const retract = (id: string, revision: number, extra: Record<string, unknown> = {}, ctx = as(holger.id)) =>
  M.retractQuestionAnswer(null, { ref: id, expectedRevision: revision, ...extra }, ctx);
const lastLabel = async (nodeId: string) =>
  (await db.nodeRevision.findFirstOrThrow({ where: { nodeId }, orderBy: { revNo: 'desc' } })).revLabel ?? '';
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Seed one standing answer straight into the stored question (holger's, as a person). */
async function seedAnswered(id: string): Promise<void> {
  const d = await dataOf(id);
  const entry: AnswerEntry = { kind: 'answer', key: 'yes', text: null, reason: null, by: holger.id, at: '2026-11-01T00:00:00.000Z', via: 'api' };
  const next: QuestionData = { ...d, answers: [entry], status: 'answered' };
  await db.node.update({ where: { id }, data: {
    name: questionName(next), abstract: renderQuestionAbstract(next), content: renderQuestion(next), data: next as never, revisionContentHash: 'refresh',
  } });
}

/** A Question view as the list and the doors hand it to the field resolvers. */
async function viewOf(id: string, state = 'OPEN') {
  const shown = await dataOf(id);
  return { row: await rowOf(id), shown, evaluation: { state, question: shown } };
}

/** `base`, with every model call and raw statement counted: the reads a resolver makes. */
function counted(base: typeof db) {
  const calls = { n: 0 };
  const wrapFn = (target: object, fn: unknown) => (typeof fn === 'function' ? (...a: unknown[]) => { calls.n++; return (fn as (...x: unknown[]) => unknown).apply(target, a); } : fn);
  const proxy = new Proxy(base, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key === 'string' && key.startsWith('$')) return wrapFn(target, value);
      if (value && typeof value === 'object') return new Proxy(value, { get: (m, k, r) => wrapFn(m, Reflect.get(m, k, r)) });
      return value;
    },
  });
  return { db: proxy as typeof db, calls };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Followups Org', urn: 'followups.example' } });
  admin = await db.user.create({ data: { githubUsername: 'fu-admin', handle: 'fu-admin', roles: [] } });
  writer = await db.user.create({ data: { githubUsername: 'fu-writer', handle: 'fu-writer', roles: [] } });
  holger = await db.user.create({ data: { githubUsername: 'fu-holger', handle: 'fu-holger', roles: [] } });
  second = await db.user.create({ data: { githubUsername: 'fu-second', handle: 'fu-second', roles: [] } });
  platformAdmin = await db.user.create({ data: { githubUsername: 'fu-platform', handle: 'fu-platform', roles: ['ADMIN'] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: holger.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: second.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: platformAdmin.id, role: 'CONTRIBUTOR' },
  ] });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as());
});

describe('#4569 item 1: viewerMayAnswer reads once per log, with the same answer per question', () => {
  it('a page of questions in one log costs the reads of one question, not one set per question', async () => {
    const log = await createLog();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await ask(log.row.id)).row.id);
    const views = await Promise.all(ids.map((id) => viewOf(id)));
    const one = counted(db);
    expect(await D.viewerMayAnswer(views[0], {}, as(holger.id, { db: one.db }))).toBe(true);
    const page = counted(db);
    const ctx = as(holger.id, { db: page.db });
    // The field resolvers of one page start in the same tick, as graphql-js completes a list.
    expect(await Promise.all(views.map((v) => D.viewerMayAnswer(v, {}, ctx)))).toEqual([true, true, true, true, true]);
    expect(one.calls.n).toBeGreaterThan(0);
    expect(page.calls.n).toBe(one.calls.n);
  });

  it('batched, each question keeps its own answer: a named decider, an unnamed one, a non-null WITHDRAWN, another log', async () => {
    const logA = await createLog([holger.id, second.id]);
    const logB = await createLog([holger.id, second.id], 'other-questions');
    const named = await ask(logA.row.id);
    const notNamed = await ask(logA.row.id, { title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, deciders: [second.id] });
    const withdrawn = await ask(logA.row.id);
    // Named by the question, but its log (same memory, another loc) no longer lists holger: only that log's reads say no.
    const offLog = await ask(logB.row.id);
    await M.setQuestionLogDeciders(null, { logRef: logB.row.id, defaultDeciders: [second.id], expectedRevision: (await rowOf(logB.row.id)).revSeq, reason: 'rotate' }, as());
    const views = [await viewOf(named.row.id), await viewOf(notNamed.row.id), await viewOf(withdrawn.row.id, 'WITHDRAWN'), await viewOf(offLog.row.id)];
    const ctx = as(holger.id);
    const oneByOne: boolean[] = [];
    for (const v of views) oneByOne.push(await D.viewerMayAnswer(v, {}, as(holger.id)));
    expect(oneByOne).toEqual([true, false, false, false]);
    expect(await Promise.all(views.map((v) => D.viewerMayAnswer(v, {}, ctx)))).toEqual(oneByOne);
    // Two callers in the same tick never share: the reads are keyed by the Context object.
    const asSecond = as(second.id);
    const mixed = await Promise.all(views.flatMap((v) => [D.viewerMayAnswer(v, {}, ctx), D.viewerMayAnswer(v, {}, asSecond)]));
    expect(mixed).toEqual([true, true, false, true, false, false, false, true]);
  }, 20_000); // two logs, four questions and a decider change: about 3-5 s alone on a loaded host

  it('through a real GraphQL execution, a list page looks its log up once, not once per row', async () => {
    const log = await createLog();
    for (let i = 0; i < 3; i++) await ask(log.row.id);
    const logLoc = (await rowOf(log.row.id)).loc;
    let logLookups = 0;
    const watched = new Proxy(db, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== 'node') return value;
        return new Proxy(value as object, {
          get(model, method, r) {
            const fn = Reflect.get(model, method, r);
            if (method !== 'findUnique' || typeof fn !== 'function') return fn;
            return (args: { where?: { loc_memoryId?: { loc?: string } } }) => {
              if (args?.where?.loc_memoryId?.loc === logLoc) logLookups++;
              return fn.call(model, args);
            };
          },
        });
      },
    });
    const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    try {
      const res = await server.executeOperation(
        { query: 'query($log: ID) { questions(logRef: $log) { items { viewerMayAnswer } } }', variables: { log: log.row.id } },
        { contextValue: as(holger.id, { db: watched as typeof db }) },
      );
      if (res.body.kind !== 'single') throw new Error('unexpected');
      expect(res.body.singleResult.errors).toBeUndefined();
      const items = (res.body.singleResult.data as { questions: { items: Array<{ viewerMayAnswer: boolean }> } }).questions.items;
      expect(items.map((i) => i.viewerMayAnswer)).toEqual([true, true, true]);
      expect(logLookups).toBe(1);
    } finally {
      await server.stop(); // executeOperation started it (Jane's blind P3 on #6639)
    }
  }, 20_000);

  it('two memories with a log at the same loc never share reads: write access in one does not answer for the other', async () => {
    const logA = await createLog();
    const qA = await ask(logA.row.id);
    // A second org and memory, with a log at the same loc naming holger, who then loses write access there.
    const org2 = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other.example' } });
    await db.orgMember.createMany({ data: [
      { organizationId: org2.id, userId: admin.id, role: 'ADMIN' },
      { organizationId: org2.id, userId: writer.id, role: 'CONTRIBUTOR' },
      { organizationId: org2.id, userId: holger.id, role: 'CONTRIBUTOR' },
    ] });
    const memory2 = await resolvers.Mutation.createMemory(null, { orgRef: org2.id, name: 'other-shared' }, as());
    const logB = await M.createQuestionLog(null, { memoryRef: memory2.id, loc: 'questions', defaultDeciders: [holger.id] }, as());
    const qB = await ask(logB.row.id);
    expect((await rowOf(logB.row.id)).loc).toBe((await rowOf(logA.row.id)).loc); // the same parent loc in both memories
    await db.orgMember.updateMany({ where: { organizationId: org2.id, userId: holger.id }, data: { deletedAt: new Date() } });
    const views = [await viewOf(qA.row.id), await viewOf(qB.row.id)];
    const alone = [await D.viewerMayAnswer(views[0], {}, as(holger.id)), await D.viewerMayAnswer(views[1], {}, as(holger.id))];
    expect(alone).toEqual([true, false]);
    const ctx = as(holger.id);
    expect(await Promise.all(views.map((v) => D.viewerMayAnswer(v, {}, ctx)))).toEqual(alone);
  }, 20_000);

  it('two deciders in the same tick, one without write access, each get their own write check (Colin\'s QA mutant on #6639)', async () => {
    const log = await createLog([holger.id, second.id]);
    const views = [await viewOf((await ask(log.row.id)).row.id), await viewOf((await ask(log.row.id)).row.id)];
    // second stays a decider on the log but loses write access to the memory; only the caller-bound check says no.
    await db.orgMember.updateMany({ where: { userId: second.id }, data: { deletedAt: new Date() } });
    expect([await D.viewerMayAnswer(views[0], {}, as(holger.id)), await D.viewerMayAnswer(views[0], {}, as(second.id))]).toEqual([true, false]);
    // Either caller may start the tick: a cache shared across Context objects would hand the later one the first one's reads.
    for (const writerFirst of [true, false]) {
      const withWrite = as(holger.id);
      const withoutWrite = as(second.id);
      const order = writerFirst ? [withWrite, withoutWrite] : [withoutWrite, withWrite];
      const got = await Promise.all(views.flatMap((v) => order.map((ctx) => D.viewerMayAnswer(v, {}, ctx))));
      expect(got).toEqual(writerFirst ? [true, false, true, false] : [false, true, false, true]);
    }
  }, 20_000);

  it('a later read in the same request reads the log again: nothing is kept past the tick', async () => {
    const log = await createLog([holger.id, second.id]);
    const q = await ask(log.row.id);
    const ctx = as(holger.id);
    expect(await D.viewerMayAnswer(await viewOf(q.row.id), {}, ctx)).toBe(true);
    await M.setQuestionLogDeciders(null, { logRef: log.row.id, defaultDeciders: [second.id], expectedRevision: (await rowOf(log.row.id)).revSeq, reason: 'rotate' }, as());
    expect(await D.viewerMayAnswer(await viewOf(q.row.id), {}, ctx)).toBe(false);
  });

  it('a database error surfaces from every batched row instead of reading as false', async () => {
    const log = await createLog();
    const views = [await viewOf((await ask(log.row.id)).row.id), await viewOf((await ask(log.row.id)).row.id)];
    const failing = new Proxy(db, {
      get(target, key, receiver) {
        if (key === 'node') return { findUnique: () => Promise.reject(new Error('database is down')) };
        return Reflect.get(target, key, receiver);
      },
    });
    const ctx = as(holger.id, { db: failing as typeof db });
    const results = await Promise.allSettled(views.map((v) => D.viewerMayAnswer(v, {}, ctx)));
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(results.map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual(['database is down', 'database is down']);
  });
});

describe('#4569 item 2: answer text and reason are trimmed once, at input', () => {
  it('stores the trimmed text and reason', async () => {
    const q = await ask((await createLog()).row.id);
    await answer(q.row.id, { optionKey: 'yes', text: '  go now \n', reason: '\tbecause  ' }, q.row.revSeq);
    expect((await dataOf(q.row.id)).answers[0]).toMatchObject({ text: 'go now', reason: 'because' });
  });

  it('the identical answer, differing only in surrounding whitespace, writes nothing', async () => {
    const q = await ask((await createLog()).row.id);
    await answer(q.row.id, { optionKey: 'yes', text: 'go' }, q.row.revSeq);
    const before = await rowOf(q.row.id);
    const view = await answer(q.row.id, { optionKey: 'yes', text: '  go\n' }, before.revSeq);
    expect(view.row.revSeq).toBe(before.revSeq);
    expect((await dataOf(q.row.id)).answers).toHaveLength(1);
  });

  it('a standing answer stored before the trim, with its whitespace, still matches its retry: no new entry', async () => {
    const q = await ask((await createLog()).row.id);
    const d = await dataOf(q.row.id);
    const legacy: AnswerEntry = { kind: 'answer', key: 'yes', text: '  go \n', reason: null, by: holger.id, at: '2026-11-01T00:00:00.000Z', via: 'api' };
    const next: QuestionData = { ...d, answers: [legacy], status: 'answered' };
    await db.node.update({ where: { id: q.row.id }, data: {
      name: questionName(next), abstract: renderQuestionAbstract(next), content: renderQuestion(next), data: next as never, revisionContentHash: 'refresh',
    } });
    const before = await rowOf(q.row.id);
    const view = await answer(q.row.id, { optionKey: 'yes', text: '  go \n' }, before.revSeq);
    expect(view.row.revSeq).toBe(before.revSeq);
    expect((await dataOf(q.row.id)).answers).toEqual([legacy]);
  });

  it('a take-back reason is trimmed the same way', async () => {
    const q = await ask((await createLog()).row.id);
    await answer(q.row.id, { optionKey: 'yes' }, q.row.revSeq);
    await retract(q.row.id, (await rowOf(q.row.id)).revSeq, { reason: '  misread it  ' });
    expect((await dataOf(q.row.id)).answers[1]).toMatchObject({ kind: 'retraction', reason: 'misread it' });
  });
});

describe('#4569 item 3: a revision label is never cut inside a surrogate pair', () => {
  const EMOJI = '\u{1F600}';
  // Each label is cut at 500 UTF-16 units; the reason puts the emoji's two units at 499 and 500.
  it('the answer label', async () => {
    const q = await ask((await createLog()).row.id);
    const prefix = 'answer yes: ';
    await answer(q.row.id, { optionKey: 'yes', reason: 'r'.repeat(499 - prefix.length) + EMOJI }, q.row.revSeq);
    const label = await lastLabel(q.row.id);
    expect(LONE_SURROGATE.test(label)).toBe(false);
    expect(label).toBe(prefix + 'r'.repeat(499 - prefix.length));
  });

  it('the take-back label', async () => {
    const q = await ask((await createLog()).row.id);
    await answer(q.row.id, { optionKey: 'yes' }, q.row.revSeq);
    const prefix = 'take back answer: ';
    await retract(q.row.id, (await rowOf(q.row.id)).revSeq, { reason: 'r'.repeat(499 - prefix.length) + EMOJI });
    const label = await lastLabel(q.row.id);
    expect(LONE_SURROGATE.test(label)).toBe(false);
    expect(label).toBe(prefix + 'r'.repeat(499 - prefix.length));
  });

  it('the purge label on the log', async () => {
    const log = await createLog();
    const q = await ask(log.row.id);
    const prefix = `purge ${(await dataOf(q.row.id)).code}: `;
    await M.purgeUnansweredQuestion(null, { ref: q.row.id, reason: 'r'.repeat(499 - prefix.length) + EMOJI }, as(platformAdmin.id, { roles: ['ADMIN'] }));
    const label = await lastLabel(log.row.id);
    expect(LONE_SURROGATE.test(label)).toBe(false);
    expect(label).toBe(prefix + 'r'.repeat(499 - prefix.length));
  });
});

describe('#4569 item 4: refusals name their cause; the codes are unchanged', () => {
  const asWorker = <T>(fn: () => Promise<T>) => runAsActor({ workerId: 'worker-bot', agentId: null, userId: holger.id }, fn);

  it('the not-a-person refusal speaks to every decider act, not only answering', async () => {
    const q = await ask((await createLog()).row.id);
    await createDbWorkerAttribution(db, holger.id, 'worker-bot');
    const e = await errorOf(asWorker(() => answer(q.row.id, { optionKey: 'yes' }, q.row.revSeq)));
    expect(e.extensions.code).toBe('QUESTION_NOT_DECIDER');
    expect(e.message).toBe('Only a person acting as themselves can act as a decider: not a worker or agent session, an App key or a run. Sign in as yourself, in a session bound to no worker.');
    const key = await errorOf(answer(q.row.id, { optionKey: 'yes' }, q.row.revSeq, as(holger.id, { appKeyId: generateId(), appId: generateId() } as never)));
    expect([key.extensions.code, key.message]).toEqual(['QUESTION_NOT_DECIDER', e.message]);
  });

  it('on an answered question, amend and withdraw say whether the caller is not a decider or not acting as a person', async () => {
    const q = await ask((await createLog()).row.id);
    await seedAnswered(q.row.id);
    const r = (await rowOf(q.row.id)).revSeq;
    await createDbWorkerAttribution(db, holger.id, 'worker-bot');
    const amend = (ctx: Context) => M.amendQuestion(null, { ref: q.row.id, input: { priority: 'HIGH' }, expectedRevision: r, reason: 'x' }, ctx);
    const withdraw = (ctx: Context) => M.withdrawQuestion(null, { ref: q.row.id, reason: 'x', expectedRevision: r }, ctx);
    const code = (await dataOf(q.row.id)).code;

    const amendWorker = await errorOf(asWorker(() => amend(as(holger.id))));
    const amendStranger = await errorOf(amend(as(writer.id)));
    expect([amendWorker.extensions.code, amendStranger.extensions.code]).toEqual(['QUESTION_NOT_DECIDER', 'QUESTION_NOT_DECIDER']);
    expect(amendStranger.message).toBe(`${code} has an answer, so only one of its deciders may amend it.`);
    expect(amendWorker.message).toBe(`${code} has an answer, so only one of its deciders may amend it, acting as themselves: not a worker or agent session, an App key or a run.`);

    const withdrawWorker = await errorOf(asWorker(() => withdraw(as(holger.id))));
    const withdrawStranger = await errorOf(withdraw(as(writer.id)));
    expect([withdrawWorker.extensions.code, withdrawStranger.extensions.code]).toEqual(['QUESTION_NOT_DECIDER', 'QUESTION_NOT_DECIDER']);
    expect(withdrawStranger.message).toBe(`${code} has an answer, so only one of its deciders may withdraw it.`);
    expect(withdrawWorker.message).toBe(`${code} has an answer, so only one of its deciders may withdraw it, acting as themselves: not a worker or agent session, an App key or a run.`);
    expect((await dataOf(q.row.id)).status).toBe('answered');
  });
});
