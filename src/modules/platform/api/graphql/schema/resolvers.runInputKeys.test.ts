/**
 * A manual run's input (triggerAppRun eventData, runTask args, importNode taskArgs) may not carry a
 * top-level key starting `__`; those are the platform's own. The refusal is RUN_INPUT_KEY_RESERVED, names the path and never
 * a value, and comes after the run gate and before anything is written.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { composeNodeUrn } from '../../../../../shared/lib/urn.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { mintManualRun } from './resolvers.appRun.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;

let orgId: string;
let appId: string;
let adminId: string;
let outsiderId: string;
let taskUrn: string;
let entryUrn: string;
let targetMemoryId: string;

const ctx = (userId = adminId): Context => ({ workerCredential: null, db, roles: ['READER'], userId, clientId: `user:${userId}` });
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
  tickets: await db.actionTicket.findMany({ select: { id: true, consumedAt: true }, orderBy: { id: 'asc' } }),
  imported: await db.node.count({ where: { memoryId: targetMemoryId } }),
  quota: await db.quotaCounter.findMany({ select: { scopeKind: true, scopeId: true, action: true, used: true }, orderBy: { id: 'asc' } }),
});

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-6).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'rk-runs', urn: `rk-${sfx}` } });
  orgId = org.id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'rk-app', urn: `${org.urn}::rk-app` } })).id;
  adminId = (await db.user.create({ data: { githubId: 910001, githubUsername: `rk-admin-${sfx}`, roles: ['READER'] } })).id;
  outsiderId = (await db.user.create({ data: { githubId: 910002, githubUsername: `rk-out-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const taskMem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'rk-tasks', urn: `${org.urn}::rk-tasks`, class: 'knowledge' } });
  await db.node.create({ data: { id: generateId(), memoryId: taskMem.id, loc: 'tasks:go', isLink: false, name: 'go', nodeType: 'task', isRunnable: true, content: 'Go', tags: [] } });
  taskUrn = composeNodeUrn(taskMem.urn, 'tasks:go');
  entryUrn = emitNodeUrnV2(taskMem.urn, 'tasks:go');
  targetMemoryId = (await M.createMemory({}, { orgRef: orgId, name: 'rk-import' }, ctx())).id;
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'rk-sys', urn: `${org.urn}:rk-sys`, organizationId: orgId } });
  const agentId = (await db.agent.create({ data: { id: generateId(), name: 'runner', urn: `${org.urn}:runner`, organizationId: orgId, systemMemoryId: sys.id } })).id;
  await serveAgentBootPrompt(db, agentId, 'You run.');
  await db.appAgent.create({ data: { appId, agentId } as never });
});

const KEYS = ['__callbackUrl', '__callbackResult', '__aiConfigName'] as const;
const withKey = (key: string) => ({ topic: 'x', [key]: SECRET });

describe('a manual run refuses a top-level __ key in its input, before anything is written', () => {
  it.each(KEYS)('triggerAppRun(input.eventData) refuses %s', async (key) => {
    const before = await written();
    await reserved(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: withKey(key) } }, ctx()), `eventData[${JSON.stringify(key)}]`);
    expect(await written()).toEqual(before);
  });

  it.each(KEYS)('runTask(appRef:, args:) refuses %s', async (key) => {
    const before = await written();
    await reserved(M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: withKey(key) }, ctx()), `args[${JSON.stringify(key)}]`);
    expect(await written()).toEqual(before);
  });

  it.each(KEYS)('importNode(taskRef:, taskArgs:) refuses %s before the node is imported', async (key) => {
    const before = await written();
    await reserved(M.importNode({}, { input: {
      memoryRef: targetMemoryId, loc: 'imports:one', content: 'hello', contentType: 'text/markdown',
      taskRef: taskUrn, appRef: appId, taskArgs: withKey(key),
    } }, ctx()), `taskArgs[${JSON.stringify(key)}]`);
    expect(await written()).toEqual(before);
  });

  it('any other top-level __ key is refused too, and a very long one is bounded', async () => {
    await reserved(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { __x: SECRET } } }, ctx()), 'eventData["__x"]');
    const long = '__' + 'k'.repeat(5000);
    const e: any = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { [long]: 1 } } }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('RUN_INPUT_KEY_RESERVED');
    expect(String(e.extensions.path).length).toBeLessThanOrEqual(256);
  });

  it('a __proto__ key keeps its JSON_KEY_RESERVED answer, judged first', async () => {
    const e: any = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: j('{"__x":1,"__proto__":{"p":1}}') } }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('JSON_KEY_RESERVED');
  });

  it('a caller the run gate refuses keeps that answer, whatever the input holds', async () => {
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e?.extensions?.code ?? e?.name}: ${e?.message}`);
    const clean = await answer(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { x: 1 } } }, ctx(outsiderId)));
    const dirty = await answer(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { __callbackUrl: SECRET } } }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
  });
});

describe('the mint itself judges the same rule, for any door that reaches it', () => {
  it.each(KEYS)('mintManualRun refuses %s and mints nothing', async (key) => {
    const before = await written();
    const app = { id: appId, owner: { organizationId: orgId } as never, agentId: null };
    await reserved(mintManualRun(ctx(), app, { entryNodeUrn: entryUrn, eventData: withKey(key) }), `eventData[${JSON.stringify(key)}]`);
    expect(await written()).toEqual(before);
  });
});

describe('controls: what a manual run still accepts', () => {
  it('a plain key and a nested __ key are stored as sent', async () => {
    const run = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { topic: 'a', nested: { __x: 1 } } } }, ctx());
    const row = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.eventData).toMatchObject({ topic: 'a', nested: { __x: 1 } });
  });

  it('an explicit aiConfigName argument still yields the server\'s __aiConfigName', async () => {
    const run = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { topic: 'a' }, aiConfigName: 'cfg-x' } }, ctx());
    const row = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
    expect((row.eventData as Record<string, unknown>).__aiConfigName).toBe('cfg-x');
  });

  it('runTask accepts plain args', async () => {
    const ok = await M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: { topic: 'a', nested: { __x: 1 } } }, ctx());
    expect(ok).toBeTruthy();
  });

  it('importNode accepts plain taskArgs, imports the node and mints the run', async () => {
    const before = await written();
    await M.importNode({}, { input: {
      memoryRef: targetMemoryId, loc: 'imports:ok', content: 'hello', contentType: 'text/markdown',
      taskRef: taskUrn, appRef: appId, taskArgs: { topic: 'a', nested: { __x: 1 } },
    } }, ctx());
    const after = await written();
    expect(after.imported).toBe(before.imported + 1);
    expect(after.runs).toBe(before.runs + 1);
  });

  it('a nested __ key is stored as data and is not read as a platform key', async () => {
    const { dispatchRunCallback } = await import('../../webhooks.js');
    const run = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { nested: { __callbackUrl: 'https://example.invalid/x' } } } }, ctx());
    const tickets = await db.actionTicket.count();
    await dispatchRunCallback(db, await db.appRun.findUniqueOrThrow({ where: { id: run.id } }));
    expect(await db.actionTicket.count()).toBe(tickets);
    const row = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
    expect((row.eventData as Record<string, unknown>).__callbackResult).toBeUndefined();
  });
});

describe('ordering on the other doors', () => {
  const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e?.extensions?.code ?? e?.name}: ${e?.message}`);

  it('runTask: a caller the gate refuses keeps that answer; __proto__ is judged first', async () => {
    const clean = await answer(M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: { x: 1 } }, ctx(outsiderId)));
    const dirty = await answer(M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: { __callbackUrl: SECRET } }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    const e: any = await M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: j('{"__x":1,"__proto__":{"p":1}}') }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('JSON_KEY_RESERVED');
  });

  it('importNode: a caller with write access to the memory but none to the App keeps the gate answer; __proto__ is judged first on an App they may run', async () => {
    // The caller (adminId) may write the import memory, so the memory check passes and the run gate is what refuses:
    // the App belongs to another organization the caller is not a member of.
    const sfx = generateId().slice(-6).toLowerCase();
    const other = await db.organization.create({ data: { id: generateId(), name: 'rk-other', urn: `rko-${sfx}` } });
    const otherAppId = (await db.app.create({ data: { id: generateId(), organizationId: other.id, name: 'rk-other-app', urn: `${other.urn}::rk-app` } })).id;
    const input = (taskArgs: unknown) => ({ input: {
      memoryRef: targetMemoryId, loc: 'imports:two', content: 'hello', contentType: 'text/markdown', taskRef: taskUrn, appRef: otherAppId, taskArgs,
    } });
    const before = await written();
    const clean = await answer(M.importNode({}, input({ x: 1 }), ctx()));
    const dirty = await answer(M.importNode({}, input({ __callbackUrl: SECRET }), ctx()));
    expect(clean).not.toBe('ok');
    expect(clean).not.toContain('RUN_INPUT_KEY_RESERVED');
    expect(dirty).toBe(clean);
    expect(await written()).toEqual(before);
    // On an App the caller may run, `__proto__` is judged before the reserved-key rule and nothing is imported.
    const e: any = await M.importNode({}, { input: {
      memoryRef: targetMemoryId, loc: 'imports:three', content: 'hello', contentType: 'text/markdown', taskRef: taskUrn, appRef: appId,
      taskArgs: j('{"__x":1,"__proto__":{"p":1}}'),
    } }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('JSON_KEY_RESERVED');
    expect(await written()).toEqual(before);
  });

  it('a key whose quoted form just fits keeps its whole quoted tail in a bounded path', async () => {
    // 20 quotes make JSON.stringify(key) 20 units longer than the key; the path is over the bound by a few units, so only the
    // tail sized from the quoted key keeps the opening quote of the key (a tail sized from key.length + 3 would cut it).
    const key = '__' + 'A'.repeat(205) + '"'.repeat(20);
    const quoted = JSON.stringify(key);
    const e: any = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { [key]: 1 } } }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('RUN_INPUT_KEY_RESERVED');
    const path = String(e.extensions.path);
    expect(path.length).toBeLessThanOrEqual(256);
    expect(path).toContain('…');
    expect(path.endsWith(`${quoted}]`)).toBe(true);
  });

  it('a key full of quotes and control characters keeps the path bounded and the key\'s tail', async () => {
    const key = '__' + '"\n\u0001'.repeat(300) + 'END';
    const e: any = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: { [key]: 1 } } }, ctx()).then(() => null, (x: any) => x);
    expect(e?.extensions?.code).toBe('RUN_INPUT_KEY_RESERVED');
    expect(String(e.extensions.path).length).toBeLessThanOrEqual(256);
    expect(String(e.extensions.path).endsWith('END"]')).toBe(true);
  });
});
