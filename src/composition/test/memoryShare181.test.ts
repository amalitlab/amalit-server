/**
 * hadron-internal#181 and #182 (cor:dmo:060:08): the two doors that copy content out of a shared personal memory with only
 * a read of it. `restoreNodeRevision` writes an older text of the memory a node left into the memory it is in now, and
 * `createAssetReferenceNode` writes an asset's name and description into another memory. A person whom a share alone admits,
 * as reader or writer, is refused and nothing is written. The owner, a caller who cannot read the source, work inside one
 * memory and the caller's own content are unchanged.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const REFUSAL = 'Forbidden: only the owner may take content out of a shared memory';
const TIMEOUT = 60_000;
const M = resolvers.Mutation as any;

type Mem = { id: string; urn: string };
let orgId: string;
let owner: string, writer: string, reader: string, stranger: string;
let shared: Mem, appShared: Mem, freeShared: Mem;
/** An organization memory everyone here writes: where content lands. */
let pool: Mem;
/** The grantees' own memories. */
let writerMine: Mem, readerMine: Mem;

const gql = (userId: string, database: typeof db = db) =>
  ({ db: database, userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles: [], portalHumanUserId: userId }) as unknown as Context;

async function memory(name: string, data: Record<string, unknown>): Promise<Mem> {
  return db.memory.create({
    data: { id: generateId(), urn: `org181.example:${name}`, name, organizationId: orgId, ...data } as never,
    select: { id: true, urn: true },
  });
}
const personal = (name: string, userId: string, extra: Record<string, unknown> = {}) =>
  memory(name, { class: 'personal', userId, ...extra });

/** Everything a refused call must leave as it was. */
async function held() {
  return {
    nodes: await db.node.findMany({
      select: { id: true, memoryId: true, loc: true, name: true, description: true, content: true, deletedAt: true },
      orderBy: { id: 'asc' },
    }),
    revisions: await db.nodeRevision.findMany({ select: { id: true, memoryId: true, content: true }, orderBy: { id: 'asc' } }),
  };
}
async function refusal(p: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  try { await p; } catch (e: any) { return { code: e.extensions?.code ?? e.code, message: e.message }; }
  throw new Error('expected a refusal');
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org181.example' } })).id;
  [owner, writer, reader, stranger] = await Promise.all(['owner181', 'writer181', 'reader181', 'stranger181']
    .map(async (handle) => (await db.user.create({ data: { handle } })).id));
  for (const userId of [owner, writer, reader, stranger]) {
    await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'CONTRIBUTOR' } });
  }
  const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'org181.example:agent', organizationId: orgId } });
  const app = await db.app.create({ data: { id: generateId(), name: 'a', urn: 'org181.example:app-a', organizationId: orgId } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });

  shared = await personal('shared', owner);
  appShared = await personal('app-shared', owner, { appId: app.id, userMemoryOfAgentId: agent.id });
  freeShared = await personal('free-shared', owner, { organizationId: null, ownerUserId: owner });
  pool = await memory('pool', { class: 'knowledge', visibility: 'ORGANIZATION' });
  writerMine = await personal('writer-mine', writer);
  readerMine = await personal('reader-mine', reader);
  for (const m of [shared, appShared, freeShared]) {
    await db.memoryShare.create({ data: { memoryId: m.id, granteeId: writer, grantorId: owner, role: 'writer' } });
    await db.memoryShare.create({ data: { memoryId: m.id, granteeId: reader, grantorId: owner, role: 'reader' } });
  }
}, TIMEOUT);

/** A node written in `from` and then moved to `to`, keeping a revision that belongs to `from`. */
async function movedNode(from: Mem, to: Mem, loc = 'note') {
  const node = await M.createNode({}, { input: { memoryRef: from.id, loc, name: loc, content: 'earlier181' } }, gql(owner));
  await M.updateNode({}, { input: { ref: node.id, content: 'later181' } }, gql(owner));
  await M.moveNode({}, { sourceRef: node.id, targetMemoryRef: to.id }, gql(owner));
  const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: node.id, memoryId: from.id, content: 'earlier181' } });
  return { nodeId: node.id as string, revId: rev.id };
}
const restore = (revId: string, ctx: Context) => M.restoreNodeRevision({}, { nodeRevRef: revId }, ctx);
const contentOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).content;

const assetIn = (memoryId: string) => db.asset.create({ data: {
  id: generateId(), memoryId, storageKey: `k-${generateId()}`, filename: 'private181.pdf',
  description: 'described181', mimeType: 'application/pdf', sizeBytes: 3, scanStatus: 'CLEAN',
} });
const refer = (assetId: string, to: Mem, loc: string, ctx: Context) =>
  M.createAssetReferenceNode({}, { input: { assetRef: assetId, nodeUrn: `hrn:node:${to.urn}:${loc}` } }, ctx);

