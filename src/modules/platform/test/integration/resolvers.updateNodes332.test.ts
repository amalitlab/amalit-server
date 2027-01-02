/**
 * #332 — `updateNodes`: ONE shared classification patch over an explicit node list (Holger's QJD answer B).
 * One test per acceptance line of the gate (CHECKED, round 4). Each node is judged by the single update's own gates.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { BATCH_UPDATE_MAX_NODES } from '../../../core/lib/batchUpdate.js';
import { encryptNodeFieldsWithKey } from '../../../core/lib/nodeCrypto.js';
import { parseDataKey } from '../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';


// Pass-through spies: the real functions still run, the tests read what a write announced and what it queued.
vi.mock('../../../core/lib/events/nodeWritten.js', async (orig) => {
  const m = await orig<typeof import('../../../core/lib/events/nodeWritten.js')>();
  return { ...m, publishNodeWritten: vi.fn(m.publishNodeWritten) };
});
vi.mock('../../../core/services/embedding/enqueue.js', async (orig) => {
  const m = await orig<typeof import('../../../core/services/embedding/enqueue.js')>();
  return { ...m, enqueueNodeEmbedding: vi.fn(m.enqueueNodeEmbedding) };
});
import { publishNodeWritten } from '../../../core/lib/events/nodeWritten.js';
import { enqueueNodeEmbedding } from '../../../core/services/embedding/enqueue.js';

const M = resolvers.Mutation as any;
let orgId: string, otherOrgId: string, writerId: string, readerId: string, outsiderId: string;
let memoryId: string, hiddenMemoryId: string;

const as = (userId: string): Context => ({ db, userId, roles: ['CONTRIBUTOR'] } as Context);
const writer = () => as(writerId);
const batch = (input: Record<string, unknown>, ctx: Context = writer()) =>
  M.updateNodes(null, { input: { reason: 'retype', ...input } }, ctx);
const makeNode = (loc: string, extra: Record<string, unknown> = {}, mem = memoryId) =>
  db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, content: `body ${loc}`, nodeType: 'note', ...extra } as never });
const counts = async () => ({
  nodes: await db.node.count(),
  revisions: await db.nodeRevision.count(),
  usage: await db.usageEvent.count(),
});
const STAMP = {
  authorshipKind: 'HUMAN', authoredByHuman: 'a-human', authoredAt: new Date('2026-01-02T03:04:05Z'),
  authoredByTask: null, authoredByRevision: null,
} as const;
const NO_STAMP = { authorshipKind: null, authoredByHuman: null, authoredAt: null, authoredByTask: null, authoredByRevision: null };
const stampOf = async (id: string) => {
  const n = await db.node.findUniqueOrThrow({ where: { id } });
  return { authorshipKind: n.authorshipKind, authoredByHuman: n.authoredByHuman, authoredAt: n.authoredAt, authoredByTask: n.authoredByTask, authoredByRevision: n.authoredByRevision };
};
const errorOf = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e);
/** A client whose every database call throws: proves a refusal is judged before any read. */
const poisoned = (): Context => ({
  workerCredential: null,
  userId: writerId, roles: ['CONTRIBUTOR'],
  db: new Proxy({}, { get: () => { throw new Error('a database read happened'); } }) as never,
} as Context);

beforeEach(async () => {
  vi.mocked(publishNodeWritten).mockClear();
  vi.mocked(enqueueNodeEmbedding).mockClear();
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'upd332', urn: 'upd332' } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'upd332-other', urn: 'upd332-other' } });
  orgId = org.id; otherOrgId = other.id;
  const mk = (n: string) => db.user.create({ data: { handle: `upd332-${n}`, email: `upd332-${n}@example.test` } });
  writerId = (await mk('writer')).id; readerId = (await mk('reader')).id; outsiderId = (await mk('outsider')).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: writerId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: readerId, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: other.id, userId: outsiderId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'upd332:mem', name: 'mem', class: 'knowledge' } })).id;
  hiddenMemoryId = (await db.memory.create({ data: { id: generateId(), organizationId: other.id, urn: 'upd332-other:hidden', name: 'hidden', class: 'knowledge' } })).id;
});

