/**
 * amalit-server#8504 (cor:dmo:090:01; Petra's decision B): `NodeFilter.excludeChannelRoots` on `appNodes` / `appNodesPage`.
 *
 * `true` leaves out the chat root of every live Channel that `channels(filter: {appRef})` lists to the same caller for the
 * same App, through the same predicate (`listedChannelsWhere`), before `total` and paging. `false`, null and omitted read as
 * without it. `findNodes` (no App) refuses `true`. One test per acceptance point of the issue, plus the gate's build
 * conditions: the two lists share one predicate, and a deleted Channel's root is not left out under `includeDeleted`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Kind, parse, type InputObjectTypeDefinitionNode } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { nodeQueries } from '../../../../core/api/graphql/schema/resolvers.query.node.js';
import { coreTypeDefs } from '../../../../core/api/graphql/schema/typeDefs.js';
import { appNodeQueries } from './resolvers.query.appNodes.js';
import { channelQueries } from './resolvers.channel.js';

type Page = { items: Array<{ id: string }>; total: number; hasMore: boolean };
type Filter = Record<string, unknown> | null | undefined;
const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as unknown as Context;
const page = (ctx: Context, appRef: string, filter: Filter, limit?: number, offset?: number) =>
  (appNodeQueries.appNodesPage as (p: unknown, a: unknown, c: Context) => Promise<Page>)(null, { appRef, filter, limit, offset }, ctx);
const list = (ctx: Context, appRef: string, filter: Filter, limit: number) =>
  (appNodeQueries.appNodes as (p: unknown, a: unknown, c: Context) => Promise<Array<{ id: string }>>)(null, { appRef, filter, limit }, ctx);
const listedRoots = async (ctx: Context, appRef: string) => {
  const { items } = await (channelQueries.channels as (p: unknown, a: unknown, c: Context) => Promise<{ items: Array<{ chatRootNodeId: string }> }>)(
    null, { filter: { appRef }, limit: 200 }, ctx);
  return new Set(items.map((c) => c.chatRootNodeId));
};

let sfx: string;
let orgId: string;
let orgUrn: string;
let appId: string;
let agentId: string;
let member: string;
let appMemoryId: string;

/** A chat root in `memoryId`, with a Channel row when `channel` says so (`deleted` tombstones both). */
async function chatRoot(memoryId: string, loc: string, channel: 'none' | 'live' | 'deleted') {
  const id = generateId();
  const deletedAt = channel === 'deleted' ? new Date() : null;
  await db.node.create({ data: { id, memoryId, loc, name: loc, content: loc, nodeType: 'chat', deletedAt } });
  if (channel !== 'none') await db.channel.create({ data: { memoryId, loc, name: loc, chatRootNodeId: id, deletedAt } });
  return id;
}

/** A knowledge memory with no appId, in the App's scope through its installed Agent's link. */
async function linkedMemory(name: string) {
  const mem = await db.memory.create({ data: { organizationId: orgId, class: 'knowledge', name, urn: `${orgUrn}:${name}` } });
  await db.agentMemoryItem.create({ data: { agentId, memoryId: mem.id, role: 'read-write' } });
  return mem.id;
}

beforeEach(async () => {
  await cleanDb(db);
  sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { name: 'x8504', urn: `x8504-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn;
  member = (await db.user.create({ data: { handle: `x8504m-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'READER' } });
  appId = (await db.app.create({ data: { name: 'App', urn: `${orgUrn}:app`, organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { name: 'Ag', urn: `${orgUrn}:ag`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: member, role: 'member' } });
  // The App's own memory (cor:dmo:050:17 S6): class app, this appId, free-standing; its audience is the App's participants.
  appMemoryId = (await db.memory.create({ data: { organizationId: orgId, appId, class: 'app', name: 'chats', urn: `${orgUrn}:chats` } })).id;
});

/** The issue's fixture: 231 chat roots in the App's own memory, 25 legacy (no Channel) and 206 registered as Channels. */
async function fixture231() {
  const roots = Array.from({ length: 231 }, (_, i) => ({ id: generateId(), loc: `chats:c${String(i).padStart(3, '0')}`, legacy: i % 9 === 0 && i < 225 }));
  await db.node.createMany({ data: roots.map((r) => ({ id: r.id, memoryId: appMemoryId, loc: r.loc, name: r.loc, content: r.loc, nodeType: 'chat' })) });
  await db.channel.createMany({ data: roots.filter((r) => !r.legacy).map((r) => ({ memoryId: appMemoryId, loc: r.loc, name: r.loc, chatRootNodeId: r.id })) });
  const legacy = roots.filter((r) => r.legacy).map((r) => r.id);
  expect(legacy).toHaveLength(25);
  return legacy;
}

