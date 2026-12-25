/**
 * #8194 (ruling QLZ A; hrn:node:hadronmemory.com:specs:cor:api:040:01):
 * MCP `amalit_get_node` and `amalit_get_nodes` read an INHERITED node through its `#data` address, as GraphQL `node(ref:)`
 * does (#6641). An Agent's system memory reads through to its base (cor:dmo:050:14); the inherited step tried only the
 * literal loc (`<loc>#data`), so the base's `<loc>` was never read.
 *
 * Pinned, per the gate on #8194 and its spec FIT condition:
 *   1. The issue's repro table: the child's address of a base node, with and without `#data`, returns the base node on both tools.
 *   2. The literal loc first: a base row whose loc is literally `<loc>#data` wins over the base's `<loc>`.
 *   3. The child's own moved node still beats the base's inherited one through `#data`, as through the plain address.
 *   4. The inherited read's own access rule decides: a caller who cannot read the child answers exactly as for a missing loc.
 *   5. An unregistered fragment (`#x`) of an inherited node stays not found / unavailable: only a registered fragment
 *      decomposes with a `literalLoc` (pinned in src/modules/core/lib/splitNodeUrnTolerant.test.ts, #8235 item 6), so only
 *      `#data` reaches the parent fallback.
 *   6. The fragment notice: present when the read fell back to the parent loc, absent when the literal row matched.
 * #8235 (the two tools' lookup is one helper, `inheritedNodeAtRef`; its access rule unchanged):
 *   7. The child's own live `<loc>` beats a base row whose loc is literally `<loc>#data`, on both tools.
 *   8. A caller who reads the child but not the base still reads the base's node through the child, on both tools.
 *   9. The helper's child gate, pinned once for both tools: an unreadable child yields nothing.
 * #8469 (test polish after #8455): the helper runs through the client it is given (rows created in the transaction), and an
 *   ambiguous address no claimant of which the caller reads is concealed on the batch's inherited step.
 * #8501: that covers the base lookup too (the Agents and their memories are created in the transaction, and rolled back).
 * The tests live in `composition` because they drive the MCP tools through the assembled server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { AmbiguousLegacyUrnError } from '../../shared/lib/entityRef/errors.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { inheritedNodeAtRef, resolveInheritedChildMemory } from '../../modules/core/mcp/nodeReadTools.js';
import { noteFragment } from '../../modules/core/mcp/readProjection.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let org: { id: string; urn: string };
let reader: string;
let outsider: string;
let appOnly: string;
// #8235: a counter, not Math.random, so a failing run's names are the same on the next run.
let seq = 0;
let base: Awaited<ReturnType<typeof agent>>;
let child: Awaited<ReturnType<typeof agent>>;

// The notice `noteFragment` prepends when a `#data` read resolved to the node itself, built by `noteFragment` itself (#8235
// item 5), so a change of its wording cannot leave the "absent" pins green on a stale copy.
const DATA_NOTICE = noteFragment('', 'data').trimEnd();
// #8288 F7: a notice that came out empty would make every `not.toContain(DATA_NOTICE)` pin pass on anything.
it('the fragment notice has text', () => { expect(DATA_NOTICE.length).toBeGreaterThan(0); });

const urn = (loc: string, memUrn: string) => `hrn:node:${memUrn}:${loc}`;
const childUrn = (loc: string) => urn(loc, child.memUrn);

async function node(loc: string, content: string, memoryId: string) {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content } });
}

async function agent(slug: string, extendsId?: string, client: Pick<typeof db, 'memory' | 'agent'> = db) {
  const memUrn = `${org.urn}:${slug}-system`;
  const m = await client.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: memUrn } });
  const agentUrn = `${org.urn}:${slug}`;
  const a = await client.agent.create({
    data: { organizationId: org.id, name: slug, urn: agentUrn, visibility: 'ORGANIZATION', systemMemoryId: m.id, extendsAgentId: extendsId ?? null },
  });
  return { id: a.id, urn: agentUrn, mem: m.id, memUrn };
}

// Typed, not cast: a field AuthContext lacks, or a role that is not a Role, fails tsc here.
const mcpAuth = (userId: string): AuthContext => ({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` });
const getNode = (ref: string, userId = reader) => createTestableMcpServer(mcpAuth(userId)).callToolText('amalit_get_node', { urn: ref });
const getNodes = (refs: string[], userId = reader) => createTestableMcpServer(mcpAuth(userId)).callToolText('amalit_get_nodes', { refs });

beforeEach(async () => {
  await cleanDb(db);
  const n = ++seq;
  org = await db.organization.create({ data: { name: 'Inherit', urn: `inherit8194-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `inh-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  outsider = (await db.user.create({ data: { handle: `inh-outsider-${n}`, roles: ['READER'] } })).id;
  base = await agent('engineer');
  child = await agent('backend-engineer', base.id);
  // The reader takes part in an App that installs only the child, so every base node it sees comes through the child.
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  // #8235: a member of that App who is no member of the organization, so the base (ORGANIZATION) is closed to them.
  appOnly = (await db.user.create({ data: { handle: `inh-apponly-${n}`, roles: ['READER'] } })).id;
  await db.appMember.create({ data: { appId: app.id, userId: appOnly, role: 'member' } });
});

describe('#8194 MCP: an inherited node through the child\'s #data address (the issue\'s repro table)', () => {
  it('the plain child address reads the base node on both tools (control)', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    expect(await getNode(childUrn('processes:release'))).toContain('INHERITED-BODY');
    expect(await getNodes([childUrn('processes:release')])).toContain('INHERITED-BODY');
  });

  it('amalit_get_node returns the base node for the child address with #data', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    const text = await getNode(`${childUrn('processes:release')}#data`);
    expect(text).not.toContain('Node not found.');
    expect(text).toContain('INHERITED-BODY');
    expect(text).toContain(DATA_NOTICE); // resolved to the parent loc, and says so
  });

  it('amalit_get_nodes returns the base node for the child address with #data, and lists nothing unavailable', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    const text = await getNodes([`${childUrn('processes:release')}#data`]);
    expect(text).toContain('INHERITED-BODY');
    expect(text).not.toContain('unavailable');
    expect(text).toContain(DATA_NOTICE);
  });
});

describe('#8194 MCP: the literal loc first, then the parent, for an inherited node', () => {
  it('a base row whose loc is literally <loc>#data wins over the base\'s <loc>, on both tools', async () => {
    await node('q', 'PARENT-BODY', base.mem);
    await node('q#data', 'LITERAL-BODY', base.mem);
    for (const text of [await getNode(childUrn('q#data')), await getNodes([childUrn('q#data')])]) {
      expect(text).toContain('LITERAL-BODY');
      expect(text).not.toContain('PARENT-BODY');
      expect(text).not.toContain(DATA_NOTICE); // the literal row matched: nothing was resolved away
    }
  });

  it('the child\'s own moved node beats the base\'s inherited one through #data, as through the plain address', async () => {
    // The base passes `y` down; the child's own `y` moved to `y-moved` (an alias recorded before #6252).
    await node('y', 'BASE-Y', base.mem);
    const moved = await node('y-moved', 'CHILD-Y', child.mem);
    await db.urnAlias.create({ data: { urn: `${child.memUrn}:y`, entityType: 'NODE', entityId: moved.id, reason: 'RENAME' } });
    expect(await getNode(childUrn('y'))).toContain('CHILD-Y'); // control: the plain address
    for (const text of [await getNode(`${childUrn('y')}#data`), await getNodes([`${childUrn('y')}#data`])]) {
      expect(text).toContain('CHILD-Y');
      expect(text).not.toContain('BASE-Y');
    }
  });
});

describe('#8194 MCP: the inherited read\'s own access rule decides (Vera\'s FIT condition, cor:api:040:03)', () => {
  it('a caller who cannot read the child answers for an inherited #data ref exactly as for a missing loc, on both tools', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    const denied = await getNode(`${childUrn('processes:release')}#data`, outsider);
    const missing = await getNode(`${childUrn('processes:never')}#data`, outsider);
    expect(denied).not.toContain('INHERITED-BODY');
    expect(denied).toBe(missing);
    const deniedMany = await getNodes([`${childUrn('processes:release')}#data`], outsider);
    const missingMany = await getNodes([`${childUrn('processes:never')}#data`], outsider);
    expect(deniedMany).not.toContain('INHERITED-BODY');
    expect(deniedMany).toContain('1 unavailable');
    expect(missingMany).toContain('1 unavailable');
    // The same answer, the caller's own ref aside.
    expect(deniedMany.replaceAll(`${childUrn('processes:release')}#data`, '<ref>'))
      .toBe(missingMany.replaceAll(`${childUrn('processes:never')}#data`, '<ref>'));
  });

  it('a reader of the child gets nothing the base does not pass down: a missing base loc stays not found through #data', async () => {
    const one = await getNode(`${childUrn('processes:never')}#data`);
    expect(one).toContain('Node not found.');
    expect(await getNodes([`${childUrn('processes:never')}#data`])).toContain('1 unavailable');
  });
});

describe('#8194 MCP: an unregistered fragment of an inherited node stays not found', () => {
  it('#x is not found on amalit_get_node and unavailable on amalit_get_nodes', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    const one = await getNode(`${childUrn('processes:release')}#x`);
    expect(one).not.toContain('INHERITED-BODY');
    expect(one).toContain('Node not found.');
    const many = await getNodes([`${childUrn('processes:release')}#x`]);
    expect(many).not.toContain('INHERITED-BODY');
    expect(many).toContain('1 unavailable');
    expect(many).toContain(`${childUrn('processes:release')}#x`);
  });
});

describe('#8235 MCP: one lookup for both tools, its access rule unchanged', () => {
  it('the child\'s own live <loc> beats a base row whose loc is literally <loc>#data, on both tools', async () => {
    await node('q', 'CHILD-Q', child.mem);
    await node('q#data', 'BASE-LITERAL', base.mem);
    for (const text of [await getNode(childUrn('q#data')), await getNodes([childUrn('q#data')])]) {
      expect(text).toContain('CHILD-Q');
      expect(text).not.toContain('BASE-LITERAL');
      expect(text).toContain(DATA_NOTICE); // the child's own row is the parent loc: '#data' was resolved away
    }
  });

  it('a caller who reads the child but not the base reads the base\'s node through the child, on both tools', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    // Control: the base itself is closed to this caller, on both tools.
    const closed = await getNode(urn('processes:release', base.memUrn), appOnly);
    expect(closed).not.toContain('INHERITED-BODY');
    expect(closed).toContain('Memory not found.'); // #8288 F6a: the refusal itself, not only an absent body
    expect(await getNodes([urn('processes:release', base.memUrn)], appOnly)).toContain('1 unavailable');
    for (const ref of [childUrn('processes:release'), `${childUrn('processes:release')}#data`]) {
      expect(await getNode(ref, appOnly)).toContain('INHERITED-BODY');
      const many = await getNodes([ref], appOnly);
      expect(many).toContain('INHERITED-BODY');
      expect(many).not.toContain('unavailable');
    }
  });

  it('the helper\'s child gate: an unreadable child yields nothing, a readable one the base\'s node (both tools use it)', async () => {
    const parent = await node('processes:release', 'INHERITED-BODY', base.mem);
    const literal = await node('lit#data', 'LITERAL-BODY', base.mem);
    const dataRef = { loc: 'processes:release', literalLoc: 'processes:release#data' };
    const literalRef = { loc: 'lit', literalLoc: 'lit#data' };
    for (const ref of [dataRef, literalRef, { loc: 'processes:release' }]) {
      expect(await inheritedNodeAtRef(db, { memoryId: child.mem, callerReadsWhole: false }, ref)).toEqual({ effective: null, matchedLiteral: false });
    }
    expect(await inheritedNodeAtRef(db, null, dataRef)).toEqual({ effective: null, matchedLiteral: false });
    const viaParent = await inheritedNodeAtRef(db, { memoryId: child.mem, callerReadsWhole: true }, dataRef);
    expect(viaParent.effective?.id).toBe(parent.id);
    expect(viaParent.effective?.memoryId).toBe(base.mem); // #8501 item 3: the row served is the base memory's
    expect(viaParent.effective?.inheritedFrom).toEqual({ agentId: base.id, agentUrn: base.urn, via: child.mem }); // #8288 F7, #8469 item 3: the base it comes from, and the memory asked about
    expect(viaParent.matchedLiteral).toBe(false);
    const viaLiteral = await inheritedNodeAtRef(db, { memoryId: child.mem, callerReadsWhole: true }, literalRef);
    expect(viaLiteral.effective?.id).toBe(literal.id);
    expect(viaLiteral.effective?.memoryId).toBe(base.mem);
    expect(viaLiteral.effective?.inheritedFrom).toEqual({ agentId: base.id, agentUrn: base.urn, via: child.mem });
    expect(viaLiteral.matchedLiteral).toBe(true);
    // An unregistered fragment carries no literalLoc: a miss at the loc is a miss.
    expect((await inheritedNodeAtRef(db, { memoryId: child.mem, callerReadsWhole: true }, { loc: 'lit' })).effective).toBeNull();
  });

  it('the child\'s own row at the literal loc is not inherited, so the read falls to the parent (#8288 F7)', async () => {
    await node('own#data', 'CHILD-LITERAL', child.mem);
    const parent = await node('own', 'BASE-PARENT', base.mem);
    const out = await inheritedNodeAtRef(db, { memoryId: child.mem, callerReadsWhole: true }, { loc: 'own', literalLoc: 'own#data' });
    expect(out.effective?.id).toBe(parent.id);
    expect(out.matchedLiteral).toBe(false);
  });

  it('the helper takes the client it is given, so it runs inside a transaction (#8288 F2; #8469 item 1; #8501 item 2)', async () => {
    // Everything the lookup reads is created THROUGH the transaction: a base and a child Agent with their system
    // memories, the inheritance link between them, and the nodes. None is committed, so a step that read through the
    // global `db` (the child's chain of bases, or a node) would find nothing. The sentinel rolls all of it back.
    const rollback = new Error('rollback #8501');
    let childMem = '';
    await expect(db.$transaction(async (tx) => {
      const txBase = await agent('tx-engineer', undefined, tx);
      const txChild = await agent('tx-backend-engineer', txBase.id, tx);
      childMem = txChild.mem;
      const mk = (loc: string, content: string) => tx.node.create({ data: { id: generateId(), memoryId: txBase.mem, loc, name: loc, nodeType: 'info', content } });
      const plain = await mk('tx:plain', 'TX-PLAIN');
      const literal = await mk('tx:lit#data', 'TX-LITERAL');
      const parent = await mk('tx:lit', 'TX-PARENT');
      // The controls: `db` sees neither the Agents nor the nodes.
      expect(await db.agent.findFirst({ where: { id: txChild.id } })).toBeNull();
      expect(await db.node.findFirst({ where: { id: plain.id } })).toBeNull();
      const gate = { memoryId: txChild.mem, callerReadsWhole: true };
      const byLoc = await inheritedNodeAtRef(tx, gate, { loc: 'tx:plain' });
      expect(byLoc.effective).toEqual({ id: plain.id, memoryId: txBase.mem, inheritedFrom: { agentId: txBase.id, agentUrn: txBase.urn, via: txChild.mem } });
      const byLiteral = await inheritedNodeAtRef(tx, gate, { loc: 'tx:lit', literalLoc: 'tx:lit#data' });
      expect(byLiteral.effective?.id).toBe(literal.id);
      expect(byLiteral.matchedLiteral).toBe(true);
      // The parent-loc fallback: the literal row is absent for this ref, so the parent is read, through `tx` as well.
      const viaParent = await inheritedNodeAtRef(tx, gate, { loc: 'tx:lit', literalLoc: 'tx:lit#absent' });
      expect(viaParent.effective?.id).toBe(parent.id);
      expect(viaParent.matchedLiteral).toBe(false);
      // And the same calls through the global client see nothing.
      expect((await inheritedNodeAtRef(db, gate, { loc: 'tx:plain' })).effective).toBeNull();
      expect((await inheritedNodeAtRef(db, gate, { loc: 'tx:lit', literalLoc: 'tx:lit#absent' })).effective).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
    expect(childMem).not.toBe('');
    expect(await db.memory.findFirst({ where: { id: childMem } })).toBeNull();
  });
});

describe('#8288 F4: the batch\'s child-memory lookup catches only the URN parse errors', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const reads = async () => true;

  it('a memory URN the parser refuses reads as no memory (the ref is then unavailable)', async () => {
    expect(await resolveInheritedChildMemory('hrn:mem:', reads)).toBeNull();
    expect(await resolveInheritedChildMemory('not-a-urn', reads)).toBeNull();
  });

  it('a database failure is an error, not "no such memory"', async () => {
    vi.spyOn(db.memory, 'findFirst').mockRejectedValue(new Error('connection lost'));
    await expect(resolveInheritedChildMemory(child.memUrn, reads)).rejects.toThrow('connection lost');
  });

  it('an existing memory still resolves, and a missing one is null', async () => {
    expect((await resolveInheritedChildMemory(child.memUrn, reads))?.id).toBe(child.mem);
    expect(await resolveInheritedChildMemory(`${org.urn}:nowhere`, reads)).toBeNull();
  });

  // #8469 item 2: an address held by several live memories (a legacy URN), none of which the caller reads. The main path of
  // `amalit_get_nodes` conceals it (null) and hands the ref to the inherited step, whose lookup must conceal it too: the
  // plain resolver would throw the ambiguity there, and the ref would answer unlike a never-existing address.
  describe('an ambiguous address no claimant of which the caller reads', () => {
    const ADDRESS = 'amb8469:shared';
    async function claimants() {
      const other = await db.organization.create({ data: { name: 'Elsewhere', urn: `elsewhere8469-${seq}.example` }, select: { id: true } });
      const make = (name: string) => db.memory.create({ data: { class: 'system', organizationId: other.id, name, urn: `elsewhere8469-${seq}.example:${name}`, legacyUrn: ADDRESS } });
      return [await make('claim-a'), await make('claim-b')];
    }

    it('the lookup answers null, as for a missing address, when the caller reads no claimant', async () => {
      await claimants();
      expect(await resolveInheritedChildMemory(ADDRESS, async () => false)).toBeNull();
      expect(await resolveInheritedChildMemory('amb8469:never', async () => false)).toBeNull();
    });

    it('the lookup refuses with the ambiguity when the caller reads a claimant (the main path would have refused the batch)', async () => {
      const [first] = await claimants();
      await expect(resolveInheritedChildMemory(ADDRESS, async (id) => id === first.id)).rejects.toBeInstanceOf(AmbiguousLegacyUrnError);
    });

    it('through the batch: the ref reads as unavailable, exactly as a never-existing address', async () => {
      await claimants();
      const ambiguous = await getNodes([`hrn:node:${ADDRESS}:processes:release#data`]);
      const missing = await getNodes(['hrn:node:amb8469:never:processes:release#data']);
      expect(ambiguous).toContain('1 unavailable');
      expect(ambiguous.replaceAll(ADDRESS, '<address>')).toBe(missing.replaceAll('amb8469:never', '<address>'));
    });
  });

  it('through the batch: a failing lookup for an inherited ref is an error, not an unavailable ref', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    // The main path resolves the child once; only the inherited step's lookup (the second) fails.
    const real = db.memory.findFirst.bind(db.memory);
    let calls = 0;
    vi.spyOn(db.memory, 'findFirst').mockImplementation(((args: any) => {
      // `resolveMemoryByUrn`'s own direct lookup (an `OR` over the URN's two spellings) of the child.
      const hit = Array.isArray(args?.where?.OR) && JSON.stringify(args.where.OR).includes(child.memUrn);
      if (hit && ++calls > 1) return Promise.reject(new Error('connection lost'));
      return real(args);
    }) as any);
    const text = await getNodes([`${childUrn('processes:release')}#data`]);
    expect(text).toContain('INTERNAL_SERVER_ERROR');
    expect(text).not.toContain('unavailable');
  });
});