describe('#332 outcomes', () => {
  it('UPDATED carries the new revision and each changed node its own revision with the shared reason; UNCHANGED writes none', async () => {
    const [a, b] = [await makeNode('a'), await makeNode('b', { nodeType: 'info' })];
    const out = await batch({ nodes: [a.id, b.id], patch: { nodeType: 'info' }, reason: 'retype to info' });
    expect(out.dryRun).toBe(false);
    expect(out.results).toEqual([
      expect.objectContaining({ ref: a.id, status: 'UPDATED', revision: 2 }),
      expect.objectContaining({ ref: b.id, status: 'UNCHANGED' }),
    ]);
    const readBack = await db.node.findUniqueOrThrow({ where: { id: a.id } });
    expect(out.results[0]).toMatchObject({ status: 'UPDATED', revision: await resolvers.Node.revision(readBack as never, {}, writer()) });
    expect(out.results[0].revision).toBeGreaterThan(1);
    expect(out.results[1].revision ?? undefined).toBeUndefined();
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('info');
    expect(await db.nodeRevision.count({ where: { nodeId: a.id } })).toBe(1);
    expect((await db.nodeRevision.findFirstOrThrow({ where: { nodeId: a.id } })).revLabel).toBe('retype to info');
    expect(await db.nodeRevision.count({ where: { nodeId: b.id } })).toBe(0);
  });

  it('every changed field applies: tags replace, objectType and seq set and clear', async () => {
    const a = await makeNode('a', { tags: ['x', 'y'], objectType: 'competitor', seq: 4 });
    await batch({ nodes: [a.id], patch: { tags: ['z'] } });
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).tags).toEqual(['z']);
    await batch({ nodes: [a.id], patch: { objectType: null, seq: null } });
    const row = await db.node.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.objectType).toBeNull();
    expect(row.seq).toBeNull();
    await batch({ nodes: [a.id], patch: { seq: 9 } });
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).seq).toBe(9);
  });

  it('results come in request order, one per requested node, and a URN names a node like its PK', async () => {
    const [a, b, c] = [await makeNode('a'), await makeNode('b'), await makeNode('c')];
    const out = await batch({ nodes: ['hrn:node:upd332:mem:c', a.id, b.id], patch: { nodeType: 'info' } });
    expect(out.results.map((r: any) => r.ref)).toEqual(['hrn:node:upd332:mem:c', a.id, b.id]);
    expect(out.results.every((r: any) => r.status === 'UPDATED')).toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).nodeType).toBe('info');
  });

  it('is not all-or-nothing: a refused node does not undo or stop the others', async () => {
    const [a, c] = [await makeNode('a'), await makeNode('c')];
    const out = await batch({ nodes: [a.id, generateId(), c.id], patch: { nodeType: 'info' } });
    expect(out.results.map((r: any) => r.status)).toEqual(['UPDATED', 'UNAVAILABLE', 'UPDATED']);
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).nodeType).toBe('info');
  });
});