describe('#8504 excludeChannelRoots on appNodesPage / appNodes', () => {
  it('the field is on NodeFilter as a nullable Boolean', () => {
    const input = parse(coreTypeDefs).definitions.find(
      (d): d is InputObjectTypeDefinitionNode => d.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION && d.name.value === 'NodeFilter');
    const field = input?.fields?.find((f) => f.name.value === 'excludeChannelRoots');
    expect(field?.type).toMatchObject({ kind: Kind.NAMED_TYPE, name: { value: 'Boolean' } });
  });

  it('1: total and every page window count only the roots not registered as Channels (231 roots, 25 legacy: 25, pages 20 + 5)', async () => {
    const legacy = await fixture231();
    const ctx = asUser(member);
    const on = { nodeType: 'chat', excludeChannelRoots: true };
    const first = await page(ctx, appId, on, 20, 0);
    const second = await page(ctx, appId, on, 20, 20);
    const third = await page(ctx, appId, on, 20, 40);
    expect([first.total, first.items.length, first.hasMore]).toEqual([25, 20, true]);
    expect([second.total, second.items.length, second.hasMore]).toEqual([25, 5, false]);
    expect([third.total, third.items.length, third.hasMore]).toEqual([25, 0, false]);
    expect(new Set([...first.items, ...second.items].map((n) => n.id))).toEqual(new Set(legacy));
    expect((await page(ctx, appId, on, 0)).total).toBe(25); // count-only reads the same where
    // appNodes shares the where (#2212 A2): the same 25.
    expect(new Set((await list(ctx, appId, on, 200)).map((n) => n.id))).toEqual(new Set(legacy));
  });

  it('2: false, null and omitted read exactly as without the option', async () => {
    await fixture231();
    const ctx = asUser(member);
    const base = { nodeType: 'chat' };
    const omitted = await page(ctx, appId, base, 50, 20);
    expect(omitted.total).toBe(231);
    for (const value of [false, null]) {
      expect(JSON.stringify(await page(ctx, appId, { ...base, excludeChannelRoots: value }, 50, 20))).toBe(JSON.stringify(omitted));
      expect(JSON.stringify(await list(ctx, appId, { ...base, excludeChannelRoots: value }, 50)))
        .toBe(JSON.stringify(await list(ctx, appId, base, 50)));
    }
  });

  it('3: the App-read gate is unchanged: a Channel the caller cannot list is neither left out nor shown in total', async () => {
    // An org reader who is not an App participant: admitted to the App's nodes, but the App's own memory (audience: its
    // participants) is neither in their scope nor theirs to list. They still read the linked memory's legacy root.
    const outsider = (await db.user.create({ data: { handle: `x8504o-${sfx}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: outsider, role: 'READER' } });
    const visible = await chatRoot(await linkedMemory('linked'), 'chats:visible', 'none');
    const registered = await chatRoot(appMemoryId, 'chats:reg', 'live');
    const ctx = asUser(outsider);
    expect(await listedRoots(ctx, appId)).toEqual(new Set());
    const off = await page(ctx, appId, { nodeType: 'chat' }, 200);
    const on = await page(ctx, appId, { nodeType: 'chat', excludeChannelRoots: true }, 200);
    expect(on).toEqual(off);
    expect(off.items.map((n) => n.id)).toEqual([visible]);
    expect(off.total).toBe(1);
    // The member who can list it has it left out: the same App, the same Channel, a different caller.
    expect((await page(asUser(member), appId, { nodeType: 'chat', excludeChannelRoots: true }, 200)).items.map((n) => n.id)).not.toContain(registered);
  });

  it('4: a live Channel in a memory in the App\'s scope without its appId stays in the page and in total', async () => {
    const linkedId = await linkedMemory('linked');
    const kept = await chatRoot(linkedId, 'chats:linked', 'live');
    const left = await chatRoot(appMemoryId, 'chats:own', 'live');
    const legacy = await chatRoot(appMemoryId, 'chats:legacy', 'none');
    const on = await page(asUser(member), appId, { nodeType: 'chat', excludeChannelRoots: true }, 200);
    expect(new Set(on.items.map((n) => n.id))).toEqual(new Set([kept, legacy]));
    expect(on.total).toBe(2);
    expect(left).not.toBe(kept);
  });

  it('5: findNodes refuses true with BAD_USER_INPUT naming the field; false reads as today', async () => {
    const find = nodeQueries.findNodes as (p: unknown, a: unknown, c: Context) => Promise<{ total?: number | null }>;
    await expect(find(null, { filter: { excludeChannelRoots: true } }, asUser(member))).rejects.toMatchObject({
      message: expect.stringContaining('excludeChannelRoots'), extensions: { code: 'BAD_USER_INPUT' },
    });
    await expect(find(null, { filter: { excludeChannelRoots: false } }, asUser(member))).resolves.toBeDefined();
  });

  it('one predicate: what the option leaves out is exactly the roots channels(filter: {appRef}) lists to the caller', async () => {
    await chatRoot(appMemoryId, 'chats:a', 'live');
    await chatRoot(appMemoryId, 'chats:b', 'live');
    await chatRoot(appMemoryId, 'chats:legacy', 'none');
    await chatRoot(await linkedMemory('linked'), 'chats:linked', 'live');
    for (const ctx of [asUser(member)]) {
      const off = new Set((await page(ctx, appId, { nodeType: 'chat' }, 200)).items.map((n) => n.id));
      const on = new Set((await page(ctx, appId, { nodeType: 'chat', excludeChannelRoots: true }, 200)).items.map((n) => n.id));
      const leftOut = new Set([...off].filter((id) => !on.has(id)));
      const listed = await listedRoots(ctx, appId);
      expect(leftOut).toEqual(new Set([...listed].filter((id) => off.has(id))));
      expect(leftOut.size).toBe(2);
    }
  });

  it('a deleted Channel\'s root is not left out under includeDeleted', async () => {
    const tombstoned = await chatRoot(appMemoryId, 'chats:gone', 'deleted');
    const live = await chatRoot(appMemoryId, 'chats:live', 'live');
    const on = await page(asUser(member), appId, { nodeType: 'chat', includeDeleted: true, excludeChannelRoots: true }, 200);
    expect(on.items.map((n) => n.id)).toContain(tombstoned);
    expect(on.items.map((n) => n.id)).not.toContain(live);
  });
});
