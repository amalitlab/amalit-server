/**
 * hadron-internal#143 (cor:dmo:060:08): a share works inside the shared memory only. A person whom a MemoryShare alone
 * admits to a personal memory cannot move or merge content from it into any other memory, whoever owns the destination.
 * The refusal is FORBIDDEN and nothing is written. The owner's work, work inside the shared memory and bringing content
 * into it are unchanged; a caller who cannot read the source keeps the not-found answer.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const REFUSAL = { code: 'FORBIDDEN', message: 'Forbidden: only the owner may take content out of a shared memory' };
const HOOK_TIMEOUT = 60_000;
const CASE_TIMEOUT = 60_000;

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const planMove = (args: Record<string, unknown>, ctx: Context) => (Q.planNodeMove ?? M.planNodeMove)({}, args, ctx);

type Mem = { id: string; urn: string };
let orgId: string;
let owner: string, grantee: string, reader: string, stranger: string;
/** The owner's shared personal memories: organization-owned, made in an App, and free-standing. */
let orgShared: Mem, appShared: Mem, freeShared: Mem;
/** A second memory of the same owner, also shared with the grantee as writer. */
let ownerSecond: Mem;
/** The grantee's own memory. */
let mine: Mem;

const gql = (userId: string, database: typeof db = db) =>
  ({ db: database, userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles: [], portalHumanUserId: userId }) as unknown as Context;

async function personal(name: string, userId: string, extra: Record<string, unknown> = {}): Promise<Mem> {
  return db.memory.create({
    data: { id: generateId(), urn: `org143.example:${name}`, name, class: 'personal', userId, organizationId: orgId, ...extra },
    select: { id: true, urn: true },
  });
}
const node = (memoryId: string, loc: string, content: string) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content } });
const nodeAt = (m: Mem, loc: string) => db.node.findFirstOrThrow({ where: { memoryId: m.id, loc, deletedAt: null } });

/** Everything the two memories hold: a refused call leaves it as it was. */
async function held(...memories: Mem[]) {
  const ids = memories.map((m) => m.id);
  return {
    memories: await db.memory.findMany({ where: { id: { in: ids } }, select: { id: true, deletedAt: true }, orderBy: { id: 'asc' } }),
    nodes: await db.node.findMany({
      where: { memoryId: { in: ids } },
      select: { id: true, memoryId: true, loc: true, content: true, deletedAt: true }, orderBy: { id: 'asc' },
    }),
    edges: await db.edge.findMany({
      where: { OR: [{ source: { memoryId: { in: ids } } }, { target: { memoryId: { in: ids } } }] },
      select: { id: true, memoryId: true, sourceId: true, targetId: true }, orderBy: { id: 'asc' },
    }),
  };
}
const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e: any) { return { code: e.extensions?.code, message: e.message as string }; }
  throw new Error('expected a refusal');
};

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org143.example' } })).id;
  [owner, grantee, reader, stranger] = await Promise.all(['owner143', 'grantee143', 'reader143', 'stranger143']
    .map(async (handle) => (await db.user.create({ data: { handle } })).id));
  for (const userId of [owner, grantee, reader, stranger]) {
    await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'CONTRIBUTOR' } });
  }
  const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'org143.example:agent', organizationId: orgId } });
  const app = await db.app.create({ data: { id: generateId(), name: 'a', urn: 'org143.example:app-a', organizationId: orgId } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });

  orgShared = await personal('org-shared', owner);
  appShared = await personal('app-shared', owner, { appId: app.id, userMemoryOfAgentId: agent.id });
  freeShared = await personal('free-shared', owner, { organizationId: null, ownerUserId: owner });
  ownerSecond = await personal('owner-second', owner);
  mine = await personal('mine', grantee);
  for (const m of [orgShared, appShared, freeShared, ownerSecond]) {
    await db.memoryShare.create({ data: { memoryId: m.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
  }
  for (const m of [orgShared, appShared, freeShared]) {
    await db.memoryShare.create({ data: { memoryId: m.id, granteeId: reader, grantorId: owner, role: 'reader' } });
    const top = await node(m.id, 'sub', 'subtree143');
    const leaf = await node(m.id, 'sub:leaf', 'leaf143');
    await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: top.id, targetId: leaf.id, name: 'has', loc: 'sub-has-leaf' } });
  }
  await node(mine.id, 'into', 'mine143');
  await node(ownerSecond.id, 'into', 'second143');
}, HOOK_TIMEOUT);

