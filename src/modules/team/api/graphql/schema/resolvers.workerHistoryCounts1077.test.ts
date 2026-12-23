/**
 * #1077 A8 / hrn:node:hadronmemory.com:specs:cor:agt:020:02: the numbers a client shows before a rename (sessions, chat
 * messages, work records of one worker) come from the server, for whoever may read the App's workers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../../../platform/test/servedBootPrompt.js';

const M = resolvers.Mutation as any, Q = resolvers.Query as any;
let org: any, app: any, agent: any, admin: any, member: any, outsider: any, jonas: any, nova: any;
const ctx = (u = admin, extra: Partial<Context> = {}): Context => ({ db, userId: u.id, roles: ['READER'], ...extra, workerCredential: null });
const counts = (w = jonas, c = ctx()) => Q.workerHistoryCounts({}, { workerRef: w.id }, c);
const code = async (p: Promise<unknown>) => { try { await p; return 'RESOLVED'; } catch (e: any) { return e?.extensions?.code ?? e?.message; } };
const bind = (w: any) => M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: w.id, force: true } }, ctx());
const post = (s: any, body: string) => M.createTeamChatMessage({}, { appRef: app.id, sessionRef: s.id, body }, ctx());
const work = (s: any, n: number) =>
  M.recordTeamWork({}, { appRef: app.id, sessionRef: s.id, tool: 'github', kind: 'pr', ref: `acme/app#${n}`, action: 'opened' }, ctx());

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Counts', urn: `counts-${n}.example` } });
  const user = (i: number) => db.user.create({ data: { githubId: 91077100 + i, githubUsername: `counts-${n}-${i}`, roles: ['READER'] } });
  [admin, member, outsider] = await Promise.all([0, 1, 2].map(user));
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Backend', personaRole: 'backend-engineer' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}.');
  jonas = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Jonas' }, ctx());
  nova = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Nova' }, ctx());
});

describe('#1077 workerHistoryCounts', () => {
  it('a worker that did nothing has zeros', async () => {
    expect(await counts()).toEqual({ workerId: jonas.id, sessions: 0, chatMessages: 0, workRecords: 0 });
  });

  it('A8: counts this worker\'s sessions, messages and work records, and the same after a rename', async () => {
    const first = await bind(jonas);
    await post(first, 'one'); await post(first, 'two');
    const second = await bind(jonas);
    await post(second, 'three');
    await work(second, 1); await work(second, 2);
    const other = await bind(nova);
    await post(other, 'not his'); await work(other, 3);
    const expected = { workerId: jonas.id, sessions: 2, chatMessages: 3, workRecords: 2 };
    expect(await counts()).toEqual(expected);
    await M.renameWorker({}, { workerRef: jonas.id, name: 'Sam' }, ctx());
    expect(await counts()).toEqual(expected);
  });

  it('counts a message from before the author column, in this App only, and no deleted one', async () => {
    await post(await bind(jonas), 'old');
    const message = await db.node.findFirstOrThrow({ where: { nodeType: 'chat-message', createdByWorkerId: jonas.id } });
    await db.$executeRaw`UPDATE nodes SET created_by_worker_id = NULL WHERE id = ${message.id}`;
    expect((await counts()).chatMessages).toBe(1);
    const foreign = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:elsewhere`, name: 'Elsewhere', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await db.node.create({ data: { id: generateId(), memoryId: foreign.id, loc: 'fake', name: 'fake', nodeType: 'chat-message', data: { authorWorkerId: jonas.id } } });
    expect((await counts()).chatMessages).toBe(1);
    await db.node.update({ where: { id: message.id }, data: { deletedAt: new Date() } });
    expect((await counts()).chatMessages).toBe(0);
  });

  it('counts a work record of this App only', async () => {
    await work(await bind(jonas), 1);
    const record = await db.node.findFirstOrThrow({ where: { objectType: 'worklog', memory: { appId: app.id } } });
    const foreign = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:elsewhere`, name: 'Elsewhere', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await db.node.create({ data: { id: generateId(), memoryId: foreign.id, loc: 'fake', name: 'fake', objectType: 'worklog', properties: record.properties as never } });
    expect((await counts()).workRecords).toBe(1);
  });

  it('answers whoever may read the App\'s workers; to anyone else the worker does not exist', async () => {
    expect(await code(counts(jonas, ctx(member)))).toBe('RESOLVED');
    expect(await code(counts(jonas, ctx(outsider)))).toBe('WORKER_NOT_FOUND');
  });
});
