/**
 * hadron-internal#48 — a node ref into a memory the caller cannot read answers exactly as a missing node, on every
 * surface that resolves a node ref (cor:api:140:03; cor:acl:090:01 for the usage reads).
 *
 * Pins, first on `usageEvents` / `usageEventsPage` (`nodeRef:` in the PK form and the URN form), for a user caller and an
 * App-key caller:
 *   1. unreadable node == missing node: the same code and the same message (which never echoes the sent value);
 *      a URN with a missing organization or a missing memory answers the same.
 *   2. nothing a caller can do today stops working: a node readable only through a NAMED-memory gate (an App key's PUBLIC
 *      knowledge read, #3306) or a `branch` grant (#5412) still resolves; a soft-deleted node keeps answering as missing.
 *   3. `resolveNodeRefForCaller` itself conceals, so every caller of it does (probed per caller in the PR).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';
import { activeMemoryWriteGrant } from '../../../test/appGrants5404.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { seedBranchRig, alicesMemory, activeGrant, rig, node as mkNode } from '../../../lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 120_000 });

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: Record<string, unknown>, c: Context) => Promise<any>>;
const list = (args: Record<string, unknown>, c: Context) => Q.usageEvents(null, args, c);
const page = (args: Record<string, unknown>, c: Context) => Q.usageEventsPage(null, args, c);
const ctx = (o: Partial<Context>): Context => ({ db, ...o }) as Context;

/** The answer of a call: the thrown code and message, or the returned value's marker. */
async function answer(fn: () => Promise<unknown>): Promise<{ code?: unknown; message?: string; ok?: true }> {
  try { await fn(); return { ok: true }; } catch (e: any) { return { code: e.extensions?.code, message: e.message }; }
}

let me: { id: string };
let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let hiddenNode: { id: string };
let hiddenUrn: string;
let readableNode: { id: string };
let readableUrn: string;
let deletedNode: { id: string };
let deletedUrn: string;
let pubNode: { id: string };
let pubUrn: string;
let appId: string;
let appKeyId: string;

