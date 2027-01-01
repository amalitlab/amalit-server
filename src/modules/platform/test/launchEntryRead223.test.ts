/**
 * hadron-internal#223 (QAEY, answer A; cor:api:140:03): the three manual-launch doors (`runTask`, `importNode(taskRef:)`,
 * `triggerAppRun`) answer an entry node as they answer a missing one when neither the caller nor the launched run can
 * read it. An entry the run can read still launches, and a caller who can read the entry gets the door's own answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
// Calls through: it records what the launch preflight asks, and answers as the real predicate does.
vi.mock('../lib/runner/loadFlowNode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/runner/loadFlowNode.js')>();
  return { ...actual, canLoadFlowNode: vi.fn(actual.canLoadFlowNode) };
});

import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { canLoadFlowNode } from '../lib/runner/loadFlowNode.js';
import { serveAgentBootPrompt } from './servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const ctx = (extra: Record<string, unknown>) => ({ db, roles: [], ...extra }) as unknown as Context;

async function fixture() {
  const org = await db.organization.create({ data: { name: 'o', urn: 'o223' } });
  const foreignOrg = await db.organization.create({ data: { name: 'f', urn: 'f223' } });
  const app = await db.app.create({ data: { name: 'a', urn: 'o223:a', organizationId: org.id } });
  const agent = await db.agent.create({ data: { name: 'g', urn: 'o223:g', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'boot');
  const entry = async (urn: string, data: Record<string, unknown>, isRunnable = true) => {
    const memory = await db.memory.create({ data: { name: urn, urn, organizationId: org.id, ...data } as never });
    const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'E', isRunnable, nodeType: 'task', content: 'ok' } });
    return { memory, node, urn: `ama:node:${urn}:entry` };
  };
  const appEntry = await entry('o223:appmem', { class: 'app', appId: app.id });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: appEntry.memory.id, role: 'read-write' } });
  const loose = await entry('o223:loose', { class: 'knowledge' });
  const plain = await entry('o223:plain', { class: 'knowledge' }, false);
  const foreign = await entry('f223:flow', { class: 'knowledge', organizationId: foreignOrg.id });

  const subscriber = await db.user.create({ data: { handle: 'sub223' } });
  await db.agentSubscription.create({ data: { userId: subscriber.id, agentId: agent.id, activatedAt: new Date() } });
  const outsider = await db.user.create({ data: { handle: 'out223' } });
  const admin = await db.user.create({ data: { handle: 'adm223' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const own = await db.memory.create({ data: { name: 'own', urn: 'sub223:own', class: 'personal', ownerUserId: subscriber.id, userId: subscriber.id } as never });
  const outsiderOwn = await db.memory.create({ data: { name: 'own', urn: 'out223:own', class: 'personal', ownerUserId: outsider.id, userId: outsider.id } as never });
  return {
    org, app, appEntry, loose, plain, foreign,
    subscriber: { id: subscriber.id, ctx: ctx({ userId: subscriber.id, clientId: `user:${subscriber.id}` }), own: own.id },
    outsider: { ctx: ctx({ userId: outsider.id, clientId: `user:${outsider.id}` }), own: outsiderOwn.id },
    admin: ctx({ userId: admin.id, clientId: `user:${admin.id}` }),
    key: ctx({ appId: app.id, clientId: `app:${app.id}` }),
  };
}

type F = Awaited<ReturnType<typeof fixture>>;
type Ref = { urn: string; node?: { id: string } };
const runTask = (f: F, c: Context, e: Ref, extra: Record<string, unknown> = {}) => M.runTask!({}, { nodeRef: e.urn, appRef: f.app.id, ...extra }, { ...c });
const trigger = (f: F, c: Context, e: Ref, extra: Record<string, unknown> = {}) => M.triggerAppRun!({}, { input: { appRef: f.app.id, entryNodeUrn: e.urn, ...extra } }, { ...c });
const importTask = (f: F, c: Context, e: Ref, memoryRef: string) => M.importNode!({}, { input: {
  memoryRef, loc: `clips:c${generateId().slice(-6)}`, content: '# x', contentType: 'text/markdown', taskRef: e.urn, appRef: f.app.id,
} }, { ...c });
const answer = (p: Promise<unknown>) => p.then(
  () => ({ launched: true }),
  (e: unknown) => ({ code: (e as { extensions?: { code?: string } }).extensions?.code, name: (e as Error).constructor.name, message: (e as Error).message }),
);

const missing = [{ urn: 'ama:node:o223:loose:nope' }, { urn: 'ama:node:o223:nomemory:entry' }];

beforeEach(async () => {
  vi.mocked(canLoadFlowNode).mockClear();
  await cleanDb(db);
});

describe('#223: an entry neither the caller nor the run can read answers as a missing one', () => {
  it('runTask(appRef:), for the App key, a subscriber and a caller the launch door refuses', async () => {
    const f = await fixture();
    for (const c of [f.key, f.subscriber.ctx, f.outsider.ctx]) {
      const want = await answer(runTask(f, c, missing[0]!));
      expect(want).toMatchObject({ code: 'NOT_FOUND' });
      for (const e of [f.loose, f.foreign, missing[1]!]) expect(await answer(runTask(f, c, e)), e.urn).toEqual(want);
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('runTask without appRef (render)', async () => {
    const f = await fixture();
    const render = (e: Ref) => answer(M.runTask!({}, { nodeRef: e.urn }, { ...f.subscriber.ctx }));
    const want = await render(missing[0]!);
    for (const e of [f.loose, f.foreign, f.appEntry]) expect(await render(e), e.urn).toEqual(want);
  });

  it('importNode(taskRef:), a runnable and a non-runnable node, and nothing is written', async () => {
    const f = await fixture();
    for (const who of [f.subscriber, f.outsider]) {
      const want = await answer(importTask(f, who.ctx, missing[0]!, who.own));
      expect(want).toMatchObject({ name: 'NodeNotFoundError' });
      for (const e of [f.loose, f.plain, f.foreign]) expect(await answer(importTask(f, who.ctx, e, who.own)), e.urn).toEqual(want);
    }
    // loc-scope-ok: counts every memory on purpose, to show the refused import wrote no node anywhere.
    expect(await db.node.count({ where: { loc: { startsWith: 'clips:c' } } })).toBe(0);
    expect(await db.appRun.count()).toBe(0);
  });

  it('triggerAppRun', async () => {
    const f = await fixture();
    for (const c of [f.key, f.subscriber.ctx]) {
      const want = await answer(trigger(f, c, missing[0]!));
      expect(want).toMatchObject({ code: 'NOT_FOUND' });
      for (const e of [f.loose, f.foreign, missing[1]!]) expect(await answer(trigger(f, c, e)), e.urn).toEqual(want);
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('an encrypted memory the run cannot load', async () => {
    const f = await fixture();
    await db.memory.update({ where: { id: f.appEntry.memory.id }, data: { isEncrypted: true } });
    const want = await answer(trigger(f, f.subscriber.ctx, missing[0]!));
    expect(await answer(trigger(f, f.subscriber.ctx, f.appEntry))).toEqual(want);
  });
});

describe('#223: what stays as it was', () => {
  it('a subscriber launches an entry the run can read, at all three doors', async () => {
    const f = await fixture();
    for (const door of [runTask, trigger]) expect(await answer(door(f, f.subscriber.ctx, f.appEntry))).toEqual({ launched: true });
    expect(await answer(importTask(f, f.subscriber.ctx, f.appEntry, f.subscriber.own))).toEqual({ launched: true });
    expect(await db.appRun.count()).toBe(3);
  });

  it('a caller who can read the entry keeps the door\'s own answer', async () => {
    const f = await fixture();
    await db.memory.update({ where: { id: f.loose.memory.id }, data: { visibility: 'PUBLIC' } });
    await db.memory.update({ where: { id: f.foreign.memory.id }, data: { visibility: 'PUBLIC' } });
    expect(await answer(runTask(f, f.outsider.ctx, f.loose))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await answer(trigger(f, f.admin, f.foreign))).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(await answer(importTask(f, f.admin, f.plain, f.loose.memory.id))).toMatchObject({ code: 'BAD_USER_INPUT' });
  });
});

describe('launch entry: who the preflight asks as', () => {
  /** What the preflight handed the predicate: the entry, the run's tenant and the run principal's user, organization and App. */
  const asked = () => vi.mocked(canLoadFlowNode).mock.calls.map(([, urn, tenant, principal]) => ({
    urn, tenant, userId: principal.userId, organizationId: principal.organizationId, appId: principal.appId,
  }));

  it('an App key and a subscriber ask as the App in its organization, with no user unless the launch is as the caller', async () => {
    const f = await fixture();
    const want = (userId: string | undefined) => [{ urn: f.loose.urn, tenant: { organizationId: f.org.id }, userId, organizationId: f.org.id, appId: f.app.id }];
    for (const [label, launch, userId] of [
      ['runTask, the App key', () => runTask(f, f.key, f.loose), undefined],
      ['triggerAppRun, the App key', () => trigger(f, f.key, f.loose), undefined],
      ['runTask, a subscriber', () => runTask(f, f.subscriber.ctx, f.loose), undefined],
      ['triggerAppRun, a subscriber', () => trigger(f, f.subscriber.ctx, f.loose), undefined],
      ['runTask, a subscriber with runAsSelf: false', () => runTask(f, f.subscriber.ctx, f.loose, { runAsSelf: false }), undefined],
      ['runTask, a subscriber with runAsSelf: true', () => runTask(f, f.subscriber.ctx, f.loose, { runAsSelf: true }), f.subscriber.id],
      ['triggerAppRun, a subscriber with runAsSelf: true', () => trigger(f, f.subscriber.ctx, f.loose, { runAsSelf: true }), f.subscriber.id],
    ] as Array<[string, () => Promise<unknown>, string | undefined]>) {
      vi.mocked(canLoadFlowNode).mockClear();
      expect(await answer(launch()), label).toMatchObject({ code: 'NOT_FOUND' });
      expect(asked(), label).toEqual(want(userId));
    }
  });

  it('importNode(taskRef:) asks as the caller when it imports into the caller\'s own memory', async () => {
    const f = await fixture();
    expect(await answer(importTask(f, f.subscriber.ctx, f.loose, f.subscriber.own))).toMatchObject({ name: 'NodeNotFoundError' });
    expect(asked()).toEqual([{ urn: f.loose.urn, tenant: { organizationId: f.org.id }, userId: f.subscriber.id, organizationId: f.org.id, appId: f.app.id }]);
  });

  it('a caller the launch door refuses is not asked about at all: only their own read counts', async () => {
    const f = await fixture();
    for (const launch of [() => runTask(f, f.outsider.ctx, f.loose), () => trigger(f, f.outsider.ctx, f.loose), () => importTask(f, f.outsider.ctx, f.loose, f.outsider.own)]) {
      await answer(launch());
    }
    expect(asked()).toEqual([]);
  });
});

