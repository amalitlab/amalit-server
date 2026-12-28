/**
 * #6641 (ruling QLZ A, Holger 2026-12-15: "Return the node everywhere, and keep doing so after data has its own addresses"):
 * a node read through its `#data` address returns the node itself, on GraphQL `node(ref:)` and `nodeBatch(refs:)` as on MCP
 * `amalit_get_node` / `amalit_get_nodes` (cor:api:040:01, cor:urn:010:04). Reads only: a write through such an address
 * still never acts on the whole node.
 *
 * What is pinned, per the gate's acceptance:
 *   1. `<node>#data` returns the node on the single and the batch read.
 *   2. A stored loc that is LITERALLY `<loc>#data` wins over the parent; a moved address and an inherited node follow the
 *      same order (literal first, then the parent).
 *   3. The read gate runs on the resolved parent: an unreadable parent answers exactly as a missing one (cor:api:040:03).
 *   4. The batch echoes the caller's own string (`#data` included) in `unavailable`, and a node named both plainly and with
 *      `#data` is returned once.
 *   5. A GraphQL write through a `#data` address does not act on the parent.
 *   6. An unregistered fragment (`#x`) stays not found / unavailable (no change).
 * The MCP pins record the behaviour that transport already had.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { splitNodeUrn, UrnNotQualifiedError } from '../../shared/lib/urn.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { Role } from '../../generated/prisma/index.js';

type Resolver = (p: unknown, a: unknown, c: Context) => Promise<any>;
const Q = resolvers.Query as unknown as Record<string, Resolver>;
const M = resolvers.Mutation as unknown as Record<string, Resolver>;

let org: { id: string; urn: string };
let mem: { id: string; urn: string };
let admin: string;
let outsider: string;
// #8235: a counter, not Math.random, so a failing run's names are the same on the next run.
let seq = 0;

const ctx = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles } as Context);
const adminCtx = () => ctx(admin, ['ADMIN']);
const urn = (loc: string, memUrn = mem.urn) => `hrn:node:${memUrn}:${loc}`;

async function node(loc: string, content: string, memoryId = mem.id) {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content } });
}

const read = (ref: string, c: Context = adminCtx()) => Q.node({}, { ref }, c);
const batch = (refs: string[], c: Context = adminCtx()) => Q.nodeBatch({}, { refs }, c);
// A write's refusal, as the caller sees it: its code and its message.
const refusal = (e: Error & { extensions?: { code?: unknown } }) => ({ code: e.extensions?.code ?? e.constructor.name, message: e.message });
// A write resolves `<node>#data` as a literal loc through the shared resolveNodeRef, which names no node: not found.
const WRITE_REFUSAL = { code: 'NODE_NOT_FOUND', message: 'Node not found' };

// #8235: typed, not cast: a field AuthContext lacks, or a role that is not a Role, fails tsc here.
const mcpAuth = (userId: string, roles: Role[]): AuthContext => ({ workerCredential: null, userId, roles, clientId: `user:${userId}` });
const mcpGet = (ref: string, userId = admin, roles: Role[] = ['ADMIN']) =>
  createTestableMcpServer(mcpAuth(userId, roles)).callToolText('amalit_get_node', { urn: ref });
const mcpGetMany = (refs: string[], userId = admin, roles: Role[] = ['ADMIN']) =>
  createTestableMcpServer(mcpAuth(userId, roles)).callToolText('amalit_get_nodes', { refs });

beforeEach(async () => {
  await cleanDb(db);
  const n = ++seq;
  org = await db.organization.create({ data: { name: 'Frag', urn: `frag6641-${n}.example` }, select: { id: true, urn: true } });
  admin = (await db.user.create({ data: { handle: `frag-admin-${n}`, roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  outsider = (await db.user.create({ data: { handle: `frag-outsider-${n}`, roles: ['READER'] } })).id;
  mem = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'kb' }, adminCtx()) as { id: string; urn: string };
});

describe('#6641 GraphQL: a #data address reads the node (acceptance 1)', () => {
  it('node(ref:) returns the parent node for <node>#data', async () => {
    const topic = await node('topic', 'TOPIC');
    const got = await read(`${urn('topic')}#data`);
    expect(got?.id).toBe(topic.id);
  });

  it('nodeBatch(refs:) returns the parent node for <node>#data, and lists nothing unavailable', async () => {
    const topic = await node('topic', 'TOPIC');
    const got = await batch([`${urn('topic')}#data`]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([topic.id]);
    expect(got.unavailable).toEqual([]);
  });

  it('the batch keeps the caller order around a #data ref', async () => {
    const a = await node('a', 'A');
    const b = await node('b', 'B');
    const got = await batch([urn('b'), `${urn('a')}#data`]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([b.id, a.id]);
  });
});

describe('#6641 GraphQL: memoryRef does not change the #data reading (acceptance 1)', () => {
  // A URN given with `memoryRef` is read as a URN, so its `#data` reads the node as without one;
  // a bare loc under `memoryRef` names no URN fragment, so it is read literally and has no parent.
  it('node(ref: <URN>#data, memoryRef:) returns the node', async () => {
    const topic = await node('topic', 'TOPIC');
    expect((await Q.node({}, { ref: `${urn('topic')}#data`, memoryRef: mem.id }, adminCtx()))?.id).toBe(topic.id);
  });

  it('node(ref: <loc>#data, memoryRef:) reads the loc literally and has no parent', async () => {
    await node('topic', 'TOPIC');
    const literal = await node('lit#data', 'LITERAL');
    expect(await Q.node({}, { ref: 'topic#data', memoryRef: mem.id }, adminCtx())).toBeNull();
    expect((await Q.node({}, { ref: 'lit#data', memoryRef: mem.id }, adminCtx()))?.id).toBe(literal.id);
  });
});

describe('#6641 GraphQL: literal loc first, then the parent (acceptance 2)', () => {
  it('a stored loc that is literally <loc>#data wins over the parent, on both reads', async () => {
    await node('lit', 'PARENT');
    const literal = await node('lit#data', 'LITERAL');
    expect((await read(urn('lit#data')))?.id).toBe(literal.id);
    expect((await batch([urn('lit#data')])).nodes.map((x: { id: string }) => x.id)).toEqual([literal.id]);
  });

  // Ordinary moves record no alias since #6252; an old address resolves only through an alias recorded before it, which is
  // seeded here as src/modules/core/lib/nodeMoveAlias.test.ts seeds one.
  const seedAlias = (nodeId: string, oldLoc: string) =>
    db.urnAlias.create({ data: { urn: `${mem.urn}:${oldLoc}`, entityType: 'NODE', entityId: nodeId, reason: 'RENAME' } });

  it('a moved node is found through its old #data address', async () => {
    const moved = await node('new', 'MOVED');
    await seedAlias(moved.id, 'old');
    expect((await read(urn('old')))?.id).toBe(moved.id); // control: the plain old address resolves
    expect((await read(`${urn('old')}#data`))?.id).toBe(moved.id);
    const got = await batch([`${urn('old')}#data`]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([moved.id]);
  });

  it('a moved node whose old address was literally <loc>#data is found by that literal address before the parent', async () => {
    // The literal address names a node (through its old address), so that is the node the caller meant: the whole literal
    // read (live row, moved node, inherited node) comes before the parent address is read at all.
    await node('mv', 'PARENT');
    const literal = await node('mv-elsewhere', 'LITERAL');
    await seedAlias(literal.id, 'mv#data');
    expect((await read(urn('mv#data')))?.id).toBe(literal.id);
    expect((await batch([urn('mv#data')])).nodes.map((x: { id: string }) => x.id)).toEqual([literal.id]);
  });
});

describe('#6641 GraphQL: an inherited node through a #data address (acceptance 2)', () => {
  let reader: string;
  let base: { id: string; mem: string; memUrn: string };
  let child: { id: string; mem: string; memUrn: string };
  let releaseId: string;

  async function agent(slug: string, extendsId?: string) {
    const memUrn = `${org.urn}:${slug}-system`;
    const m = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: memUrn } });
    const a = await db.agent.create({
      data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: m.id, extendsAgentId: extendsId ?? null },
    });
    return { id: a.id, mem: m.id, memUrn };
  }

  beforeEach(async () => {
    reader = (await db.user.create({ data: { handle: `frag-reader-${generateId()}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    base = await agent('engineer');
    child = await agent('backend-engineer', base.id);
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    releaseId = (await node('processes:release', 'INHERITED', base.mem)).id;
  });

  it('node(ref:) and nodeBatch read the base node through the child address with #data', async () => {
    const ref = `${urn('processes:release', child.memUrn)}#data`;
    const single = await read(ref, ctx(reader));
    expect(single?.id).toBe(releaseId);
    expect(single?.inheritedFrom).toBeTruthy();
    const got = await batch([ref], ctx(reader));
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([releaseId]);
  });

  it('the literal read does not strip #data for its inherited step: the parent address is read whole, its moved node before the base', async () => {
    // The base passes `y` down; the child's own `y` moved to `y-moved` (an alias recorded before #6252). The plain child address
    // reads the moved node, not the base's, and so must `y#data`: the literal `y#data` names nothing at any step, so the parent
    // address `y` is read in full. An inherited step that stripped the fragment would answer the base's `y` first.
    const baseY = await node('y', 'BASE-Y', base.mem);
    const moved = await node('y-moved', 'CHILD-Y', child.mem);
    await db.urnAlias.create({ data: { urn: `${child.memUrn}:y`, entityType: 'NODE', entityId: moved.id, reason: 'RENAME' } });
    expect((await read(urn('y', child.memUrn), ctx(reader)))?.id).toBe(moved.id); // control: the plain address
    const ref = `${urn('y', child.memUrn)}#data`;
    expect((await read(ref, ctx(reader)))?.id).toBe(moved.id);
    expect((await read(ref, ctx(reader)))?.id).not.toBe(baseY.id);
    expect((await batch([ref], ctx(reader))).nodes.map((x: { id: string }) => x.id)).toEqual([moved.id]);
  });
});

describe('#6641 GraphQL: the gate runs on the resolved parent (acceptance 3, cor:api:040:03)', () => {
  it('a literal <loc>#data node the caller cannot read answers as missing, so the readable parent is returned, on both reads', async () => {
    // The old address `gl#data` (an alias recorded before #6252) names a node now in a memory of another organization; `gl` is
    // live and readable. Serving nothing would tell the caller the unreadable node exists; the parent is what it would get if
    // that node did not exist at all.
    const member = (await db.user.create({ data: { handle: `frag-member-${generateId()}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
    const other = await db.organization.create({ data: { name: 'Other', urn: `other6641-${generateId()}.example` }, select: { id: true, urn: true } });
    const foreign = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: other.id, name: 'f', urn: `${other.urn}:f` } });
    const hidden = await node('hidden', 'HIDDEN', foreign.id);
    await db.urnAlias.create({ data: { urn: `${mem.urn}:gl#data`, entityType: 'NODE', entityId: hidden.id, reason: 'RENAME' } });
    const gl = await node('gl', 'GL');
    expect((await read(urn('gl'), ctx(member)))?.id).toBe(gl.id); // control: the member reads the parent
    expect((await read(urn('gl#data'), ctx(member)))?.id).toBe(gl.id);
    const got = await batch([urn('gl#data')], ctx(member));
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([gl.id]);
    expect(got.unavailable).toEqual([]);
    expect((await read(urn('gl#data')))?.id).toBe(hidden.id); // control: a caller who reads it gets the literal node
  });

  it('an unreadable parent answers exactly as a missing one, on the single read', async () => {
    await node('secret', 'SECRET');
    expect(await read(`${urn('secret')}#data`, ctx(outsider))).toBeNull();
    expect(await read(`${urn('never')}#data`, ctx(outsider))).toBeNull();
  });

  it('an unreadable parent answers exactly as a missing one, on the batch read, echoing the caller\'s own string', async () => {
    await node('secret', 'SECRET');
    const denied = await batch([`${urn('secret')}#data`], ctx(outsider));
    const missing = await batch([`${urn('never')}#data`], ctx(outsider));
    expect(denied.nodes).toEqual([]);
    expect(denied.unavailable).toEqual([`${urn('secret')}#data`]);
    expect(JSON.stringify({ ...denied, unavailable: denied.unavailable.map((r: string) => r.replaceAll('secret', 'X')) }))
      .toBe(JSON.stringify({ ...missing, unavailable: missing.unavailable.map((r: string) => r.replaceAll('never', 'X')) }));
  });

  // cor:api:040:03: refs naming one denied node twice must each be listed, as two refs naming nothing are. Deduping
  // them on the resolved id before the gate listed one ref, which told the caller the two named one existing node.
  it('a denied node named plainly and by #data lists both refs, as a missing node named twice does', async () => {
    await node('secret', 'SECRET');
    const denied = await batch([urn('secret'), `${urn('secret')}#data`], ctx(outsider));
    const missing = await batch([urn('never'), `${urn('never')}#data`], ctx(outsider));
    expect(denied.nodes).toEqual([]);
    expect(denied.unavailable).toEqual([urn('secret'), `${urn('secret')}#data`]);
    expect(missing.unavailable).toEqual([urn('never'), `${urn('never')}#data`]);
    // The reverse order too.
    const deniedRev = await batch([`${urn('secret')}#data`, urn('secret')], ctx(outsider));
    const missingRev = await batch([`${urn('never')}#data`, urn('never')], ctx(outsider));
    expect(deniedRev.unavailable).toEqual([`${urn('secret')}#data`, urn('secret')]);
    expect(missingRev.unavailable).toEqual([`${urn('never')}#data`, urn('never')]);
  });

  it('a denied node named by URN and by id lists both refs, as a missing URN and a missing id do', async () => {
    const secret = await node('secret', 'SECRET');
    const ghost = generateId();
    const denied = await batch([urn('secret'), secret.id], ctx(outsider));
    const missing = await batch([urn('never'), ghost], ctx(outsider));
    expect(denied.unavailable).toEqual([urn('secret'), secret.id]);
    expect(missing.unavailable).toEqual([urn('never'), ghost]);
  });

  it('unavailable keeps the caller order whether a ref is denied or missing', async () => {
    await node('secret', 'SECRET');
    expect((await batch([urn('secret'), urn('never')], ctx(outsider))).unavailable).toEqual([urn('secret'), urn('never')]);
    expect((await batch([urn('never'), urn('secret')], ctx(outsider))).unavailable).toEqual([urn('never'), urn('secret')]);
  });
});

describe('#6641 GraphQL batch: echo and once-only (acceptance 4)', () => {
  it('a missing #data ref is echoed under the caller\'s own string', async () => {
    await node('here', 'HERE');
    const got = await batch([`${urn('here')}#data`, `${urn('gone')}#data`]);
    expect(got.unavailable).toEqual([`${urn('gone')}#data`]);
  });

  it('a node named both plainly and with #data is returned once, in the first position', async () => {
    const topic = await node('topic', 'TOPIC');
    const other = await node('other', 'OTHER');
    const got = await batch([`${urn('topic')}#data`, urn('other'), urn('topic'), topic.id]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([topic.id, other.id]);
    expect(got.unavailable).toEqual([]);
  });
});

describe('#6641 GraphQL batch: the first ref naming a node is the one echoed (acceptance 4)', () => {
  // A node named twice is echoed in `omitted` under the FIRST ref that named it. Two nodes of
  // 600 kB each pass the 1 MB response cap, so the second is omitted.
  it('omitted echoes the first of a node\'s refs', async () => {
    const big = 'x'.repeat(600_000);
    await node('first', big);
    await node('second', big);
    const got = await batch([urn('first'), `${urn('second')}#data`, urn('second')]);
    expect(got.truncated).toBe(true);
    expect(got.omitted).toEqual([`${urn('second')}#data`]);
  });
});

describe('#6641 GraphQL: a write through a #data address does not act on the parent (acceptance 5)', () => {
  it('deleteNode(nodeRef: <node>#data) leaves the node in place', async () => {
    const topic = await node('topic', 'TOPIC');
    const out = await M.deleteNode({}, { nodeRef: `${urn('topic')}#data` }, adminCtx()).then(() => 'deleted', refusal);
    expect(out).toEqual(WRITE_REFUSAL);
    const row = await db.node.findUnique({ where: { id: topic.id } });
    expect(row?.deletedAt ?? null).toBeNull();
  });

  it('updateNode(ref: <node>#data) leaves the node unchanged', async () => {
    const topic = await node('topic', 'TOPIC');
    const out = await M.updateNode({}, { input: { ref: `${urn('topic')}#data`, content: 'CHANGED' } }, adminCtx()).then(() => 'updated', refusal);
    expect(out).toEqual(WRITE_REFUSAL);
    expect((await db.node.findUnique({ where: { id: topic.id } }))?.content).toBe('TOPIC');
  });

  it('moveNode(sourceRef: <node>#data) leaves the node where it is', async () => {
    const topic = await node('topic', 'TOPIC');
    const out = await M.moveNode({}, { sourceRef: `${urn('topic')}#data`, targetUrn: urn('elsewhere') }, adminCtx()).then(() => 'moved', refusal);
    expect(out).toEqual(WRITE_REFUSAL);
    expect((await db.node.findUnique({ where: { id: topic.id } }))?.loc).toBe('topic');
    // Control: the same target takes the plain address, so the refusal above came from the #data source, not the target.
    await M.moveNode({}, { sourceRef: urn('topic'), targetUrn: urn('elsewhere') }, adminCtx());
    expect((await db.node.findUnique({ where: { id: topic.id } }))?.loc).toBe('elsewhere');
  });
});

describe('#6641 GraphQL: an unregistered fragment stays not found (acceptance 6)', () => {
  it('node(ref:) is null and nodeBatch lists it unavailable', async () => {
    await node('topic', 'TOPIC');
    expect(await read(`${urn('topic')}#x`)).toBeNull();
    const got = await batch([`${urn('topic')}#x`]);
    expect(got.nodes).toEqual([]);
    expect(got.unavailable).toEqual([`${urn('topic')}#x`]);
  });
});

describe('#6641 MCP (existing behaviour, recorded): the same addresses', () => {
  it('#data reads the parent on amalit_get_node and amalit_get_nodes', async () => {
    await node('topic', 'TOPIC-BODY');
    for (const text of [await mcpGet(`${urn('topic')}#data`), await mcpGetMany([`${urn('topic')}#data`])]) {
      expect(text).toContain('TOPIC-BODY');
    }
  });

  it('a literal <loc>#data row wins over the parent on both MCP reads', async () => {
    await node('lit', 'PARENT-BODY');
    await node('lit#data', 'LITERAL-BODY');
    for (const text of [await mcpGet(urn('lit#data')), await mcpGetMany([urn('lit#data')])]) {
      expect(text).toContain('LITERAL-BODY');
      expect(text).not.toContain('PARENT-BODY');
    }
  });

  it('#x is not found on amalit_get_node and unavailable on amalit_get_nodes', async () => {
    await node('topic', 'TOPIC-BODY');
    expect(await mcpGet(`${urn('topic')}#x`)).not.toContain('TOPIC-BODY');
    const many = await mcpGetMany([`${urn('topic')}#x`]);
    expect(many).not.toContain('TOPIC-BODY');
    expect(many).toContain(`${urn('topic')}#x`);
  });

  it('an unreadable parent through #data answers as a missing one on both MCP reads', async () => {
    await node('secret', 'SECRET-BODY');
    const denied = await mcpGet(`${urn('secret')}#data`, outsider, ['READER']);
    const missing = await mcpGet(`${urn('never')}#data`, outsider, ['READER']);
    expect(denied).not.toContain('SECRET-BODY');
    expect(denied).toBe(missing);
    const deniedMany = await mcpGetMany([`${urn('secret')}#data`], outsider, ['READER']);
    expect(deniedMany).not.toContain('SECRET-BODY');
    expect(deniedMany.replaceAll('secret', 'X')).toBe((await mcpGetMany([`${urn('never')}#data`], outsider, ['READER'])).replaceAll('never', 'X'));
  });
});

describe('#8234: the loc as given keeps every fragment', () => {
  // The inherited lookups put a URN's fragment back on its loc. The strict split they use refuses an empty fragment, so a
  // trailing `#` is never silently dropped from the loc: the read answers as for any address the split refuses.
  it('the strict node split refuses an empty fragment', () => {
    expect(() => splitNodeUrn(urn('a#'))).toThrow(UrnNotQualifiedError);
    expect(splitNodeUrn(`${urn('a')}#data`).fragment).toBe('data');
  });

  // Through a read: the inherited lookups use `memoryAndLocAsGiven`, which rests on that strict split, so an address with an
  // empty fragment answers as a missing node, on the single and the batch read, and never as the node `a`.
  it('a trailing # is never read as the plain address, on node(ref:) and nodeBatch', async () => {
    const plain = await node('a', 'A');
    expect((await read(urn('a')))?.id).toBe(plain.id); // control: the plain address reads
    const single = await read(urn('a#')).then((n) => n?.id ?? null, refusal);
    const batched = await batch([urn('a#')]).then((b) => b.nodes.map((n: { id: string }) => n.id), refusal);
    expect(single).toBeNull();
    expect(batched).toEqual([]);
    expect((await batch([urn('a')])).nodes.map((n: { id: string }) => n.id)).toEqual([plain.id]); // control: the plain address reads
  });
});

describe('#8234 GraphQL: a soft-deleted row through a #data address', () => {
  it('a soft-deleted parent answers as a missing one, on both reads', async () => {
    const gone = await node('gone', 'GONE');
    await db.node.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    expect(await read(`${urn('gone')}#data`)).toBeNull();
    const got = await batch([`${urn('gone')}#data`]);
    expect(got.nodes).toEqual([]);
    expect(got.unavailable).toEqual([`${urn('gone')}#data`]);
  });

  it('a soft-deleted literal <loc>#data row is passed over for the live parent, on both reads', async () => {
    const parent = await node('lit', 'PARENT');
    const literal = await node('lit#data', 'LITERAL');
    await db.node.update({ where: { id: literal.id }, data: { deletedAt: new Date() } });
    expect((await read(urn('lit#data')))?.id).toBe(parent.id);
    const got = await batch([urn('lit#data')]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([parent.id]);
    expect(got.unavailable).toEqual([]);
  });
});

describe('#8234 GraphQL: nodeBatch memory + locPrefix reads #data literally', () => {
  // The prefix form names locs, not node URNs, so it has no fragment: a prefix ending in `#data` matches only locs that
  // literally start with it, and never falls back to the parent's subtree.
  it('a prefix ending in #data lists only the literal locs under it', async () => {
    await node('topic', 'TOPIC');
    await node('topic:child', 'CHILD');
    const literal = await node('lit#data', 'LITERAL');
    expect((await Q.nodeBatch({}, { memory: mem.id, locPrefix: 'topic#data' }, adminCtx())).nodes).toEqual([]);
    const got = await Q.nodeBatch({}, { memory: mem.id, locPrefix: 'lit#data' }, adminCtx());
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([literal.id]);
  });

  it('refs together with memory + locPrefix is refused, a #data ref included', async () => {
    const topic = await node('topic', 'TOPIC');
    // Controls: each form alone succeeds, so the refusal below is the combination and nothing else.
    const refsOnly = await Q.nodeBatch({}, { refs: [`${urn('topic')}#data`] }, adminCtx());
    expect(refsOnly.nodes.map((x: { id: string }) => x.id)).toEqual([topic.id]);
    const prefixOnly = await Q.nodeBatch({}, { memory: mem.id, locPrefix: 'topic' }, adminCtx());
    expect(prefixOnly.nodes.map((x: { id: string }) => x.id)).toEqual([topic.id]);
    const out = await Q.nodeBatch({}, { refs: [`${urn('topic')}#data`], memory: mem.id, locPrefix: 'topic' }, adminCtx()).then(() => 'read', refusal);
    expect(out).toEqual({ code: 'BAD_USER_INPUT', message: expect.stringContaining('EITHER `refs`') });
  });
});

describe('#8435 GraphQL: nodeBatch answers a #data ref exactly as node(ref:) does (cor:api:040:01, cor:api:040:03, cor:urn:030:02)', () => {
  // The parent address `amb` is an old address recorded for two live nodes (cor:urn:030:02). The literal address is read
  // first, as the single read reads it; the parent decides only when the literal misses, and then its answer is the single
  // read's answer at the batch level: a readable claimant refuses the whole batch, none readable lists the ref unavailable.
  const ambiguousParent = async (memoryId = mem.id) => {
    const one = await node('one', 'ONE', memoryId);
    const two = await node('two', 'TWO', memoryId);
    for (const n of [one, two]) {
      await db.urnAlias.create({ data: { urn: `${mem.urn}:amb`, entityType: 'NODE', entityId: n.id, reason: 'RENAME' } });
    }
  };

  it('a literal hit is returned whatever the parent lookup does: an ambiguous parent fails neither the batch nor its other refs', async () => {
    await ambiguousParent();
    const literal = await node('amb#data', 'LITERAL');
    const other = await node('other', 'OTHER');
    expect((await read(urn('amb#data')))?.id).toBe(literal.id); // the single read
    const got = await batch([urn('amb#data'), urn('other')]);
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([literal.id, other.id]);
    expect(got.unavailable).toEqual([]);
    // Control: the parent address alone is ambiguous to this caller.
    expect(await batch([urn('amb')]).then(() => 'read', refusal)).toMatchObject({ code: 'AmbiguousLegacyUrnError' });
  });

  it('a literal miss with a parent ambiguous to a caller who reads a claimant refuses the whole batch, as the single read refuses the ref', async () => {
    await ambiguousParent();
    await node('other', 'OTHER');
    const single = await read(urn('amb#data')).then(() => 'read', refusal);
    expect(single).toMatchObject({ code: 'AmbiguousLegacyUrnError', message: expect.stringContaining('AMBIGUOUS_LEGACY_URN') });
    expect(await batch([urn('amb#data')]).then(() => 'read', refusal)).toEqual(single);
    expect(await batch([urn('other'), urn('amb#data')]).then(() => 'read', refusal)).toEqual(single);
    // Control: the parent address alone refuses the same way.
    expect(await batch([urn('amb')]).then(() => 'read', refusal)).toEqual(single);
  });

  it('a literal row the caller cannot read is a miss: an ambiguous parent with a readable claimant refuses the whole batch, as the single read refuses the ref', async () => {
    // The live row `amb#data` is in this memory, which the reader cannot read; the old address `amb` is recorded for two nodes
    // in another organization's memory, which the reader does read. The literal resolves but the gate does not admit it, so it
    // is a miss and the parent decides (cor:api:040:01, cor:api:040:03, cor:urn:030:02).
    const otherOrg = await db.organization.create({ data: { name: 'Other', urn: `other8435-${generateId()}.example` }, select: { id: true, urn: true } });
    const reader = (await db.user.create({ data: { handle: `frag-reader-${generateId()}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: reader, role: 'READER' } });
    const theirs = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: otherOrg.id, name: 't', urn: `${otherOrg.urn}:t` } });
    await ambiguousParent(theirs.id);
    const literal = await node('amb#data', 'LITERAL');
    const visible = await node('visible', 'VISIBLE', theirs.id);
    expect((await read(urn('amb#data')))?.id).toBe(literal.id); // control: a caller who reads this memory gets the literal node
    const single = await read(urn('amb#data'), ctx(reader)).then(() => 'read', refusal);
    expect(single).toMatchObject({ code: 'AmbiguousLegacyUrnError', message: expect.stringContaining('AMBIGUOUS_LEGACY_URN') });
    expect(await batch([urn('amb#data')], ctx(reader)).then(() => 'read', refusal)).toEqual(single);
    expect(await batch([urn('visible', theirs.urn), urn('amb#data')], ctx(reader)).then(() => 'read', refusal)).toEqual(single);
  });

  it('a literal miss with a parent whose claimants the caller reads none of lists the caller\'s own #data string unavailable and returns the other refs', async () => {
    const member = (await db.user.create({ data: { handle: `frag-member-${generateId()}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
    const otherOrg = await db.organization.create({ data: { name: 'Other', urn: `other8435-${generateId()}.example` }, select: { id: true, urn: true } });
    const foreign = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: otherOrg.id, name: 'f', urn: `${otherOrg.urn}:f` } });
    await ambiguousParent(foreign.id);
    const mine = await node('mine', 'MINE');
    expect(await read(urn('amb#data'), ctx(member))).toBeNull(); // the single read answers as a missing ref
    const got = await batch([urn('amb#data'), urn('mine')], ctx(member));
    expect(got.nodes.map((x: { id: string }) => x.id)).toEqual([mine.id]);
    expect(got.unavailable).toEqual([urn('amb#data')]);
  });
});