const asMe = () => ctx({ userId: me.id, roles: ['READER'] });
const asKey = () => ctx({ appId, appKeyId, organizationId: undefined, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  orgA = await db.organization.create({ data: { id: generateId(), name: 'u48-a', urn: `u48-a-${generateId().slice(-6)}` } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'u48-b', urn: `u48-b-${generateId().slice(-6)}` } });
  me = await db.user.create({ data: { githubId: 48001, githubUsername: 'u48-me', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgA.id, userId: me.id, role: 'READER' } });
  const memA = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:a`, name: 'a', class: 'knowledge' } });
  const memB = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b`, name: 'b', class: 'knowledge' } });
  const memPub = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:pub`, name: 'pub', class: 'knowledge', visibility: 'PUBLIC' } });
  const n = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x' } as never });
  hiddenNode = await n(memB.id, 'secret');
  hiddenUrn = `hrn:node:${memB.urn}:secret`;
  readableNode = await n(memA.id, 'open');
  readableUrn = `hrn:node:${memA.urn}:open`;
  deletedNode = await db.node.create({ data: { id: generateId(), memoryId: memA.id, loc: 'gone', name: 'gone', content: 'x', deletedAt: new Date() } as never });
  deletedUrn = `hrn:node:${memA.urn}:gone`;
  pubNode = await n(memPub.id, 'public-note');
  pubUrn = `hrn:node:${memPub.urn}:public-note`;
  const k = await createDbAppWithKey(db, 'u48-app', orgA.id);
  appId = k.app.id; appKeyId = k.appKey.id;
  for (const nodeId of [hiddenNode.id, readableNode.id, pubNode.id]) {
    await db.usageEvent.create({ data: { id: generateId(), type: 'read', nodeLoc: 'x', nodeId, memoryId: (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).memoryId, userId: me.id } });
  }
});

/** Every missing-node spelling a stranger could send, with the unreadable node's two forms. */
const missingRefs = (): Array<[string, string]> => [
  ['missing PK', generateId()],
  ['missing URN in a readable memory', `hrn:node:${orgA.urn}:a:never-existed`],
  ['URN with a missing organization', `hrn:node:no-such-org-${generateId().slice(-6)}:kb:loc`],
  ['URN with a missing memory in a real organization', `hrn:node:${orgA.urn}:no-such-memory:loc`],
];

describe('#48 usageEvents / usageEventsPage: an unreadable node answers as a missing one', () => {
  const callers: Array<[string, () => Context]> = [['a user', asMe], ['an App key', asKey]];
  const doors: Array<[string, (a: Record<string, unknown>, c: Context) => Promise<unknown>]> = [['usageEvents', list], ['usageEventsPage', page]];

  for (const [who, mk] of callers) {
    for (const [door, call] of doors) {
      it(`${who}, ${door}: the unreadable node, by PK and by URN, answers NODE_NOT_FOUND like every missing spelling`, async () => {
        const baseline = await answer(() => call({ nodeRef: generateId() }, mk()));
        expect(baseline.message).toMatch(/^NODE_NOT_FOUND/);
        for (const [label, ref] of missingRefs()) {
          expect(await answer(() => call({ nodeRef: ref }, mk())), label).toEqual(baseline);
        }
        expect(await answer(() => call({ nodeRef: hiddenNode.id }, mk())), 'unreadable, PK').toEqual(baseline);
        expect(await answer(() => call({ nodeRef: hiddenUrn }, mk())), 'unreadable, URN').toEqual(baseline);
      });

      it(`${who}, ${door}: the answer never echoes the sent value`, async () => {
        for (const ref of [hiddenNode.id, hiddenUrn]) {
          const a = await answer(() => call({ nodeRef: ref }, mk()));
          expect(a.message ?? '').not.toContain(ref);
        }
      });
    }
  }

  it('a deleted node still answers as a missing one (behaviour unchanged)', async () => {
    const baseline = await answer(() => list({ nodeRef: generateId() }, asMe()));
    expect(await answer(() => list({ nodeRef: deletedNode.id }, asMe()))).toEqual(baseline);
    expect(await answer(() => list({ nodeRef: deletedUrn }, asMe()))).toEqual(baseline);
  });

  it('a node the caller can read still resolves, in both forms (nothing that works stops working)', async () => {
    for (const ref of [readableNode.id, readableUrn]) {
      expect((await list({ nodeRef: ref }, asMe())).map((e: { nodeId: string }) => e.nodeId)).toEqual([readableNode.id]);
      expect((await page({ nodeRef: ref }, asMe())).total).toBe(1);
    }
  });

  it('a node readable only through a NAMED-memory gate (an App key\'s PUBLIC knowledge read, #3306) still resolves', async () => {
    for (const ref of [pubNode.id, pubUrn]) {
      expect((await list({ nodeRef: ref }, asKey())).length).toBe(1);
    }
  });
});

describe('#48 resolveNodeRefForCaller: the shared resolver conceals for every caller', () => {
  it('a user: an unreadable node throws the missing node\'s answer; a readable one resolves', async () => {
    const missing = await answer(() => resolveNodeRefForCaller(asMe(), generateId()));
    expect(missing.message).toMatch(/^NODE_NOT_FOUND/);
    expect(await answer(() => resolveNodeRefForCaller(asMe(), hiddenNode.id))).toEqual(missing);
    expect(await answer(() => resolveNodeRefForCaller(asMe(), hiddenUrn))).toEqual(missing);
    expect(await resolveNodeRefForCaller(asMe(), readableUrn)).toEqual({ id: readableNode.id });
  });

  it('a deleted node: refused without includeDeleted, resolved with it (the includeDeleted callers keep their behaviour)', async () => {
    expect((await answer(() => resolveNodeRefForCaller(asMe(), deletedNode.id))).message).toMatch(/^NODE_NOT_FOUND/);
    expect(await resolveNodeRefForCaller(asMe(), deletedNode.id, undefined, { includeDeleted: true })).toEqual({ id: deletedNode.id });
  });
});

describe('#48 the edges of the predicate', () => {
  it('an anonymous caller: an unreadable node answers as a missing one (the write arm\'s UNAUTHENTICATED is a no)', async () => {
    const missing = await answer(() => resolveNodeRefForCaller(ctx({}), generateId()));
    expect(missing.message).toMatch(/^NODE_NOT_FOUND/);
    expect(await answer(() => resolveNodeRefForCaller(ctx({}), hiddenNode.id))).toEqual(missing);
    expect(await answer(() => resolveNodeRefForCaller(ctx({}), hiddenUrn))).toEqual(missing);
  });

  it('includeDeleted does not widen it: an unreadable DELETED node answers as a missing one, a readable one resolves', async () => {
    await db.node.update({ where: { id: hiddenNode.id }, data: { deletedAt: new Date() } });
    const missing = await answer(() => resolveNodeRefForCaller(asMe(), generateId(), undefined, { includeDeleted: true }));
    expect(await answer(() => resolveNodeRefForCaller(asMe(), hiddenNode.id, undefined, { includeDeleted: true }))).toEqual(missing);
    expect(await answer(() => resolveNodeRefForCaller(asMe(), hiddenUrn, undefined, { includeDeleted: true }))).toEqual(missing);
    expect(await resolveNodeRefForCaller(asMe(), deletedNode.id, undefined, { includeDeleted: true })).toEqual({ id: deletedNode.id });
  });

  it('a node in a deleted memory answers as a missing one (the write gate refuses a deleted memory, so the write arm adds nothing)', async () => {
    const memoryId = (await db.node.findUniqueOrThrow({ where: { id: readableNode.id } })).memoryId;
    await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
    const missing = await answer(() => resolveNodeRefForCaller(asMe(), generateId()));
    expect(await answer(() => resolveNodeRefForCaller(asMe(), readableNode.id))).toEqual(missing);
    expect(await answer(() => resolveNodeRefForCaller(asMe(), readableNode.id, undefined, { includeDeleted: true }))).toEqual(missing);
  });

  it('the write arm: a userless App run under a prefix-scoped write grant (#2484) resolves a node it cannot read inside the prefix, and not outside it', async () => {
    await upsertPlatformActions(db);
    const owner = await db.user.create({ data: { githubId: 48002, githubUsername: 'u48-owner', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: owner.id, role: 'OWNER' } });
    const runApp = (await createDbAppWithKey(db, 'u48-run-app', orgB.id)).app;
    const mem = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:wg`, name: 'wg', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await activeMemoryWriteGrant(runApp.id, mem.id, { issuerUserId: owner.id, prefix: 'reports:team' });
    const mk = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: mem.id, loc, name: loc, content: 'x' } as never });
    const inside = await mk('reports:team:t1');
    const outside = await mk('other:t2');
    const run = ctx({ clientId: 'run:r1', appId: runApp.id, roles: [] });
    expect(await resolveNodeRefForCaller(run, inside.id)).toEqual({ id: inside.id });
    expect(await resolveNodeRefForCaller(run, `hrn:node:${mem.urn}:reports:team:t1`)).toEqual({ id: inside.id });
    const missing = await answer(() => resolveNodeRefForCaller(run, generateId()));
    expect(missing.message).toMatch(/^NODE_NOT_FOUND/);
    expect(await answer(() => resolveNodeRefForCaller(run, outside.id))).toEqual(missing);
  });

  /** `db` with the model `model` method `method` replaced, everything else passed through (a stubbed answer for one guard). */
  const withStub = (model: string, method: string, fn: (...a: unknown[]) => unknown): Context => {
    const wrapped = new Proxy(db as unknown as Record<string, unknown>, {
      get: (t, p) => p === model
        ? new Proxy(t[model] as Record<string, unknown>, { get: (m, q) => (q === method ? fn : Reflect.get(m, q)) })
        : Reflect.get(t, p),
    });
    return ctx({ userId: me.id, roles: ['READER'], db: wrapped as never });
  };

  it('fail closed: a node row that is gone after the ref resolved answers as a missing one (the readable node would otherwise resolve)', async () => {
    const stub = withStub('node', 'findUnique', async () => null);
    expect((await answer(() => resolveNodeRefForCaller(stub, readableNode.id))).message).toMatch(/^NODE_NOT_FOUND/);
    expect(await resolveNodeRefForCaller(asMe(), readableNode.id)).toEqual({ id: readableNode.id });
  });

  it('fail closed: a read-gate answer that is not exactly true does not admit (#7053), and exactly true does', async () => {
    const memoryId = (await db.node.findUniqueOrThrow({ where: { id: hiddenNode.id } })).memoryId;
    for (const notYes of [{}, 1, 'yes', [true]]) {
      const c = asMe(); c.memoryReadCache = new Map([[memoryId, Promise.resolve(notYes as never)]]);
      expect((await answer(() => resolveNodeRefForCaller(c, hiddenNode.id))).message, JSON.stringify(notYes)).toMatch(/^NODE_NOT_FOUND/);
    }
    const yes = asMe(); yes.memoryReadCache = new Map([[memoryId, Promise.resolve(true)]]);
    expect(await resolveNodeRefForCaller(yes, hiddenNode.id)).toEqual({ id: hiddenNode.id });
  });

  it('an unexpected error from the write gate propagates as itself, never as NODE_NOT_FOUND (a database fault is not a "no")', async () => {
    const stub = withStub('memory', 'findUniqueOrThrow', async () => { throw new Error('db fault 48'); });
    await expect(resolveNodeRefForCaller(stub, hiddenNode.id)).rejects.toThrow('db fault 48');
  });

  it('the opt-out (concealUnreadable: false) skips the check: the unreadable node resolves', async () => {
    expect(await resolveNodeRefForCaller(asMe(), hiddenNode.id, undefined, { concealUnreadable: false })).toEqual({ id: hiddenNode.id });
  });
});

describe('#48 a node readable only through a branch grant (#5412)', () => {
  beforeEach(() => seedBranchRig('u48-branch'));

  it('resolves inside the branch and answers as missing outside it', async () => {
    const m = await alicesMemory();
    const inside = await mkNode(m.id, 'docs:api');
    const outside = await mkNode(m.id, 'other:secret');
    await activeGrant({ memory: m.id, branch: 'docs' });
    const c = ctx({ appId: rig.app.id, appKeyId: rig.keyId, roles: [] });
    expect(await resolveNodeRefForCaller(c, inside.id)).toEqual({ id: inside.id });
    expect(await resolveNodeRefForCaller(c, `hrn:node:${m.urn}:docs:api`)).toEqual({ id: inside.id });
    const missing = await answer(() => resolveNodeRefForCaller(c, generateId()));
    expect(await answer(() => resolveNodeRefForCaller(c, outside.id))).toEqual(missing);
    expect(await answer(() => resolveNodeRefForCaller(c, `hrn:node:${m.urn}:other:secret`))).toEqual(missing);
  });
});