describe('#332 acceptance 1: every single-update gate applies per node, beside a writable node that is still UPDATED', () => {
  const ok = async () => makeNode('ok');
  const expectSkipped = async (nodeId: string, patch: Record<string, unknown>, code: string, ctx: Context = writer()) => {
    const good = await ok().catch(() => db.node.findFirstOrThrow({ where: { loc: 'ok', memoryId } }));
    const before = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const out = await batch({ nodes: [nodeId, good.id], patch }, ctx);
    expect(out.results[0]).toMatchObject({ status: 'SKIPPED', reason: code });
    expect(out.results[1].status).toBe('UPDATED');
    expect(await db.node.findUniqueOrThrow({ where: { id: nodeId } })).toEqual(before);
  };

  it('a memory the caller can read but not write: SKIPPED with the single update\'s code', async () => {
    const n = await makeNode('ro');
    const single = await errorOf(M.updateNode(null, { input: { ref: n.id, nodeType: 'info' } }, as(readerId)));
    const out = await batch({ nodes: [n.id], patch: { nodeType: 'info' } }, as(readerId));
    expect(out.results[0]).toMatchObject({ status: 'SKIPPED', reason: single.extensions.code });
    expect(out.results[0].reason).not.toBe('NODE_NOT_FOUND');
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).nodeType).toBe('note');
  });

  it('a governed kind (a review) is SKIPPED with the single update\'s code', async () => {
    const n = await makeNode('rev', { role: 'review' });
    const single = await errorOf(M.updateNode(null, { input: { ref: n.id, nodeType: 'info' } }, writer()));
    await expectSkipped(n.id, { nodeType: 'info' }, single.extensions.code);
  });

  it('a comment node is SKIPPED with the single update\'s code', async () => {
    const target = await makeNode('commented');
    const n = await M.createComment(null, { targetRef: target.id, body: 'feedback' }, writer());
    const single = await errorOf(M.updateNode(null, { input: { ref: n.id, nodeType: 'info' } }, writer()));
    await expectSkipped(n.id, { nodeType: 'info' }, single.extensions.code);
  });

  it('a chat message keeps its seq (the owned-family order gate): SKIPPED, nothing changes (A10)', async () => {
    const n = await makeNode('msg', { nodeType: 'chat-message', seq: 3 });
    const single = await errorOf(M.updateNode(null, { input: { ref: n.id, seq: 9 } }, writer()));
    expect(single.extensions.code).toBeTruthy();
    await expectSkipped(n.id, { seq: 9 }, single.extensions.code);
  });

  it('an encrypted memory with no session key is SKIPPED / SESSION_EXPIRED beside a plaintext node that is UPDATED (A11)', async () => {
    const enc = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'upd332:enc', name: 'enc', class: 'knowledge', isEncrypted: true, vectorIndexEnabled: false } });
    const key = parseDataKey(Buffer.alloc(32, 7).toString('base64'));
    const n = await db.node.create({ data: { id: generateId(), memoryId: enc.id, loc: 'e:1', name: 'Title e:1', nodeType: 'note', ...encryptNodeFieldsWithKey({ content: 'Body' }, key) } as never });
    sessionKeyCache.clear();
    await expectSkipped(n.id, { nodeType: 'info' }, 'SESSION_EXPIRED');
  });

  it('an encrypted memory with the key behaves as a plaintext one', async () => {
    const enc = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'upd332:enc2', name: 'enc2', class: 'knowledge', isEncrypted: true, vectorIndexEnabled: false } });
    const key = parseDataKey(Buffer.alloc(32, 9).toString('base64'));
    const n = await db.node.create({ data: { id: generateId(), memoryId: enc.id, loc: 'e:1', name: 'Title e:1', nodeType: 'note', ...encryptNodeFieldsWithKey({ content: 'Body' }, key) } as never });
    sessionKeyCache.set('upd332-session', enc.id, key, { memoryClass: 'private' });
    try {
      const out = await batch({ nodes: [n.id], patch: { nodeType: 'info' } }, { ...writer(), sessionId: 'upd332-session' } as Context);
      expect(out.results[0].status).toBe('UPDATED');
    } finally { sessionKeyCache.clear(); }
  });
});

