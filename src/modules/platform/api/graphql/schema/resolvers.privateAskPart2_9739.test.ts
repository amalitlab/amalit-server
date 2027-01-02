/**
 * #9739 part 2 (the gate's answers (a)-(d), issue comment 8254311076):
 * (a) a private log shows the member alone as its default deciders; the answer check is unchanged.
 * (b) the `private` descriptions say who reads a private question when a worker asks.
 * (c) `Question.private` reads each memory once per request, not once per question; the ask tool refuses an argument it does not
 *     declare, with nothing written, and its answer always says Private: yes or Private: no.
 * (d) the asker's usage read naming the member's memory is MEMORY_NOT_FOUND (no change: the pin only).
 * #9933 (follow-ups of #9825): the cache lifetime pins (GraphQL frame, MCP, a swapped or copied transaction context), `watchMemoryReads` for the
 *     fault injection and the read counts, and the helpers named in full.
 */
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readGraphqlAdmissionConfig } from '../../../../../composition/api/graphql/admission.js';
import { DEFAULT_URN_TEXT_BUDGET } from '../../../../../shared/lib/urnTextBudget.js';
import { mountRequestFrame } from '../../../../../composition/frame/requestFrame.js';
import { mountGraphqlEndpoint } from '../../../../../composition/frame/graphqlEndpoint.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { type AuthContext } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServerInstance, createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { questionFieldResolvers } from './resolvers.questions.js';

let holger: { id: string };
let rupali: { id: string };
let mia: { id: string };
let orgId: string;
let appId: string;
let agentId: string;
let logId: string;
const WORKER_ID = 'worker-9739-part2';

const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null });
const mutation = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const query = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const questionField = questionFieldResolvers.Question as unknown as Record<string, (v: unknown, a: unknown, c: Context) => Promise<unknown> | unknown>;
const logField = questionFieldResolvers.QuestionLog as unknown as Record<string, (v: unknown, a: unknown, c: Context) => Promise<unknown> | unknown>;
const asWorker = <T>(fn: (c: Context) => Promise<T>): Promise<T> => runAsActor({ workerId: WORKER_ID, agentId: null, userId: holger.id }, () => fn(asUser(holger.id)));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'May I run the migration on your box?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });
const privately = (extra: Record<string, unknown> = {}) => simple({ private: true, assignee: rupali.id, ...extra });
const holdingOf = (userId: string) => db.memory.findFirst({ where: { appId, userId, appMemberHolding: true, deletedAt: null } });
const questionCount = () => db.node.count({ where: { role: 'question', deletedAt: null } });