const SOURCES: Array<[string, () => Mem]> = [
  ['an organization-owned', () => shared], ['an App-made', () => appShared], ['a free-standing', () => freeShared],
];
const GRANTEES: Array<[string, () => string]> = [['writer', () => writer], ['reader', () => reader]];

describe.each(SOURCES)('content of %s personal memory and a share grantee', { timeout: TIMEOUT }, (_kind, source) => {
  it.each(GRANTEES)('a %s grantee cannot restore its text into another memory', async (_role, who) => {
    const { revId } = await movedNode(source(), pool);
    const before = await held();
    expect(await refusal(restore(revId, gql(who())))).toEqual({ code: 'FORBIDDEN', message: REFUSAL });
    expect(await held()).toEqual(before);
  });

  it.each(GRANTEES)('a %s grantee cannot name its file in another memory', async (role, who) => {
    const asset = await assetIn(source().id);
    for (const to of [pool, role === 'writer' ? writerMine : readerMine]) {
      const before = await held();
      expect(await refusal(refer(asset.id, to, 'file', gql(who())))).toEqual({ code: 'PERMISSION_DENIED', message: REFUSAL });
      expect(await held()).toEqual(before);
    }
  });
});

describe('what stays as it is', { timeout: TIMEOUT }, () => {
  it('the owner restores and names the file in another memory', async () => {
    const { nodeId, revId } = await movedNode(shared, pool);
    await restore(revId, gql(owner));
    expect(await contentOf(nodeId)).toBe('earlier181');
    await expect(refer((await assetIn(shared.id)).id, pool, 'file', gql(owner))).resolves.toBeTruthy();
  });

  it('a stranger, and a grantee whose share ended, get not found', async () => {
    const { revId } = await movedNode(shared, pool);
    const asset = await assetIn(shared.id);
    await db.memoryShare.deleteMany({ where: { granteeId: writer } });
    const before = await held();
    for (const userId of [stranger, writer]) {
      expect((await refusal(restore(revId, gql(userId)))).code).toBe('NOT_FOUND');
      expect((await refusal(refer(asset.id, pool, 'file', gql(userId)))).code).toBe('NOT_FOUND');
    }
    expect(await held()).toEqual(before);
  });

  it('a writer grantee restores and names a file inside the shared memory', async () => {
    const node = await M.createNode({}, { input: { memoryRef: shared.id, loc: 'in', name: 'in', content: 'earlier181' } }, gql(owner));
    await M.updateNode({}, { input: { ref: node.id, content: 'later181' } }, gql(owner));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: node.id, content: 'earlier181' } });
    await restore(rev.id, gql(writer));
    expect(await contentOf(node.id)).toBe('earlier181');
    await expect(refer((await assetIn(shared.id)).id, shared, 'file', gql(writer))).resolves.toBeTruthy();
  });

  it.each(GRANTEES)('a %s grantee names their own file, and one of an organization memory, elsewhere', async (role, who) => {
    const mine = role === 'writer' ? writerMine : readerMine;
    await expect(refer((await assetIn(mine.id)).id, pool, 'own', gql(who()))).resolves.toBeTruthy();
    await expect(refer((await assetIn(pool.id)).id, mine, 'pooled', gql(who()))).resolves.toBeTruthy();
  });

  it('a writer grantee brings text of an organization memory back into the shared memory', async () => {
    const { nodeId, revId } = await movedNode(pool, shared);
    await restore(revId, gql(writer));
    expect(await contentOf(nodeId)).toBe('earlier181');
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

describe('the restore decides again inside its transaction', { timeout: TIMEOUT }, () => {
  it('refuses a grantee before it opens a transaction at all', async () => {
    const { revId } = await movedNode(shared, pool);
    const { database, ran } = changedBeforeTransaction(async () => undefined);
    expect(await refusal(restore(revId, gql(writer, database)))).toEqual({ code: 'FORBIDDEN', message: REFUSAL });
    expect(ran()).toBe(false);
  });

  it('refuses a caller who owned the source when the call was checked and holds a share when it writes', async () => {
    const own = await personal('was-mine', writer);
    const node = await M.createNode({}, { input: { memoryRef: own.id, loc: 'note', name: 'note', content: 'earlier181' } }, gql(writer));
    await M.updateNode({}, { input: { ref: node.id, content: 'later181' } }, gql(writer));
    await M.moveNode({}, { sourceRef: node.id, targetMemoryRef: pool.id }, gql(writer));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: node.id, memoryId: own.id, content: 'earlier181' } });
    const before = await held();
    const { database, ran } = changedBeforeTransaction(() => db.$transaction([
      db.memory.update({ where: { id: own.id }, data: { userId: owner } }),
      db.memoryShare.create({ data: { memoryId: own.id, granteeId: writer, grantorId: owner, role: 'writer' } }),
    ]));
    expect(await refusal(restore(rev.id, gql(writer, database)))).toEqual({ code: 'FORBIDDEN', message: REFUSAL });
    expect(ran()).toBe(true);
    expect(await held()).toEqual(before);
  });
});
