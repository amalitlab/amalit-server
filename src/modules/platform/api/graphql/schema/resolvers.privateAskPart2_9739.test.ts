/**
 * #9739 part 2 (the gate's answers (a)-(d), issue comment 8254311076):
 * (a) a private log shows the member alone as its default deciders; the answer check is unchanged.
 * (b) the `private` descriptions say who reads a private question when a worker asks.
 * (c) `Question.private` reads each memory once per request, not once per question; the ask tool refuses an argument it does not
 *     declare, with nothing written, and its answer always says Private: yes or Private: no.
 * (d) the asker's usage read naming the member's memory is MEMORY_NOT_FOUND (no change: the pin only).
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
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
const W1 = 'worker-9739-part2';

const as = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const F = questionFieldResolvers.Question as unknown as Record<string, (v: unknown, a: unknown, c: Context) => Promise<unknown> | unknown>;
const L = questionFieldResolvers.QuestionLog as unknown as Record<string, (v: unknown, a: unknown, c: Context) => Promise<unknown> | unknown>;
const asWorker = <T>(fn: (c: Context) => Promise<T>): Promise<T> => runAsActor({ workerId: W1, agentId: null, userId: holger.id }, () => fn(as(holger.id)));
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
  const shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(manager.id));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...[holger, rupali, mia].map((u) => ({ appId, userId: u.id, role: 'member' })),
    { appId, userId: manager.id, role: 'owner' },
  ] });
  logId = (await M.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, as(manager.id))).row.id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: W1, appId, agentId, name: W1, slug: W1, heldByUserId: holger.id } });
});

describe('#9739 (a) a private log shows the member alone as its default deciders', () => {
  it('an App with a list the member is not on: the private log returns the member alone; the shared log keeps the App\'s list', async () => {
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately() }, c));
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' }, select: { id: true } });
    const view = await Q.questionLog(null, { ref: privateLog.id }, as(rupali.id));
    expect(await L.defaultDeciderIds(view, {}, as(rupali.id))).toEqual([rupali.id]);
    expect(((await L.defaultDeciders(view, {}, as(rupali.id))) as Array<{ id: string }>).map((d) => d.id)).toEqual([rupali.id]);
    // Control: the App's shared log still shows the App's list.
    const sharedView = await Q.questionLog(null, { ref: logId }, as(rupali.id));
    expect(await L.defaultDeciderIds(sharedView, {}, as(rupali.id))).toEqual([holger.id]);
  });

  it('the place decides, not the owner: a log in a member\'s personal memory that is not her holding is no private log', async () => {
    const own = await db.memory.create({ data: { id: generateId(), name: 'Mia notes', urn: 'team9739b.example:mia-notes', class: 'personal', userId: mia.id, appId, userMemoryOfAgentId: agentId, organizationId: orgId, appMemberHolding: false } });
    // A log is made only where the App's list can decide; the list then goes back to Holger, who is no owner of this memory.
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [mia.id] } });
    const ownLog = (await M.createQuestionLog(null, { memoryRef: own.id, loc: 'questions', name: 'Mine' }, as(mia.id))).row.id;
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id] } });
    // `private` reads only the memory the question sits in (no ask here: the App's list cannot decide in Mia's own memory).
    expect(await F.private({ row: { memoryId: own.id } }, {}, as(mia.id))).toBe(false);
    expect(await L.defaultDeciderIds(await Q.questionLog(null, { ref: ownLog }, as(mia.id)), {}, as(mia.id))).toEqual([holger.id]);
  });

  it('the answer check is unchanged: an authorizing private question asked of a member on the App\'s list is decided by her', async () => {
    // The member is on the App's list (the only way an authorizing private question is addressable); she decides it.
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id, rupali.id] } });
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately({ authorizes: true }) }, c));
    expect(await codeOf(M.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: q.row.revSeq }, as(rupali.id)))).toBe('NO_ERROR');
  });

  it('the answer check is unchanged: off the App\'s list, the member is still no decider of an authorizing question, though the log shows her', async () => {
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id, rupali.id] } });
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately({ authorizes: true }) }, c));
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id] } });
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: q.row.memoryId, role: 'question.log' }, select: { id: true } });
    expect(await L.defaultDeciderIds(await Q.questionLog(null, { ref: privateLog.id }, as(rupali.id)), {}, as(rupali.id))).toEqual([rupali.id]);
    expect(await codeOf(M.answerQuestion(null, { ref: q.row.id, input: { optionKey: 'yes' }, expectedRevision: q.row.revSeq }, as(rupali.id)))).toBe('QUESTION_NOT_DECIDER');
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
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately() }, c));
    const read = async (userId: string) => (await codeOf(Q.question(null, { ref: q.row.id }, as(userId)).then((v) => { if (!v) throw new Error('NOT_FOUND'); })));
    expect(await read(holger.id)).toBe('NO_ERROR');
    expect(await read(mia.id)).not.toBe('NO_ERROR');
    await db.worker.update({ where: { id: W1 }, data: { heldByUserId: mia.id } });
    expect(await read(mia.id)).not.toBe('NO_ERROR');
    expect(await read(holger.id)).toBe('NO_ERROR');
  });
});

describe('#9739 (c) Question.private reads each memory once per request', () => {
  it('a page of private and shared questions: one memory read per memory, and a new request reads again', async () => {
    const qs = [];
    for (let i = 0; i < 3; i += 1) qs.push(await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately({ title: `private ${i}` }) }, c)));
    for (let i = 0; i < 3; i += 1) qs.push(await M.askQuestion(null, { logRef: logId, input: simple({ title: `shared ${i}` }) }, as(mia.id)));
    let reads = 0;
    const counting = new Proxy(db, { get: (t, p) => p === 'memory' ? new Proxy(t.memory, { get: (m, k) => {
      if (k === 'findUnique') reads += 1;
      const v = (m as unknown as Record<string | symbol, unknown>)[k];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(m) : v;
    } }) : (t as unknown as Record<string | symbol, unknown>)[p] });
    const request = { ...as(holger.id), db: counting } as Context;
    const flags = await Promise.all(qs.map((q) => F.private(q, {}, request)));
    expect(flags).toEqual([true, true, true, false, false, false]);
    expect(reads).toBe(2);
    const next = { ...request } as Context;
    await Promise.all(qs.map((q) => F.private(q, {}, next)));
    expect(reads).toBe(4);
    // A private log's shown deciders, both fields, in the same request: the memory was read already.
    const privateLog = await db.node.findFirstOrThrow({ where: { memoryId: qs[0].row.memoryId, role: 'question.log' }, select: { id: true } });
    const view = await Q.questionLog(null, { ref: privateLog.id }, as(rupali.id));
    const before = reads;
    expect(await L.defaultDeciderIds(view, {}, next)).toEqual([rupali.id]);
    expect(((await L.defaultDeciders(view, {}, next)) as Array<{ id: string }>).map((d) => d.id)).toEqual([rupali.id]);
    expect(reads).toBe(before);
  });

  it('a failed read is not kept: the next ask in the same request reads again', async () => {
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately() }, c));
    let fail = true;
    const flaky = new Proxy(db, { get: (t, p) => p === 'memory' ? new Proxy(t.memory, { get: (m, k) => {
      if (k === 'findUnique' && fail) return () => { fail = false; return Promise.reject(new Error('one-shot fault')); };
      const v = (m as unknown as Record<string | symbol, unknown>)[k];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(m) : v;
    } }) : (t as unknown as Record<string | symbol, unknown>)[p] });
    const request = { ...as(holger.id), db: flaky } as Context;
    await expect(F.private(q, {}, request)).rejects.toThrow('one-shot fault');
    expect(await F.private(q, {}, request)).toBe(true);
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
    const q = await asWorker((c) => M.askQuestion(null, { logRef: logId, input: privately() }, c));
    const memoryRef = q.row.memoryId;
    // usageEvents refuses with a plain Error whose message starts with the code (as it does for any memory the caller cannot read).
    expect(await codeOf(asWorker((c) => Q.usageEvents(null, { memoryRef, limit: 10 }, c)))).toMatch(/^MEMORY_NOT_FOUND\b/);
    expect(await codeOf(Q.usageEvents(null, { memoryRef, limit: 10 }, as(holger.id)))).toMatch(/^MEMORY_NOT_FOUND\b/);
    expect(await codeOf(Q.usageEvents(null, { memoryRef, limit: 10 }, as(rupali.id)))).toBe('NO_ERROR');
  });
});