const authOf = (userId: string) => ({ userId, roles: ['READER'], clientId: `user:${userId}`, organizationId: orgId }) as AuthContext;
const mcp = (userId: string) => createTestableMcpServer(authOf(userId), { sessionId: `q-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const toolCode = (text: string) => /^\[([a-z_]+)\]/.exec(text)?.[1] ?? 'NO_ERROR';
/** Through a real MCP client, so the SDK parses the arguments as it does on the wire (`callToolText` calls the handler directly). */
async function overTheWire(userId: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const instance = createMcpServerInstance(authOf(userId) as never, () => undefined, null);
  const client = new Client({ name: 't9739', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await instance.connect(remote);
  await client.connect(local);
  try {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') };
  } catch (e) {
    return { isError: true, text: (e as Error).message };
  } finally { await client.close(); await instance.close(); }
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Team Org', urn: 'team9739b.example' } });
  orgId = org.id;
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 973950 + n, githubUsername: `r-${name}`, handle: `r-${name}` } });
  holger = await mk(1, 'holger'); rupali = await mk(2, 'rupali'); mia = await mk(3, 'mia');
  const manager = await mk(4, 'manager');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: manager.id, role: 'ADMIN' },
    ...[holger, rupali, mia].map((u) => ({ organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' as const })),
  ] });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team agent', urn: 'team9739b.example:agent' } });
  agentId = agent.id;
  // The App's list is Holger alone: Rupali, the member asked privately, is not on it.
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'team9739b.example:team', questionDefaultDeciders: [holger.id], mainAgentId: agent.id } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  const shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, asUser(manager.id));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...[holger, rupali, mia].map((u) => ({ appId, userId: u.id, role: 'member' })),
    { appId, userId: manager.id, role: 'owner' },
  ] });
  logId = (await mutation.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, asUser(manager.id))).row.id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: WORKER_ID, appId, agentId, name: WORKER_ID, slug: WORKER_ID, heldByUserId: holger.id } });
});

describe('#9739 (a) a private log shows the member alone as its default deciders', () => {
  it('an App with a list the member is not on: the private log returns the member alone; the shared log keeps the App\'s list', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' }, select: { id: true } });
    const view = await query.questionLog(null, { ref: privateLog.id }, asUser(rupali.id));
    expect(await logField.defaultDeciderIds(view, {}, asUser(rupali.id))).toEqual([rupali.id]);
    expect(((await logField.defaultDeciders(view, {}, asUser(rupali.id))) as Array<{ id: string }>).map((d) => d.id)).toEqual([rupali.id]);
    // Control: the App's shared log still shows the App's list.
    const sharedView = await query.questionLog(null, { ref: logId }, asUser(rupali.id));
    expect(await logField.defaultDeciderIds(sharedView, {}, asUser(rupali.id))).toEqual([holger.id]);
  });

  it('the place decides, not the owner: a log in a member\'s personal memory that is not her holding is no private log', async () => {
    const own = await db.memory.create({ data: { id: generateId(), name: 'Mia notes', urn: 'team9739b.example:mia-notes', class: 'personal', userId: mia.id, appId, userMemoryOfAgentId: agentId, organizationId: orgId, appMemberHolding: false } });
    // A log is made only where the App's list can decide; the list then goes back to Holger, who is no owner of this memory.
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [mia.id] } });
    const ownLog = (await mutation.createQuestionLog(null, { memoryRef: own.id, loc: 'questions', name: 'Mine' }, asUser(mia.id))).row.id;
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id] } });
    // `private` reads only the memory the question sits in (no ask here: the App's list cannot decide in Mia's own memory).
    expect(await questionField.private({ row: { memoryId: own.id } }, {}, asUser(mia.id))).toBe(false);
    expect(await logField.defaultDeciderIds(await query.questionLog(null, { ref: ownLog }, asUser(mia.id)), {}, asUser(mia.id))).toEqual([holger.id]);
  });

  it('the answer check is unchanged: an authorizing private question asked of a member on the App\'s list is decided by her', async () => {
    // The member is on the App's list (the only way an authorizing private question is addressable); she decides it.
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id, rupali.id] } });
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately({ authorizes: true }) }, c));
    expect(await codeOf(mutation.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: q.row.revSeq }, asUser(rupali.id)))).toBe('NO_ERROR');
  });

  it('the answer check is unchanged: off the App\'s list, the member is still no decider of an authorizing question, though the log shows her', async () => {
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id, rupali.id] } });
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately({ authorizes: true }) }, c));
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id] } });
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' }, select: { id: true } });
    expect(await logField.defaultDeciderIds(await query.questionLog(null, { ref: privateLog.id }, asUser(rupali.id)), {}, asUser(rupali.id))).toEqual([rupali.id]);
    expect(await codeOf(mutation.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: q.row.revSeq }, asUser(rupali.id)))).toBe('QUESTION_NOT_DECIDER');
  });
});

describe('#9739 (b) the private descriptions say who reads a worker\'s private question', () => {
  const TEXT = 'Only that member and the asker read it. When a worker asks, the asker is that worker and the person it works for at that moment. If the worker later gets a new holder, the new holder can\'t read it.';
  it('the ask tool and AskQuestionInput carry the gate\'s text; Question.private and the Private line say it in short form', () => {
    const tool = readFileSync(new URL('../../../mcp/questionTools.ts', import.meta.url), 'utf8');
    const sdl = readFileSync(new URL('../../../../../composition/api/graphql/schema/typeDefs.ts', import.meta.url), 'utf8');
    expect(tool).toContain(TEXT.replace(/'/g, '\\\''));
    expect(sdl).toContain(TEXT);
    expect(tool).not.toContain('only they and you read it');
    expect(tool).toMatch(/Private: yes \([^)]*new holder does not read[^)]*\)/);
    expect(sdl).toMatch(/Only the member and the asker read it[^"]*new holder does not read[^"]*"\n\s+private: Boolean!/);
  });

  it('what the text promises: after the worker gets a new holder, the new holder does not read the question the worker asked before, and the previous holder still does', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const read = async (userId: string) => (await codeOf(query.question(null, { ref: q.row.id }, asUser(userId)).then((v) => { if (!v) throw new Error('NOT_FOUND'); })));
    expect(await read(holger.id)).toBe('NO_ERROR');
    expect(await read(mia.id)).not.toBe('NO_ERROR');
    await db.worker.update({ where: { id: WORKER_ID }, data: { heldByUserId: mia.id } });
    expect(await read(mia.id)).not.toBe('NO_ERROR');
    expect(await read(holger.id)).toBe('NO_ERROR');
  });
});

/** Every read method of a model's delegate (raw SQL is not one): a change of the read path (findFirst for findUnique, a count, a groupBy) is still seen by the helper below. */
const MEMORY_READ_METHODS = ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy'] as const;
/**
 * A client that sees every read of `memory` made through the delegate's read methods above, `groupBy` included (#9933, #10019); a raw query
 * (`$queryRaw`) does not go through the delegate and is not seen: `reads()` counts them, and `failFirst` rejects the first one once.
 * Each test that leans on it asserts `reads() > 0` (or `faults() === 1`), so a read path the helper cannot see fails the test instead of
 * passing on a count of nothing.
 */
function watchMemoryReads(target: typeof db, options: { failFirst?: boolean } = {}) {
  let reads = 0;
  let faults = 0;
  let pending = options.failFirst === true;
  const watched = new Proxy(target, { get: (t, p) => p === 'memory' ? new Proxy(t.memory, { get: (m, k) => {
    const v = (m as unknown as Record<string | symbol, unknown>)[k];
    if (typeof v !== 'function') return v;
    if (!(MEMORY_READ_METHODS as readonly (string | symbol)[]).includes(k)) return (v as (...a: unknown[]) => unknown).bind(m);
    return (...args: unknown[]) => {
      reads += 1;
      if (pending) { pending = false; faults += 1; return Promise.reject(new Error('one-shot fault')); }
      return (v as (...a: unknown[]) => unknown).apply(m, args);
    };
  } }) : (t as unknown as Record<string | symbol, unknown>)[p] });
  return { db: watched as typeof db, reads: () => reads, faults: () => faults };
}

describe('watchMemoryReads sees each read method of the memory delegate (#10019)', () => {
  // `groupBy` is a read of the delegate like `count` and `aggregate`: a read path that switched to it must be counted, and must take the one-shot fault.
  it.each(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy'] as const)('counts a %s read', async (method) => {
    const watch = watchMemoryReads(db);
    const call = (watch.db.memory as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
    await call.call(watch.db.memory, method === 'aggregate' ? { _count: true } : method === 'groupBy' ? { by: ['id'] } : method === 'count' ? {} : { where: { id: '00000000-0000-0000-0000-000000000000' } }).catch(() => undefined);
    expect(watch.reads()).toBe(1);
  });

  it('a groupBy read takes the one-shot fault of failFirst, and the next one does not', async () => {
    const watch = watchMemoryReads(db, { failFirst: true });
    await expect(watch.db.memory.groupBy({ by: ['id'] })).rejects.toThrow('one-shot fault');
    await expect(watch.db.memory.groupBy({ by: ['id'] })).resolves.toBeDefined();
    expect(watch.reads()).toBe(2);
    expect(watch.faults()).toBe(1);
  });
});

describe('#9739 (c) Question.private reads each memory once per request', () => {
  it('a page of private and shared questions: one memory read per memory, and a new request reads again', async () => {
    const qs = [];
    for (let i = 0; i < 3; i += 1) qs.push(await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately({ title: `private ${i}` }) }, c)));
    for (let i = 0; i < 3; i += 1) qs.push(await mutation.askQuestion(null, { logRef: logId, input: simple({ title: `shared ${i}` }) }, asUser(mia.id)));
    const watch = watchMemoryReads(db);
    const request = { ...asUser(holger.id), db: watch.db } as Context;
    const flags = await Promise.all(qs.map((q) => questionField.private(q, {}, request)));
    expect(flags).toEqual([true, true, true, false, false, false]);
    expect(watch.reads()).toBe(2);
    const next = { ...request } as Context;
    await Promise.all(qs.map((q) => questionField.private(q, {}, next)));
    expect(watch.reads()).toBe(4);
    // A private log's shown deciders, both fields, in the same request: the memory was read already.
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: qs[0].row.memoryId, role: 'question.log' }, select: { id: true } });
    const view = await query.questionLog(null, { ref: privateLog.id }, asUser(rupali.id));
    const before = watch.reads();
    expect(await logField.defaultDeciderIds(view, {}, next)).toEqual([rupali.id]);
    expect(((await logField.defaultDeciders(view, {}, next)) as Array<{ id: string }>).map((d) => d.id)).toEqual([rupali.id]);
    expect(watch.reads()).toBe(before);
  });

  it('a failed read is not kept: the next ask in the same request reads again', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const watch = watchMemoryReads(db, { failFirst: true });
    const request = { ...asUser(holger.id), db: watch.db } as Context;
    await expect(questionField.private(q, {}, request)).rejects.toThrow('one-shot fault');
    expect(watch.faults()).toBe(1);
    expect(await questionField.private(q, {}, request)).toBe(true);
    expect(watch.reads()).toBe(2);
  });
});

describe('#9933 the cache lives as long as one request context, and no longer (#9739 (c) follow-up)', () => {
  it('two GraphQL requests through the real endpoint frame get two contexts, so no entry is shared', async () => {
    const seen: object[] = [];
    const app = express();
    mountRequestFrame(app, { modules: [] });
    await mountGraphqlEndpoint(app, '/graphql', {
      typeDefs: 'type Query { ping: Boolean }',
      resolvers: { Query: { ping: (_: unknown, __: unknown, ctx: object) => { seen.push(ctx); return true; } } },
    }, { admission: readGraphqlAdmissionConfig({}), urnTextBudget: DEFAULT_URN_TEXT_BUDGET, plugins: () => [], sessionStep: { bind: async () => {}, isRefusal: (_e): _e is GraphQLError => false } });
    const server: Server = await new Promise((done) => { const s = app.listen(0, () => done(s)); });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
      for (let i = 0; i < 2; i += 1) await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ ping }' }) });
    } finally { await new Promise((done) => server.close(() => done(undefined))); }
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('two MCP calls on one connection read the memory each: the second call does not reuse the first\'s answer', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    // The connection is the real one: a spy on the shared client counts the member lookup (the read that selects appMemberHolding) of that memory, by any method.
    const spies = MEMORY_READ_METHODS.map((m) => vi.spyOn(db.memory, m as 'findUnique'));
    const readsOfMemory = () => spies.reduce((n, spy) => n + spy.mock.calls.filter(([arg]) => { const text = JSON.stringify(arg ?? {}); return text.includes(q.row.memoryId) && text.includes('appMemberHolding'); }).length, 0);
    try {
      const client = new Client({ name: 't9933', version: '1' });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      const server = createMcpServerInstance(authOf(holger.id) as never, () => undefined, null);
      await server.connect(remote);
      await client.connect(local);
      const get = () => client.callTool({ name: 'amalit_get_question', arguments: { ref: q.row.id } }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
      const first = await get();
      const afterFirst = readsOfMemory();
      expect(first.isError ?? false).toBe(false);
      expect(first.content[0].text).toMatch(/^Private: yes /m);
      expect(afterFirst).toBeGreaterThan(0);
      await get();
      expect(readsOfMemory()).toBeGreaterThan(afterFirst);
      await client.close(); await server.close();
    } finally { spies.forEach((spy) => spy.mockRestore()); }
  });

  it('a context whose db is swapped for a transaction\'s reads again, and the answer read there is not reused once the request\'s own db is back', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const request = asUser(holger.id);
    const outer = watchMemoryReads(db);
    const inTx = watchMemoryReads(db);
    request.db = outer.db;
    expect(await questionField.private(q, {}, request)).toBe(true);
    expect(outer.reads()).toBe(1);
    request.db = inTx.db;
    expect(await questionField.private(q, {}, request)).toBe(true);
    expect(inTx.reads()).toBe(1);
    request.db = outer.db;
    expect(await questionField.private(q, {}, request)).toBe(true);
    expect(outer.reads()).toBe(2);
  });

  it('a copy of the context for a transaction has an entry of its own: the request\'s answer is neither read by it nor replaced', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const outer = watchMemoryReads(db);
    const inTx = watchMemoryReads(db);
    const request = { ...asUser(holger.id), db: outer.db } as Context;
    expect(await questionField.private(q, {}, request)).toBe(true);
    const copy = { ...request, db: inTx.db } as Context;
    expect(await questionField.private(q, {}, copy)).toBe(true);
    expect(inTx.reads()).toBe(1);
    expect(await questionField.private(q, {}, request)).toBe(true);
    expect(outer.reads()).toBe(1);
  });
});

describe('#9739 (c) amalit_ask_question refuses an argument it does not declare, and always says whether it is private', () => {
  it('privat: true is refused, and no question exists', async () => {
    const got = await overTheWire(mia.id, 'amalit_ask_question', { logRef: logId, ...simple(), assignee: rupali.id, privat: true });
    expect(got.isError).toBe(true);
    expect(got.text).toMatch(/privat\b/);
    expect(got.text).toMatch(/unrecogni[sz]ed/i);
    expect(await questionCount()).toBe(0);
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('under its former name hadron_ask_question too: privat: true is refused, and no question exists', async () => { // rename:keep
    const got = await overTheWire(mia.id, 'hadron_ask_question', { logRef: logId, ...simple(), assignee: rupali.id, privat: true }); // rename:keep
    expect(got.isError).toBe(true);
    expect(got.text).toMatch(/privat\b/);
    expect(await questionCount()).toBe(0);
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('control: the same ask without the misspelt argument is accepted over the wire', async () => {
    const got = await overTheWire(mia.id, 'amalit_ask_question', { logRef: logId, ...simple(), assignee: rupali.id, private: true });
    expect(got.isError, got.text).toBe(false);
    expect(await questionCount()).toBe(1);
  });

  it('a shared ask says Private: no; a private one says Private: yes', async () => {
    const shared = await mcp(mia.id).callToolText('amalit_ask_question', { logRef: logId, ...simple() });
    expect(toolCode(shared), shared).toBe('NO_ERROR');
    expect(shared).toMatch(/^Private: no$/m);
    const mine = await mcp(mia.id).callToolText('amalit_ask_question', { logRef: logId, ...simple({ title: 'again' }), assignee: rupali.id, private: true });
    expect(toolCode(mine), mine).toBe('NO_ERROR');
    expect(mine).toMatch(/^Private: yes /m);
  });
});

describe('#9739 (d) the asker\'s usage read naming the member\'s memory', () => {
  it('is MEMORY_NOT_FOUND for the asker; the member reads it', async () => {
    const q = await asWorker((c) => mutation.askQuestion(null, { logRef: logId, input: privately() }, c));
    const memoryRef = q.row.memoryId;
    // usageEvents refuses with a plain Error whose message starts with the code (as it does for any memory the caller cannot read).
    expect(await codeOf(asWorker((c) => query.usageEvents(null, { memoryRef, limit: 10 }, c)))).toMatch(/^MEMORY_NOT_FOUND\b/);
    expect(await codeOf(query.usageEvents(null, { memoryRef, limit: 10 }, asUser(holger.id)))).toMatch(/^MEMORY_NOT_FOUND\b/);
    expect(await codeOf(query.usageEvents(null, { memoryRef, limit: 10 }, asUser(rupali.id)))).toBe('NO_ERROR');
  });
});
