/**
 * #8856: a schedule's and a webhook's stored `eventData` may not carry a top-level key starting `__` when it is written:
 * the same RUN_INPUT_KEY_RESERVED refusal a manual run's input gets (resolvers.runInputKeys.test.ts), naming the path and
 * never a value, after the App-admin gate and before any write. The writing doors are createAgentSchedule,
 * updateAgentSchedule and createAgentWebhook (a webhook has no update door; rotate and delete do not write eventData).
 *
 * What stays: a row stored before this change keeps firing as it does (no sweep, no refusal when it fires); an update that
 * leaves eventData out is not judged; a plain key and a nested `__` key are stored; the server's own `__aiConfigName`
 * still comes from the schedule's `aiConfigName`; `__proto__` keeps JSON_KEY_RESERVED, judged first; a caller the admin
 * gate refuses keeps that answer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { schedulerTick } from '../../../jobs/scheduler.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE8856';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;

let orgId: string;
let appId: string;
let adminId: string;
let outsiderId: string;
let entryUrn: string;

const ctx = (userId = adminId): Context => ({ workerCredential: null, db, roles: ['READER'], userId, clientId: `user:${userId}` });
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e?.extensions?.code ?? e?.name}: ${e?.message}`);
const reserved = (p: Promise<unknown>, path: string) =>
  p.then(
    () => { throw new Error(`expected RUN_INPUT_KEY_RESERVED at ${path}`); },
    (e: any) => {
      expect(e.extensions?.code, String(e.message)).toBe('RUN_INPUT_KEY_RESERVED');
      expect(e.extensions?.path).toBe(path);
      expect(e.message).toContain(path);
      expect(e.message).not.toContain(SECRET);
      expect(JSON.stringify(e.extensions ?? {})).not.toContain(SECRET);
    },
  );
const written = async () => ({
  runs: await db.appRun.count(),
  schedules: await db.agentSchedule.count(),
  webhooks: await db.agentWebhook.count(),
});

const scheduleInput = (extra: Record<string, unknown>) => ({ appRef: appId, name: `s-${generateId().slice(-6)}`, cron: '0 6 * * *', entryNodeUrn: entryUrn, ...extra });
const webhookInput = (extra: Record<string, unknown>) => ({ appRef: appId, name: `w-${generateId().slice(-6).toLowerCase()}`, entryNodeUrn: entryUrn, ...extra });

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-6).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'srk-runs', urn: `srk8856-${sfx}` } });
  orgId = org.id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'srk-app', urn: `${org.urn}::srk-app` } })).id;
  adminId = (await db.user.create({ data: { githubId: 88561, githubUsername: `srk-admin-${sfx}`, roles: ['READER'] } })).id;
  outsiderId = (await db.user.create({ data: { githubId: 88562, githubUsername: `srk-out-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const taskMem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'srk-tasks', urn: `${org.urn}::srk-tasks`, class: 'knowledge' } });
  await db.node.create({ data: { id: generateId(), memoryId: taskMem.id, loc: 'tasks:go', isLink: false, name: 'go', nodeType: 'task', isRunnable: true, content: 'Go', tags: [] } });
  entryUrn = emitNodeUrnV2(taskMem.urn, 'tasks:go');
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'srk-sys', urn: `${org.urn}:srk-sys`, organizationId: orgId } });
  const agentId = (await db.agent.create({ data: { id: generateId(), name: 'runner', urn: `${org.urn}:runner`, organizationId: orgId, systemMemoryId: sys.id } })).id;
  await serveAgentBootPrompt(db, agentId, 'You run.');
  await db.appAgent.create({ data: { appId, agentId } as never });
});

const KEYS = ['__callbackUrl', '__callbackResult', '__aiConfigName', '__x'] as const;
const withKey = (key: string) => ({ topic: 'x', [key]: SECRET });
const pathOf = (key: string) => `eventData[${JSON.stringify(key)}]`;

describe('the stored-input doors refuse a top-level __ key, writing nothing', () => {
  it.each(KEYS)('createAgentSchedule refuses %s and writes no row', async (key) => {
    const before = await written();
    await reserved(M.createAgentSchedule({}, { input: scheduleInput({ eventData: withKey(key) }) }, ctx()), pathOf(key));
    expect(await written()).toEqual(before);
  });

  it.each(KEYS)('updateAgentSchedule refuses %s and leaves the row unchanged', async (key) => {
    const made = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { kept: true } }) }, ctx());
    const before = await db.agentSchedule.findUniqueOrThrow({ where: { id: made.id } });
    await reserved(M.updateAgentSchedule({}, { id: made.id, input: { eventData: withKey(key) } }, ctx()), pathOf(key));
    expect(await db.agentSchedule.findUniqueOrThrow({ where: { id: made.id } })).toEqual(before);
  });

  it.each(KEYS)('createAgentWebhook refuses %s and writes no row', async (key) => {
    const before = await written();
    await reserved(M.createAgentWebhook({}, { input: webhookInput({ eventData: withKey(key) }) }, ctx()), pathOf(key));
    expect(await written()).toEqual(before);
  });
});

describe('what the stored-input doors still accept', () => {
  it('a plain key and a nested __ key are stored as sent, on all three doors', async () => {
    const data = { topic: 'a', nested: { __x: 1 } };
    const s = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: data }) }, ctx());
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).eventData).toEqual(data);
    await M.updateAgentSchedule({}, { id: s.id, input: { eventData: { ...data, topic: 'b' } } }, ctx());
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).eventData).toEqual({ ...data, topic: 'b' });
    const w = await M.createAgentWebhook({}, { input: webhookInput({ eventData: data }) }, ctx());
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: w.webhook.id } })).eventData).toEqual(data);
  });

  it('an update that leaves eventData out is not judged, even on a row stored with a __ key before this change', async () => {
    const s = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { topic: 'a' } }) }, ctx());
    await db.agentSchedule.update({ where: { id: s.id }, data: { eventData: { topic: 'a', __legacy: 1 } } });
    const updated = await M.updateAgentSchedule({}, { id: s.id, input: { name: 'renamed' } }, ctx());
    expect(updated.name).toBe('renamed');
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.id } })).eventData).toEqual({ topic: 'a', __legacy: 1 });
  });

  it('a row stored with a __ key before this change still fires, and the schedule\'s aiConfigName still yields __aiConfigName', async () => {
    const s = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { topic: 'a' }, aiConfigName: 'cfg-x' }) }, ctx());
    await db.agentSchedule.update({ where: { id: s.id }, data: { eventData: { topic: 'a', __legacy: 1 }, nextRunAt: new Date(Date.now() - 60_000) } });
    const before = await db.appRun.count();
    await schedulerTick(db as never);
    expect(await db.appRun.count()).toBe(before + 1);
    const run = await db.appRun.findFirstOrThrow({ where: { triggerId: s.id } });
    expect(run.eventData).toMatchObject({ topic: 'a', __legacy: 1, __aiConfigName: 'cfg-x' });
  });

  it('a __proto__ key keeps its JSON_KEY_RESERVED answer, judged first, on all three doors', async () => {
    const dirty = () => j('{"__x":1,"__proto__":{"p":1}}');
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e?.extensions?.code);
    expect(await code(M.createAgentSchedule({}, { input: scheduleInput({ eventData: dirty() }) }, ctx()))).toBe('JSON_KEY_RESERVED');
    const s = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { kept: true } }) }, ctx());
    expect(await code(M.updateAgentSchedule({}, { id: s.id, input: { eventData: dirty() } }, ctx()))).toBe('JSON_KEY_RESERVED');
    expect(await code(M.createAgentWebhook({}, { input: webhookInput({ eventData: dirty() }) }, ctx()))).toBe('JSON_KEY_RESERVED');
  });

  it('a caller the admin gate refuses keeps that answer, whatever eventData holds, on all three doors', async () => {
    const before = await written();
    const clean = await answer(M.createAgentSchedule({}, { input: scheduleInput({ eventData: { x: 1 } }) }, ctx(outsiderId)));
    const dirty = await answer(M.createAgentSchedule({}, { input: scheduleInput({ eventData: { __callbackUrl: SECRET } }) }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    const cleanHook = await answer(M.createAgentWebhook({}, { input: webhookInput({ eventData: { x: 1 } }) }, ctx(outsiderId)));
    const dirtyHook = await answer(M.createAgentWebhook({}, { input: webhookInput({ eventData: { __callbackUrl: SECRET } }) }, ctx(outsiderId)));
    expect(cleanHook).not.toBe('ok');
    expect(dirtyHook).toBe(cleanHook);
    expect(await written()).toEqual(before);
    const s = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { kept: true } }) }, ctx());
    const cleanUpd = await answer(M.updateAgentSchedule({}, { id: s.id, input: { eventData: { x: 1 } } }, ctx(outsiderId)));
    const dirtyUpd = await answer(M.updateAgentSchedule({}, { id: s.id, input: { eventData: { __callbackUrl: SECRET } } }, ctx(outsiderId)));
    expect(cleanUpd).not.toBe('ok');
    expect(dirtyUpd).toBe(cleanUpd);
  });
});