describe('launch entry: what is not an answer of "not found"', () => {
  it('a database fault in the preflight read reaches the caller as the fault, at all three doors, and nothing is written', async () => {
    const f = await fixture();
    const read = db.memory.findFirst.bind(db.memory);
    // Only the run's own lookup of the entry's memory (the one that filters by URN) fails; the caller's own read is untouched.
    const spy = vi.spyOn(db.memory, 'findFirst').mockImplementation(((args: { where?: { OR?: unknown } }) =>
      args?.where?.OR ? Promise.reject(new Error('connection lost')) : read(args as never)) as never);
    try {
      for (const launch of [() => runTask(f, f.subscriber.ctx, f.loose), () => trigger(f, f.subscriber.ctx, f.loose), () => importTask(f, f.subscriber.ctx, f.loose, f.subscriber.own)]) {
        expect(await answer(launch())).toMatchObject({ message: 'connection lost' });
      }
    } finally {
      spy.mockRestore();
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('a soft-deleted entry node in a memory the run can read answers as a missing one, at all three doors', async () => {
    const f = await fixture();
    await db.node.update({ where: { id: f.appEntry.node.id }, data: { deletedAt: new Date() } });
    const doors: Array<[string, (e: Ref) => Promise<unknown>]> = [
      ['runTask', (e) => runTask(f, f.subscriber.ctx, e)],
      ['triggerAppRun', (e) => trigger(f, f.subscriber.ctx, e)],
      ['importNode', (e) => importTask(f, f.subscriber.ctx, e, f.subscriber.own)],
    ];
    for (const [door, launch] of doors) {
      const want = await answer(launch(missing[0]!));
      expect(want, door).not.toEqual({ launched: true });
      expect(await answer(launch(f.appEntry)), door).toEqual(want);
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('an encrypted memory answers as a missing one at runTask and importNode as at triggerAppRun', async () => {
    const f = await fixture();
    await db.memory.update({ where: { id: f.appEntry.memory.id }, data: { isEncrypted: true } });
    for (const [door, launch] of [
      ['runTask', (e: Ref) => runTask(f, f.subscriber.ctx, e)],
      ['importNode', (e: Ref) => importTask(f, f.subscriber.ctx, e, f.subscriber.own)],
    ] as Array<[string, (e: Ref) => Promise<unknown>]>) {
      const want = await answer(launch(missing[0]!));
      expect(want, door).not.toEqual({ launched: true });
      expect(await answer(launch(f.appEntry)), door).toEqual(want);
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('importNode(taskRef:) with an entry in a memory that does not exist answers as a missing node', async () => {
    const f = await fixture();
    const want = await answer(importTask(f, f.subscriber.ctx, missing[0]!, f.subscriber.own));
    expect(want).toMatchObject({ name: 'NodeNotFoundError' });
    expect(await answer(importTask(f, f.subscriber.ctx, missing[1]!, f.subscriber.own))).toEqual(want);
  });
});