/** Each door that takes content out of `from` into `to`, as `caller`. */
const DOORS: Array<[string, (from: Mem, to: Mem, caller: Context) => Promise<unknown>]> = [
  ['moveNode by targetMemoryRef', async (from, to, ctx) =>
    M.moveNode({}, { sourceRef: (await nodeAt(from, 'sub')).id, targetMemoryRef: to.id }, ctx)],
  ['moveNode by targetUrn', async (from, to, ctx) =>
    M.moveNode({}, { sourceRef: (await nodeAt(from, 'sub')).id, targetUrn: `hrn:node:${to.urn}:moved` }, ctx)],
  ['planNodeMove', async (from, to, ctx) =>
    planMove({ sourceRef: (await nodeAt(from, 'sub')).id, targetMemoryRef: to.id }, ctx)],
  ['mergeNodes with the default include', async (from, to, ctx) =>
    M.mergeNodes({}, { input: { source: (await nodeAt(from, 'sub')).id, target: (await nodeAt(to, 'into')).id } }, ctx)],
  ['mergeNodes with deleteSource', async (from, to, ctx) =>
    M.mergeNodes({}, { input: { source: (await nodeAt(from, 'sub:leaf')).id, target: (await nodeAt(to, 'into')).id, include: ['CONTENT'], deleteSource: true } }, ctx)],
  ['mergeNodes moving only edges', async (from, to, ctx) =>
    M.mergeNodes({}, { input: { source: (await nodeAt(from, 'sub')).id, target: (await nodeAt(to, 'into')).id, include: ['EDGES'] } }, ctx)],
  ['mergeMemories', async (from, to, ctx) => M.mergeMemories({}, { input: { source: from.id, target: to.id } }, ctx)],
  ['mergeMemories with deleteSourceMem', async (from, to, ctx) =>
    M.mergeMemories({}, { input: { source: from.id, target: to.id, deleteSourceMem: true } }, ctx)],
];

const SOURCES: Array<[string, () => Mem]> = [
  ['an organization-owned', () => orgShared], ['an App-made', () => appShared], ['a free-standing', () => freeShared],
];

describe.each(SOURCES)('hadron-internal#143: a writer grantee of %s personal memory', (_kind, source) => {
  it.each(DOORS)('is refused %s into their own memory, and nothing changes', { timeout: CASE_TIMEOUT }, async (_door, run) => {
    const before = await held(source(), mine);
    expect(await refusal(run(source(), mine, gql(grantee)))).toEqual(REFUSAL);
    expect(await held(source(), mine)).toEqual(before);
  });
});

describe('hadron-internal#143: the rule whoever owns the destination', { timeout: CASE_TIMEOUT }, () => {
  it.each(DOORS)('refuses %s into another memory of the same owner', async (_door, run) => {
    const before = await held(orgShared, ownerSecond);
    expect(await refusal(run(orgShared, ownerSecond, gql(grantee)))).toEqual(REFUSAL);
    expect(await held(orgShared, ownerSecond)).toEqual(before);
  });

  it.each(DOORS)('keeps a reader grantee refused %s', async (_door, run) => {
    const readerMine = await personal('reader-mine', reader);
    await node(readerMine.id, 'into', 'reader-own');
    const before = await held(orgShared, readerMine);
    expect((await refusal(run(orgShared, readerMine, gql(reader)))).code).toBe('FORBIDDEN');
    expect(await held(orgShared, readerMine)).toEqual(before);
  });

  it.each(DOORS)('answers not found to a stranger on %s', async (_door, run) => {
    const theirs = await personal('stranger-mine', stranger);
    await node(theirs.id, 'into', 'stranger-own');
    const before = await held(orgShared, theirs);
    // Each door's own missing-row answer, which differs in form between doors; never the share refusal.
    expect((await refusal(run(orgShared, theirs, gql(stranger)))).message).toMatch(/not found|NOT_FOUND/i);
    expect(await held(orgShared, theirs)).toEqual(before);
  });
});

