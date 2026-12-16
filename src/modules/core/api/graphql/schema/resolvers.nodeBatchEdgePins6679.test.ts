/**
 * hadron-server#6679 — pins and measurements the LOCAL review of #6670 asked for on the batch edge read
 * (`batchReadEdges`, resolvers.nodeBatchEdges.ts). Tests and measurement only; no behaviour changes.
 *
 *  1. Statement count with edges to many DISTINCT far memories (cor:dmo:060:03: each far memory is still judged by the reader's reach).
 *  2. Session-bound App key parity with the single read, 0114 B. It leans on cor:acl:010:04 (an App key inside a session reaches only that
 *     session), which is PROPOSED; its PUBLIC-knowledge read is Decided. Pinned: the App's team space and another App's App-scoped
 *     PUBLIC knowledge stay out for the session-bound key, and the team space is present for the same App's key with no session.
 *  3. First batch-edge read for a platform admin with a large accessible-memory population: MEASURED and bounded in statements only.
 *     It deliberately does NOT assert which edges an admin sees: cor:acl:010:01 (Decided) says an admin role adds nothing inside a
 *     memory, and the built bypass in effectiveAccess.ts is what that rule removes. The admin population shrinks once it goes.
 *  4. Cache lifetime: `readableByRequest` is keyed by the request context. A caller that revokes access and reads again in the SAME
 *     request must clear it (it is not cleared by the fresh-read helper); a new context answers from the reach after the change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentSubscription, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { batchReadEdges, markBatchReadNodes } from './resolvers.nodeBatchEdges.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';

let orgId: string, member: string, admin: string, agentId: string, appX: string, appY: string, mia: string;
let shared: string, near: string;

const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `eb6679:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `loc:${name}`, name, memoryId, sourceId, targetId } as never });
const node = async (loc: string, memoryId: string) => (await createDbNode(db, { loc, memoryId })).id;

const context = (userId?: string, roles: Context['roles'] = []): Context => ({ db, userId, roles }) as Context;

/** The edge names `batchReadEdges` lists for `parentId` in `memoryId`, read as a batch member (the #6670 path). */
async function batchNames(ctx: Context, parentId = near, memoryId = shared): Promise<string[]> {
  const parent = { id: parentId, memoryId };
  markBatchReadNodes([parent]);
  return (await batchReadEdges(parent, ctx, 'out') as Array<{ name: string }>).map((e) => e.name).sort();
}

/** The same read through the single-node path: the parent loaded with its rows, no batch marker. */
async function singleNames(ctx: Context, parentId = near, memoryId = shared): Promise<string[]> {
  const raw = await db.node.findUniqueOrThrow({
    where: { id: parentId }, include: { outgoingEdges: { include: { target: true }, orderBy: [{ loc: 'asc' }, { id: 'asc' }] } },
  });
  expect(raw.memoryId).toBe(memoryId);
  return (await batchReadEdges(raw as never, ctx, 'out') as Array<{ name: string }>).map((e) => e.name).sort();
}

const STATEMENT_METHODS = ['findMany', 'findFirst', 'findUnique', 'findUniqueOrThrow', 'findFirstOrThrow', 'groupBy', 'count', 'aggregate'] as const;

/** Counts every read a batch edge read can issue: each model delegate's read methods and the raw query entry points. */
function spyStatements() {
  const spies: Array<ReturnType<typeof vi.spyOn>> = [];
  for (const key of Object.keys(db)) {
    if (key.startsWith('$') || key.startsWith('_')) continue;
    const delegate = (db as unknown as Record<string, Record<string, unknown>>)[key];
    if (!delegate || typeof delegate !== 'object') continue;
    for (const m of STATEMENT_METHODS) if (typeof delegate[m] === 'function') spies.push(vi.spyOn(delegate as never, m as never));
  }
  for (const m of ['$queryRaw', '$queryRawUnsafe', '$executeRaw']) if (typeof (db as never)[m] === 'function') spies.push(vi.spyOn(db as never, m as never));
  return {
    count: () => spies.reduce((n, sp) => n + sp.mock.calls.length, 0),
    each: () => spies.map((sp) => sp.mock.calls.length),
    reset: () => spies.forEach((sp) => sp.mockClear()),
    restore: () => spies.forEach((sp) => sp.mockRestore()),
  };
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'eb6679', urn: 'eb6679' } })).id;
  const user = async (handle: string, role?: 'READER', roles: string[] = []) => {
    const u = await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: roles as never } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  member = await user('eb6679-member', 'READER');
  admin = await user('eb6679-admin', undefined, ['ADMIN']);
  shared = await memory('shared', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  near = await node('near', shared);
});

