/**
 * hadron-internal#223 (QAEY, answer A; cor:api:140:03): the three manual-launch doors (`runTask`, `importNode(taskRef:)`,
 * `triggerAppRun`) answer an entry node as they answer a missing one when neither the caller nor the launched run can
 * read it. An entry the run can read still launches, and a caller who can read the entry gets the door's own answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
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
    return { memory, node, urn: `hrn:node:${urn}:entry` };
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
    app, appEntry, loose, plain, foreign,
    subscriber: { ctx: ctx({ userId: subscriber.id, clientId: `user:${subscriber.id}` }), own: own.id },
    outsider: { ctx: ctx({ userId: outsider.id, clientId: `user:${outsider.id}` }), own: outsiderOwn.id },
    admin: ctx({ userId: admin.id, clientId: `user:${admin.id}` }),
    key: ctx({ appId: app.id, clientId: `app:${app.id}` }),
  };
}

type F = Awaited<ReturnType<typeof fixture>>;
type Ref = { urn: string; node?: { id: string } };
const runTask = (f: F, c: Context, e: Ref) => M.runTask!({}, { nodeRef: e.urn, appRef: f.app.id }, { ...c });
const trigger = (f: F, c: Context, e: Ref) => M.triggerAppRun!({}, { input: { appRef: f.app.id, entryNodeUrn: e.urn } }, { ...c });
const importTask = (f: F, c: Context, e: Ref, memoryRef: string) => M.importNode!({}, { input: {
  memoryRef, loc: `clips:c${generateId().slice(-6)}`, content: '# x', contentType: 'text/markdown', taskRef: e.urn, appRef: f.app.id,
} }, { ...c });
const answer = (p: Promise<unknown>) => p.then(
  () => ({ launched: true }),
  (e: unknown) => ({ code: (e as { extensions?: { code?: string } }).extensions?.code, name: (e as Error).constructor.name, message: (e as Error).message }),
);

const missing = [{ urn: 'hrn:node:o223:loose:nope' }, { urn: 'hrn:node:o223:nomemory:entry' }];

beforeEach(() => cleanDb(db));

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