describe('hadron-internal#143: the source is settled before anything else is judged', { timeout: CASE_TIMEOUT }, () => {
  it.each(DOORS.filter(([door]) => door.startsWith('moveNode') || door === 'planNodeMove'))(
    'answers %s with the share refusal even into a memory the caller cannot write', async (_door, run) => {
      const closed = await personal('closed', stranger);
      await node(closed.id, 'into', 'closed143');
      // Readable, so the destination resolves; not writable.
      await db.memoryShare.create({ data: { memoryId: closed.id, granteeId: grantee, grantorId: stranger, role: 'reader' } });
      expect(await refusal(run(orgShared, closed, gql(grantee)))).toEqual(REFUSAL);
    });

  it('answers mergeNodes with the share refusal before the edges of a third memory are judged', async () => {
    const third = await personal('third', stranger);
    const from = await node(third.id, 'from', 'third143');
    const source = await nodeAt(orgShared, 'sub');
    await db.edge.create({ data: { id: generateId(), memoryId: third.id, sourceId: from.id, targetId: source.id, name: 'sees', loc: 'from-sees-sub' } });
    const before = await held(orgShared, mine, third);
    expect(await refusal(M.mergeNodes({}, { input: { source: source.id, target: (await nodeAt(mine, 'into')).id } }, gql(grantee))))
      .toEqual(REFUSAL);
    expect(await held(orgShared, mine, third)).toEqual(before);
  });
});

describe('hadron-internal#143: what stays as it is', { timeout: CASE_TIMEOUT }, () => {
  it.each(DOORS)('the owner still does %s', async (_door, run) => {
    const before = await held(orgShared, ownerSecond);
    await run(orgShared, ownerSecond, gql(owner));
    // planNodeMove writes nothing by design; every other door changes what the two memories hold.
    if (_door !== 'planNodeMove') expect(await held(orgShared, ownerSecond)).not.toEqual(before);
  });

  it('a writer grantee brings their own content into the shared memory', async () => {
    const own = await node(mine.id, 'own', 'brought143');
    await M.mergeNodes({}, { input: { source: own.id, target: (await nodeAt(orgShared, 'sub')).id, include: ['CONTENT'] } }, gql(grantee));
    expect((await nodeAt(orgShared, 'sub')).content).toContain('brought143');
    await M.moveNode({}, { sourceRef: own.id, targetUrn: `hrn:node:${orgShared.urn}:brought` }, gql(grantee));
    expect((await db.node.findUniqueOrThrow({ where: { id: own.id } })).memoryId).toBe(orgShared.id);
    await M.mergeMemories({}, { input: { source: mine.id, target: orgShared.id } }, gql(grantee));
    expect((await nodeAt(orgShared, 'into')).content).toBe('mine143');
  });

  it.each(['knowledge', 'group'] as const)('a writer of a %s memory still moves content out of it', async (kind) => {
    const shared = await db.memory.create({
      data: {
        id: generateId(), urn: `org143.example:${kind}`, name: kind, class: kind, organizationId: orgId,
        ...(kind === 'group' ? { visibility: 'GROUP' } : {}),
      },
      select: { id: true, urn: true },
    });
    if (kind === 'group') await db.memoryMember.create({ data: { memoryId: shared.id, userId: grantee, role: 'writer' } });
    const n = await node(shared.id, 'sub', 'team143');
    await M.moveNode({}, { sourceRef: n.id, targetMemoryRef: mine.id }, gql(grantee));
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).memoryId).toBe(mine.id);
  });
});

/** A client whose first interactive transaction starts after `change` has committed. */
function changedBeforeTransaction(change: () => Promise<unknown>): { database: typeof db; ran: () => boolean } {
  let done = false;
  const database = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (property !== '$transaction') return value;
      return async (...args: unknown[]) => {
        if (!done) { done = true; await change(); }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { database, ran: () => done };
}

describe('hadron-internal#143: the decision is made again inside the transaction', { timeout: CASE_TIMEOUT }, () => {
  // The caller owns the source when the call is checked, and holds only a writer share once the transaction runs.
  const handOver = () => db.$transaction([
    db.memory.update({ where: { id: mine.id }, data: { userId: owner } }),
    db.memoryShare.create({ data: { memoryId: mine.id, granteeId: grantee, grantorId: owner, role: 'writer' } }),
  ]);

  it.each(DOORS.filter(([door]) => !door.startsWith('mergeMemories')))('%s', async (_door, run) => {
    const dest = await personal('dest', grantee);
    await node(dest.id, 'into', 'dest143');
    const top = await node(mine.id, 'sub', 'was-mine143');
    await node(mine.id, 'sub:leaf', 'was-mine-leaf143');
    const before = await held(mine, dest);
    const { database, ran } = changedBeforeTransaction(handOver);
    expect(await refusal(run(mine, dest, gql(grantee, database)))).toEqual(REFUSAL);
    expect(ran()).toBe(true);
    expect(await held(mine, dest)).toEqual(before);
    expect(top.memoryId).toBe(mine.id);
  });
});