describe('#6679 item 1: statement count with edges to many distinct far memories', () => {
  let concealedOwner: string;
  const addFar = async (from: number, count: number) => {
    for (let i = from; i < from + count; i++) {
      // Alternate readable (org-visible) and concealed (user-private) far memories.
      const readable = i % 2 === 0;
      const m = await memory(`far-${i}`, readable
        ? { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' }
        : { class: 'private', userId: concealedOwner, ownerUserId: concealedOwner });
      await edge(`far-${i}`, shared, near, await node(`far-${i}`, m));
    }
  };

  it('uses the same number of statements whether the edges reach 4 far memories or 60 (readable half listed, concealed half left out)', async () => {
    concealedOwner = await db.user.create({ data: { id: generateId(), handle: 'eb6679-owner', email: 'owner@example.test' } }).then((u) => u.id);
    await addFar(0, 4);
    const s = spyStatements();
    try {
      await batchNames(context(member));
      s.reset();
      const small = await batchNames(context(member));
      const smallCount = s.each();
      expect(s.count()).toBeGreaterThan(0); // the spies see this read
            await addFar(4, 56);
      s.reset();
      const large = await batchNames(context(member));
      expect(s.each()).toEqual(smallCount);
      // The cap on statements must not trade away correctness: exactly the readable far memories are listed.
      expect(small).toEqual(['far-0', 'far-2']);
      expect(large).toHaveLength(30);
      expect(large.every((n) => Number(n.split('-')[1]) % 2 === 0)).toBe(true);
      expect(large).toEqual(await singleNames(context(member)));
    } finally { s.restore(); }
  }, 60_000);
});

describe('#6679 item 2: a session-bound App key reads the batch edges as the single read does (0114 B; cor:acl:010:04 is Proposed)', () => {
  let sessionMem: string, sessionNode: string, sessionId: string;
  beforeEach(async () => {
    agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'A', urn: 'eb6679:agent' } })).id;
    appX = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'X', urn: 'eb6679:x' } })).id;
    appY = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Y', urn: 'eb6679:y' } })).id;
    await db.appAgent.create({ data: { appId: appX, agentId } });
    mia = (await db.user.create({ data: { id: generateId(), externalAppId: appX, externalId: 'mia', identityProvider: 'APP', handle: 'eb6679-mia' } })).id;
    await createDbAgentSubscription(db, mia, agentId);
    sessionMem = await memory('session', { organizationId: orgId, class: 'private', userId: mia, userMemoryOfAgentId: agentId, appId: appX, createdBy: mia });
    sessionNode = await node('diary', sessionMem);
    sessionId = (await db.session.create({ data: { id: generateId(), appId: appX, userId: mia, agentId, memoryId: sessionMem } })).id;

    const team = await memory('team', { organizationId: orgId, class: 'app', appId: appX });
    const pub = await memory('pub', { organizationId: orgId, class: 'knowledge', visibility: 'PUBLIC' });
    const yPub = await memory('y-pub', { organizationId: orgId, class: 'knowledge', visibility: 'PUBLIC', appId: appY });
    await edge('to-session', sessionMem, sessionNode, await node('s2', sessionMem));
    await edge('to-team', sessionMem, sessionNode, await node('t', team));
    await edge('to-public', sessionMem, sessionNode, await node('p', pub));
    await edge('to-other-app-public', sessionMem, sessionNode, await node('y', yPub));
  });

  const sessionKey = (): Context => ({ db, roles: [], appId: appX, sessionId, organizationId: orgId }) as unknown as Context;
  const plainKey = (): Context => ({ db, roles: [], appId: appX, organizationId: orgId }) as unknown as Context;

  it('keeps the session\'s own and the named PUBLIC knowledge; leaves out the App\'s team space and another App\'s App-scoped PUBLIC knowledge', async () => {
    const batch = await batchNames(sessionKey(), sessionNode, sessionMem);
    expect(batch).toEqual(['to-public', 'to-session']);
    expect(batch).toEqual(await singleNames(sessionKey(), sessionNode, sessionMem));
  });

  it('control: the left-out other-App edge exists and its far memory is live, PUBLIC and App-scoped, so only the App scope hides it', async () => {
    const e = await db.edge.findFirstOrThrow({ where: { name: 'to-other-app-public' }, include: { target: { include: { memory: true } } } });
    expect(e.deletedAt).toBeNull();
    expect(e.target.memory).toMatchObject({ visibility: 'PUBLIC', class: 'knowledge', appId: appY, deletedAt: null });
    expect(await batchNames(sessionKey(), sessionNode, sessionMem)).not.toContain('to-other-app-public');
  });

  it('lists the team-space edge for the same App\'s key with no session, so its absence above is the confinement', async () => {
    const batch = await batchNames(plainKey(), sessionNode, sessionMem);
    expect(batch).toContain('to-team');
    expect(batch).not.toContain('to-other-app-public');
    expect(batch).toEqual(await singleNames(plainKey(), sessionNode, sessionMem));
  });
});