describe('#332 acceptance 2 and A12: an unreadable node is indistinguishable from a missing one', () => {
  it('two UNAVAILABLE entries are byte-identical apart from the caller\'s own ref', async () => {
    const hidden = await makeNode('secret', {}, hiddenMemoryId);
    const missing = generateId();
    const out = await batch({ nodes: [hidden.id, missing], patch: { nodeType: 'info' } });
    const [h, m] = out.results;
    expect(h.status).toBe('UNAVAILABLE');
    expect({ ...h, ref: 'x' }).toEqual({ ...m, ref: 'x' });
    expect(h.reason ?? null).toBeNull();
    expect(h.revision ?? null).toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { id: hidden.id } })).nodeType).toBe('note');
  });

  it('a soft-deleted node is UNAVAILABLE too', async () => {
    const n = await makeNode('gone', { deletedAt: new Date() });
    const out = await batch({ nodes: [n.id], patch: { nodeType: 'info' } });
    expect(out.results[0]).toMatchObject({ status: 'UNAVAILABLE' });
  });

  it('the same unreadable node under a PK and a URN: two UNAVAILABLE entries, and the call succeeds', async () => {
    const hidden = await makeNode('secret', {}, hiddenMemoryId);
    const out = await batch({ nodes: [hidden.id, 'hrn:node:upd332-other:hidden:secret'], patch: { nodeType: 'info' } });
    expect(out.results.map((r: any) => r.status)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
  });

  it('the same readable node under a PK and a URN: the second reads UNCHANGED, the call succeeds, one revision', async () => {
    const n = await makeNode('a');
    const out = await batch({ nodes: [n.id, 'hrn:node:upd332:mem:a'], patch: { nodeType: 'info' } });
    expect(out.results.map((r: any) => r.status)).toEqual(['UPDATED', 'UNCHANGED']);
    expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(1);
  });

  it('in a dry run the second reference to one node also reads UNCHANGED, as in the real call', async () => {
    const n = await makeNode('a');
    const out = await batch({ nodes: [n.id, 'hrn:node:upd332:mem:a'], patch: { nodeType: 'info' }, dryRun: true });
    expect(out.results.map((r: any) => r.status)).toEqual(['WOULD_UPDATE', 'UNCHANGED']);
  });

  it('an old address held by two memories, one readable: the whole call is refused and nothing is written (A13)', async () => {
    const [a, b] = [await makeNode('a'), await makeNode('b', {}, hiddenMemoryId)];
    const other = await makeNode('plain');
    for (const n of [a, b]) {
      await db.urnAlias.create({ data: { id: generateId(), urn: 'upd332-old:mem:loc', entityType: 'NODE', entityId: n.id, reason: 'RENAME' } as never });
    }
    const before = await counts();
    const e = await errorOf(batch({ nodes: [other.id, 'hrn:node:upd332-old:mem:loc'], patch: { nodeType: 'info' } }));
    expect(e).toBeTruthy();
    expect(e.extensions?.code).not.toBe('NODE_NOT_FOUND');
    expect(await counts()).toEqual(before);
    expect((await db.node.findUniqueOrThrow({ where: { id: other.id } })).nodeType).toBe('note');
  });

  it('an old address held only by memories the caller cannot read is UNAVAILABLE (A13)', async () => {
    const [a, b] = [await makeNode('a', {}, hiddenMemoryId), await makeNode('b', {}, hiddenMemoryId)];
    for (const n of [a, b]) {
      await db.urnAlias.create({ data: { id: generateId(), urn: 'upd332-old:mem:loc', entityType: 'NODE', entityId: n.id, reason: 'RENAME' } as never });
    }
    const out = await batch({ nodes: ['hrn:node:upd332-old:mem:loc'], patch: { nodeType: 'info' } });
    expect(out.results[0]).toMatchObject({ status: 'UNAVAILABLE' });
  });
});

describe('#332 acceptance 3 and A15: the cap', () => {
  it('over the cap refuses the whole call naming max and count, and reads nothing', async () => {
    const refs = Array.from({ length: BATCH_UPDATE_MAX_NODES + 1 }, () => generateId());
    const e = await errorOf(batch({ nodes: refs, patch: { nodeType: 'info' } }, poisoned()));
    expect(e.extensions).toMatchObject({ code: 'NODE_BATCH_TOO_LARGE', max: BATCH_UPDATE_MAX_NODES, count: BATCH_UPDATE_MAX_NODES + 1 });
  });
  it('exactly the cap is accepted', async () => {
    const refs = Array.from({ length: BATCH_UPDATE_MAX_NODES }, () => generateId());
    const out = await batch({ nodes: refs, patch: { nodeType: 'info' } });
    expect(out.results).toHaveLength(BATCH_UPDATE_MAX_NODES);
  });
  it('the cap is 50', () => expect(BATCH_UPDATE_MAX_NODES).toBe(50));
});