describe('#6679 item 3: the first batch-edge read for a platform admin with a large accessible population (measurement)', () => {
  it('reads in a constant number of statements however many memories the reader can reach, and returns the same rows; numbers are logged, no admin visibility is pinned', async () => {
    // `near` has live edges to far memories the member can read, so the read has rows to enumerate and discover.
    for (let i = 0; i < 20; i++) {
      const m = await memory(`own-${i}`, { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
      await edge(`own-${i}`, shared, near, await node(`own-${i}`, m));
    }
    const s = spyStatements();
    const read = async (ctx: Context) => {
      s.reset(); const t = performance.now();
      const names = await batchNames(ctx);
      return { names, statements: s.count(), ms: Math.round(performance.now() - t) };
    };
    try {
      await read(context(member)); // warm-up: connection, plan cache
      const before = { admin: await read(context(admin, ['ADMIN'])), member: await read(context(member)) };
      expect(before.member.names).toHaveLength(20);
      expect(before.member.statements).toBeGreaterThan(0);
      const populationBefore = await db.memory.count();
      await db.memory.createMany({ data: Array.from({ length: 1500 }, (_, i) =>
        ({ id: generateId(), name: `pop-${i}`, urn: `eb6679:pop-${i}`, vectorIndexEnabled: false, organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' })) as never });
      const populationAfter = await db.memory.count();
      expect(populationAfter - populationBefore).toBe(1500);
      // The population is really reachable: the member's own accessible set holds all of it (not an empty-population pass).
      expect((await getAccessibleMemoryIds(context(member))).length).toBeGreaterThanOrEqual(1500);
      const adminReach = (await getAccessibleMemoryIds(context(admin, ['ADMIN']))).length; // logged, never asserted (cor:acl:010:01)
      const after = { admin: await read(context(admin, ['ADMIN'])), member: await read(context(member)) };
      // Rows are logged with the time: the cost of the first read grows with the population, the statements do not.
      // eslint-disable-next-line no-console
      console.info('[#6679] first batch-edge read', JSON.stringify({
        memories: `${populationBefore} -> ${populationAfter}`, adminReach,
        before: { admin: { statements: before.admin.statements, ms: before.admin.ms, rows: before.admin.names.length }, member: { statements: before.member.statements, ms: before.member.ms, rows: before.member.names.length } },
        after: { admin: { statements: after.admin.statements, ms: after.admin.ms, rows: after.admin.names.length }, member: { statements: after.member.statements, ms: after.member.ms, rows: after.member.names.length } },
      }));
      expect(after.member.names).toEqual(before.member.names);
      expect(after.admin.statements).toBe(before.admin.statements);
      expect(after.member.statements).toBe(before.member.statements);
      // Not asserted, on purpose: which edges an admin sees (cor:acl:010:01 removes the role bypass; the admin population shrinks with it).
    } finally { s.restore(); }
  }, 60_000);
});

describe('#6679 cache lifetime: the per-request readable set', () => {
  it('a second read on one request context issues no more statements than the first; a new context pays the first read again', async () => {
    const s = spyStatements();
    try {
      const ctx = context(member);
      s.reset(); await batchNames(ctx); const first = s.count();
      s.reset(); await batchNames(ctx); const sameCtx = s.count();
      s.reset(); await batchNames(context(member)); const newCtx = s.count();
      expect(first).toBeGreaterThan(0);
      // Measured limit: `getAccessibleMemoryIds` keeps its own per-context memo, so removing `readableByRequest` alone does not move
      // these counts; this pins the observable lifetime (per context), not that one WeakMap.
      expect(sameCtx).toBeLessThan(first);
      expect(newCtx).toBe(first);
    } finally { s.restore(); }
  });

  it('KNOWN LIMIT: one request context keeps the reach it first computed after a revoke, so a revoking caller must use a fresh context', async () => {
    const far = await memory('revocable-same', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    await edge('to-revocable-same', shared, near, await node('rs', far));
    const ctx = context(member);
    expect(await batchNames(ctx)).toEqual(['to-revocable-same']);
    await db.orgMember.updateMany({ where: { userId: member, organizationId: orgId }, data: { deletedAt: new Date() } });
    // Documents the current contract, which the spec note (cor:dmo:060:03) says a future revoking caller must respect: it clears
    // `readableByRequest` with the fresh-read helper, or reads on a new context. Flip this expectation to `[]` when such a clear exists.
    expect(await batchNames(ctx)).toEqual(['to-revocable-same']);
    expect(await batchNames(context(member))).toEqual([]);
  });

  it('a new request context answers from the reach after a revoke (cor:dmo:060:03 judges the reader\'s current right)', async () => {
    const far = await memory('revocable', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    await edge('to-revocable', shared, near, await node('r', far));
    expect(await batchNames(context(member))).toEqual(['to-revocable']);
    await db.orgMember.updateMany({ where: { userId: member, organizationId: orgId }, data: { deletedAt: new Date() } });
    expect(await batchNames(context(member))).toEqual([]);
  });
});