describe('#332 acceptance 4 and A14: a dry run writes nothing', () => {
  it('reports the real call\'s statuses (WOULD_UPDATE for UPDATED), with no node, revision or usage row written', async () => {
    const [a, same, ro] = [await makeNode('a'), await makeNode('same', { nodeType: 'info' }), await makeNode('rev', { role: 'review' })];
    const hidden = await makeNode('secret', {}, hiddenMemoryId);
    const input = { nodes: [a.id, same.id, ro.id, hidden.id, generateId()], patch: { nodeType: 'info' } };
    const nodesBefore = await db.node.findMany({ orderBy: { id: 'asc' } });
    const before = await counts();
    const dry = await batch({ ...input, dryRun: true });
    expect(await counts()).toEqual(before);
    expect(await db.node.findMany({ orderBy: { id: 'asc' } })).toEqual(nodesBefore);
    expect(dry.dryRun).toBe(true);
    expect(dry.results.every((r: any) => r.revision == null)).toBe(true);
    const real = await batch(input);
    const map = (s: string) => (s === 'UPDATED' ? 'WOULD_UPDATE' : s);
    expect(dry.results.map((r: any) => ({ ref: r.ref, status: r.status, reason: r.reason ?? null })))
      .toEqual(real.results.map((r: any) => ({ ref: r.ref, status: map(r.status), reason: r.reason ?? null })));
    expect(real.results[0].status).toBe('UPDATED');
  });

  it('a dry run publishes no event, queues no embedding and leaves a seeded authorship stamp untouched', async () => {
    const a = await makeNode('a', { ...STAMP });
    const before = await db.node.findUniqueOrThrow({ where: { id: a.id } });
    const dry = await batch({ nodes: [a.id], patch: { tags: ['t'] }, dryRun: true });
    expect(dry.results[0].status).toBe('WOULD_UPDATE');
    expect(await db.node.findUniqueOrThrow({ where: { id: a.id } })).toEqual(before);
    expect(vi.mocked(publishNodeWritten)).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueNodeEmbedding)).not.toHaveBeenCalled();
    // The same change for real does announce, so the two assertions above can fail.
    await batch({ nodes: [a.id], patch: { tags: ['t'] } });
    expect(vi.mocked(publishNodeWritten)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueNodeEmbedding)).toHaveBeenCalledTimes(1);
  });
});

describe('#332 acceptance 6: refused before any read', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['a field outside the closed list', { nodes: [generateId()], patch: { nodeType: 'info', content: 'x' } }, 'BAD_USER_INPUT'],
    ['an empty patch', { nodes: [generateId()], patch: {} }, 'BAD_USER_INPUT'],
    ['an identical duplicate reference', { nodes: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], patch: { nodeType: 'info' } }, 'BAD_USER_INPUT'],
    ['an empty list', { nodes: [], patch: { nodeType: 'info' } }, 'BAD_USER_INPUT'],
    ['an invalid nodeType', { nodes: [generateId()], patch: { nodeType: '' } }, 'BAD_USER_INPUT'],
    ['a NUL in a tag', { nodes: [generateId()], patch: { tags: ['a\u0000b'] } }, 'BAD_USER_INPUT'],
    ['a missing reason', { nodes: [generateId()], patch: { nodeType: 'info' }, reason: '' }, 'BAD_USER_INPUT'],
    ['an unqualified reference', { nodes: ['not-a-urn'], patch: { nodeType: 'info' } }, 'URN_NOT_QUALIFIED'],
    ['a seq beyond 32 bits', { nodes: [generateId()], patch: { seq: 2147483648 } }, 'BAD_USER_INPUT'],
    ['a null nodeType', { nodes: [generateId()], patch: { nodeType: null } }, 'BAD_USER_INPUT'],
  ];
  it.each(cases)('%s', async (_name, input, code) => {
    const e = await errorOf(batch(input, poisoned()));
    expect(e.extensions?.code).toBe(code);
  });
});

describe('#332 authoring (cor:dmo:060:16, :17; A9)', () => {
  it('a node whose role rule names an author task is SKIPPED; the ungoverned node beside it is UPDATED', async () => {
    const task = await makeNode('task', { isRunnable: true, revSeq: 3 });
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: task.id, authorTaskRequired: true } });
    const governed = await makeNode('guide', { role: 'guide' });
    const plain = await makeNode('plain');
    const single = await errorOf(M.updateNode(null, { input: { ref: governed.id, nodeType: 'info' } }, writer()));
    const out = await batch({ nodes: [governed.id, plain.id], patch: { nodeType: 'info' } });
    expect(out.results[0]).toMatchObject({ status: 'SKIPPED', reason: single.extensions.code });
    expect(out.results[1].status).toBe('UPDATED');
    expect((await db.node.findUniqueOrThrow({ where: { id: governed.id } })).nodeType).toBe('note');
  });
});

describe('#332 authorship stamp on a changed ungoverned node', () => {
  it.each([
    ['nodeType', { nodeType: 'info' }],
    ['tags', { tags: ['t'] }],
    ['objectType', { objectType: 'thing' }],
  ])('a %s change clears a seeded stamp (reads unknown)', async (_f, patch) => {
    const a = await makeNode('a', { ...STAMP });
    expect((await batch({ nodes: [a.id], patch })).results[0].status).toBe('UPDATED');
    expect(await stampOf(a.id)).toEqual(NO_STAMP);
  });

  it('a seq-only change keeps the seeded stamp: seq is ordering, not authored content', async () => {
    const a = await makeNode('a', { ...STAMP });
    expect((await batch({ nodes: [a.id], patch: { seq: 5 } })).results[0].status).toBe('UPDATED');
    expect(await stampOf(a.id)).toEqual(STAMP);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).seq).toBe(5);
  });
});

describe('#332 a server fault is not reported as a refusal', () => {
  it('fails the call loudly, logs the node id and the nodes already handled, and never reports SKIPPED', async () => {
    const [a, b] = [await makeNode('a'), await makeNode('b')];
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(publishNodeWritten).mockImplementationOnce(() => { throw new Error('boom after commit'); });
    try {
      const e = await errorOf(batch({ nodes: [a.id, b.id], patch: { nodeType: 'info' } }));
      expect(e.message).toBe('boom after commit');
      // The fault struck after node a committed: the write is real, which is why it must not read as a refusal.
      expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('info');
      expect((await db.node.findUniqueOrThrow({ where: { id: b.id } })).nodeType).toBe('note');
      const line = String(log.mock.calls.map((c) => c[0]).find((m) => String(m).includes('updateNodes: unexpected failure')));
      expect(line).toContain(a.id);
    } finally { log.mockRestore(); }
  });
});

// The App install memory half of this concealment is pinned in `resolvers.updateNodes6972.test.ts` (item 4).
describe('#332 a writer who may not read the content learns nothing from the outcomes (security F1, #2206)', () => {
  it('a platform admin on a user-owned Agent\'s system memory: a matching and a differing value answer alike, real run and dry run', async () => {
    const admin = await db.user.create({ data: { handle: 'upd332-padmin', email: 'upd332-padmin@example.test', roles: ['ADMIN'] } });
    const owner = await db.user.create({ data: { handle: 'upd332-aowner', email: 'upd332-aowner@example.test' } });
    const agent = await M.createAgent({}, { name: 'Personal 332' }, { workerCredential: null, db, userId: owner.id, roles: [] } as Context);
    const sys = agent.systemMemoryId as string;
    const same = await makeNode('same', { nodeType: 'info', tags: ['x'] }, sys);
    const differs = await makeNode('differs', { nodeType: 'note', tags: ['y'] }, sys);
    const ctx = { db, userId: admin.id, roles: ['ADMIN'] } as Context;
    // The admin may write this memory (cor:dmo:050:13), so the single update is allowed for them: that is the premise.
    for (const dryRun of [true, false]) {
      const out = await batch({ nodes: [same.id, differs.id], patch: { nodeType: 'info', tags: ['x'] }, dryRun }, ctx);
      expect(out.results.map((r: any) => ({ status: r.status, reason: r.reason ?? null, revision: r.revision ?? null })), `dryRun=${dryRun}`)
        .toEqual([{ status: 'UNAVAILABLE', reason: null, revision: null }, { status: 'UNAVAILABLE', reason: null, revision: null }]);
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: differs.id } })).nodeType).toBe('note');
  });
});

describe('#332 the caller must be identified', () => {
  it('a context with no caller is refused before any read', async () => {
    const e = await errorOf(batch({ nodes: [generateId()], patch: { nodeType: 'info' } }, { db: poisoned().db } as Context));
    expect(e.extensions?.code).toBeTruthy();
  });
});
