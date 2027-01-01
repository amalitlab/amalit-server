/**
 * #471 / cor:api:120:05 — cursor paging for the graph view's `memoryNodes` / `memoryEdges`.
 *
 * `after: String` sits beside `limit`/`offset`; `nextCursor` is null exactly when no row remains; the cursor is the shared
 * opaque, authenticated list cursor (#4193), bound to its list (nodes or edges), its order and its memory. Order is
 * `loc, id`. Offset-only calls and the read gate are unchanged. The default page size is NOT this issue's (QYV).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { memoryQueries } from './resolvers.query.memory.js';
import type { Context } from './resolvers.helpers.js';
import { coreTypeDefs } from './typeDefs.js';
import { parse, type ObjectTypeDefinitionNode } from 'graphql';

// The core module's own resolvers, not the assembled server: a core test must not import the composition (#6867).
const Q = memoryQueries as any;
const ctx = (o: Partial<Context> = {}): Context => ({ db, workerCredential: null, ...o });
const admin = () => ctx({ roles: ['ADMIN'], userId: 'admin-gc' });
const nodesOf = (args: any, c: Context = admin()) => Q.memoryNodes(null, args, c);
const edgesOf = (args: any, c: Context = admin()) => Q.memoryEdges(null, args, c);
/** A db that fails the test on ANY use: a refusal judged "before any read" must not touch it. */
const untouchable = (): Context => ({
  db: new Proxy({}, { get: (_t, prop) => { throw new Error(`db.${String(prop)} touched`); } }) as never,
  userId: 'someone', roles: ['ADMIN'], workerCredential: null,
});

let mem: { id: string; urn: string };
let otherMem: { id: string; urn: string };
let strangerCtx: Context;

const LOCS = ['n.01', 'n.02', 'n.03', 'n.04', 'n.05', 'n.06', 'n.07', 'n.08', 'n.09', 'n.10', 'n.11'];
const mkNode = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, tags: [], ...extra } as any });
const mkEdge = (memoryId: string, loc: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), memoryId, loc, sourceId, targetId } as any });

let nodeRows: { id: string; loc: string }[];

beforeEach(async () => {
  delete process.env.GRAPH_VIEW_DISABLED;
  process.env.GRAPH_VIEW_DISABLED = 'false';
  await cleanDb(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'gc-org', graphName: 'gc/graph' });
  mem = { id: made.graph.id, urn: made.graph.urn };
  const other = await createDbOrgAndGraph(db, { orgName: 'gc-other', graphName: 'gco/graph' });
  otherMem = { id: other.graph.id, urn: other.graph.urn };
  const stranger = await db.user.create({ data: { githubId: 7100, githubUsername: 'gc-stranger', roles: [] } });
  await db.orgMember.create({ data: { organizationId: other.org.id, userId: stranger.id, role: 'READER' } });
  strangerCtx = ctx({ userId: stranger.id, roles: [] });
  nodeRows = [];
  for (const loc of LOCS) nodeRows.push(await mkNode(mem.id, loc));
  for (let i = 0; i + 1 < nodeRows.length; i++) await mkEdge(mem.id, `e.${String(i + 1).padStart(2, '0')}`, nodeRows[i].id, nodeRows[i + 1].id);
  // The other memory has rows too, so a cross-memory cursor has something to leak.
  const o1 = await mkNode(otherMem.id, 'o.01');
  const o2 = await mkNode(otherMem.id, 'o.02');
  await mkEdge(otherMem.id, 'oe.01', o1.id, o2.id);
  await mkEdge(otherMem.id, 'oe.02', o2.id, o1.id); // two rows each, so a limit-1 page there has a cursor
});

afterEach(() => { delete process.env.GRAPH_VIEW_DISABLED; });

type Kind = 'nodes' | 'edges';
const KINDS: { kind: Kind; call: (a: any, c?: Context) => Promise<any>; rows: (p: any) => any[]; total: number }[] = [
  { kind: 'nodes', call: nodesOf, rows: (p) => p.nodes, total: LOCS.length },
  { kind: 'edges', call: edgesOf, rows: (p) => p.edges, total: LOCS.length - 1 },
];

/** Page to completion by cursor; fails fast instead of looping when a page never ends. */
async function walk(k: (typeof KINDS)[number], limit: number, between?: (pageNo: number, last: string) => Promise<void>) {
  const seen: string[] = [];
  let after: string | undefined;
  for (let i = 0; i < 40; i++) {
    const page = await k.call({ memoryRef: mem.id, limit, ...(after ? { after } : {}) });
    const rows = k.rows(page);
    seen.push(...rows.map((r: any) => r.loc));
    expect(page.total).toBeGreaterThan(0); // exact totals are pinned where no row changes between pages
    if (page.nextCursor == null) return seen;
    expect(typeof page.nextCursor).toBe('string');
    after = page.nextCursor;
    if (between) await between(i, rows[rows.length - 1].loc);
  }
  throw new Error('cursor paging did not end');
}

const refusal = async (p: Promise<unknown>) => {
  const e: any = await p.then(() => { throw new Error('expected a refusal'); }, (x) => x);
  return { code: e.extensions?.code, message: e.message };
};

describe.each(KINDS)('$kind: paging to completion by cursor (#471 acceptance 1)', (k) => {
  it('returns exactly the set and order of one unpaged read, no skip and no repeat', async () => {
    const unpaged = k.rows(await k.call({ memoryRef: mem.id, limit: 2000 })).map((r: any) => r.loc);
    expect(unpaged).toHaveLength(k.total);
    for (const limit of [1, 3, 4, 10]) expect(await walk(k, limit)).toEqual(unpaged);
  });

  it('nextCursor is null exactly when no row remains, and total stays exact on every page', async () => {
    const exact = await k.call({ memoryRef: mem.id, limit: k.total });
    expect(exact.nextCursor).toBeNull(); // the page that holds the last row ends the walk
    expect(exact.total).toBe(k.total);
    const first = await k.call({ memoryRef: mem.id, limit: k.total - 1 });
    expect(first.nextCursor).toEqual(expect.any(String));
    const last = await k.call({ memoryRef: mem.id, limit: k.total - 1, after: first.nextCursor });
    expect(k.rows(last)).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
    expect(last.total).toBe(k.total); // the whole list's count, not the remainder
  });

  it('a memory URN and a memory id continue the same cursor', async () => {
    const first = await k.call({ memoryRef: mem.urn, limit: 3 });
    const viaId = await k.call({ memoryRef: mem.id, limit: 3, after: first.nextCursor });
    const viaUrn = await k.call({ memoryRef: mem.urn, limit: 3, after: first.nextCursor });
    expect(k.rows(viaId)).toEqual(k.rows(viaUrn));
    expect(k.rows(viaId)).toHaveLength(3);
  });
});

describe('a row inserted or deleted between pages (acceptance 2)', () => {
  it('nodes: deleting the row the cursor continues from skips and repeats nothing', async () => {
    const seen = await walk(KINDS[0], 3, async (i, lastLoc) => {
      if (i === 0) await db.node.deleteMany({ where: { memoryId: mem.id, loc: lastLoc } }); // hard-delete the anchor row
    });
    expect(seen).toEqual(LOCS);
  });

  it('nodes: a soft-deleted anchor and a row inserted ahead and behind the cursor', async () => {
    const seen = await walk(KINDS[0], 3, async (i, lastLoc) => {
      if (i === 0) {
        await db.node.updateMany({ where: { memoryId: mem.id, loc: lastLoc }, data: { deletedAt: new Date() } });
        await mkNode(mem.id, 'n.00'); // sorts before the cursor: not seen again
        await mkNode(mem.id, 'n.055'); // sorts after the cursor: seen once
      }
    });
    expect(seen.filter((l) => l !== 'n.03')).toEqual(['n.01', 'n.02', 'n.04', 'n.05', 'n.055', 'n.06', 'n.07', 'n.08', 'n.09', 'n.10', 'n.11']);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('edges: deleting the anchor edge skips and repeats nothing', async () => {
    const all = (await edgesOf({ memoryRef: mem.id, limit: 2000 })).edges.map((e: any) => e.loc);
    const seen = await walk(KINDS[1], 3, async (i, lastLoc) => {
      if (i === 0) await db.edge.deleteMany({ where: { memoryId: mem.id, loc: lastLoc } });
    });
    expect(seen).toEqual(all);
  });
});

describe('cursor with offset (acceptance 3, plus the offset: 0 pin)', () => {
  it.each(KINDS)('$kind: after with ANY non-null offset, including 0, is BAD_USER_INPUT before any read', async (k) => {
    for (const offset of [0, 1, 5]) {
      const e = await refusal(k.call({ memoryRef: mem.id, after: 'whatever', offset }, untouchable()));
      expect(e.code).toBe('BAD_USER_INPUT');
    }
    // A real cursor is refused the same way; it is the combination that is refused, not the cursor.
    const first = await k.call({ memoryRef: mem.id, limit: 2 });
    expect((await refusal(k.call({ memoryRef: mem.id, limit: 2, after: first.nextCursor, offset: 0 }))).code).toBe('BAD_USER_INPUT');
  });

  it.each(KINDS)('$kind: after with a limit of 0 or less is refused, as the built cursor lists do', async (k) => {
    const first = await k.call({ memoryRef: mem.id, limit: 2 });
    for (const limit of [0, -1]) expect((await refusal(k.call({ memoryRef: mem.id, limit, after: first.nextCursor }))).code).toBe('BAD_USER_INPUT');
  });
});

describe('a cursor carries no authority (acceptance 4)', () => {
  it.each(KINDS)('$kind: a tampered, truncated, foreign, cross-list and cross-memory cursor all get ONE refusal', async (k) => {
    const mine = (await k.call({ memoryRef: mem.id, limit: 2 })).nextCursor as string;
    const otherKind = KINDS.find((x) => x.kind !== k.kind)!;
    const crossList = (await otherKind.call({ memoryRef: mem.id, limit: 2 })).nextCursor as string;
    const crossMemory = (await k.call({ memoryRef: otherMem.id, limit: 1 })).nextCursor as string;
    expect(crossMemory).toEqual(expect.any(String));
    const flipped = mine.slice(0, -2) + (mine.endsWith('AA') ? 'BB' : 'AA');
    const bad = [flipped, mine.slice(0, 10), `${mine}x`, '', '!!!', 'AAAA', crossList, crossMemory];
    const outcomes = [];
    for (const after of bad) outcomes.push(await refusal(k.call({ memoryRef: mem.id, limit: 2, after })));
    for (const o of outcomes) expect(o).toEqual({ code: 'BAD_USER_INPUT', message: outcomes[0].message });
    expect(new Set(outcomes.map((o) => o.message)).size).toBe(1);
  });

  it.each(KINDS)('$kind: the refusal does not tell a readable memory from an unreadable or a missing one', async (k) => {
    const mine = (await k.call({ memoryRef: mem.id, limit: 2 })).nextCursor as string;
    const bad = `${mine.slice(0, -2)}${mine.endsWith('AA') ? 'BB' : 'AA'}`;
    const readable = await refusal(k.call({ memoryRef: mem.id, limit: 2, after: bad }));
    const unreadable = await refusal(k.call({ memoryRef: mem.id, limit: 2, after: bad }, strangerCtx));
    const missing = await refusal(k.call({ memoryRef: 'hrn:mem:nowhere.example:no-such-memory', limit: 2, after: bad }));
    expect(unreadable).toEqual(readable);
    expect(missing).toEqual(readable);
  });

  it.each(KINDS)('$kind: a cursor does not rebind to another caller\'s authority', async (k) => {
    const mine = (await k.call({ memoryRef: mem.id, limit: 2 })).nextCursor as string;
    const asStranger = await k.call({ memoryRef: mem.id, limit: 2, after: mine }, strangerCtx);
    expect(k.rows(asStranger)).toEqual([]);
    expect(asStranger.total).toBe(0);
  });
});

describe('read access lost between pages (acceptance 5)', () => {
  it.each(KINDS)('$kind: answers the page a first call would, and reveals no row', async (k) => {
    const first = await k.call({ memoryRef: mem.id, limit: 2 });
    const firstCall = await k.call({ memoryRef: mem.id, limit: 2 }, strangerCtx);
    const continued = await k.call({ memoryRef: mem.id, limit: 2, after: first.nextCursor }, strangerCtx);
    expect(continued).toEqual(firstCall);
    expect(k.rows(continued)).toEqual([]);
    expect(continued.total).toBe(0);
    expect(continued.nextCursor ?? null).toBeNull();
  });
});

describe('GRAPH_VIEW_DISABLED (acceptance 6)', () => {
  it.each(KINDS)('$kind: the empty page before any read, with or without a cursor, even a malformed one', async (k) => {
    process.env.GRAPH_VIEW_DISABLED = 'true';
    const empty = k.kind === 'nodes' ? '{"nodes":[],"total":0}' : '{"edges":[],"total":0}';
    for (const args of [{ memoryRef: mem.id }, { memoryRef: mem.id, after: 'garbage' }, { memoryRef: mem.id, after: 'x', offset: 3 }]) {
      expect(JSON.stringify(await k.call(args, untouchable()))).toBe(empty);
    }
  });
});

describe('offset-only calls are unchanged (acceptance 7)', () => {
  it.each(KINDS)('$kind: offset paging returns the same rows, total and order as before', async (k) => {
    const all = k.rows(await k.call({ memoryRef: mem.id, limit: 2000 })).map((r: any) => r.loc);
    const p1 = await k.call({ memoryRef: mem.id, limit: 4, offset: 0 });
    const p2 = await k.call({ memoryRef: mem.id, limit: 4, offset: 4 });
    expect(k.rows(p1).map((r: any) => r.loc)).toEqual(all.slice(0, 4));
    expect(k.rows(p2).map((r: any) => r.loc)).toEqual(all.slice(4, 8));
    expect([p1.total, p2.total]).toEqual([k.total, k.total]);
    const countOnly = await k.call({ memoryRef: mem.id, limit: 0 });
    expect(k.rows(countOnly)).toEqual([]);
    expect(countOnly.total).toBe(k.total);
    expect(countOnly.nextCursor ?? null).toBeNull();
  });

  it.each(KINDS)('$kind: an offset page also names where to continue, by cursor', async (k) => {
    const all = k.rows(await k.call({ memoryRef: mem.id, limit: 2000 })).map((r: any) => r.loc);
    const p = await k.call({ memoryRef: mem.id, limit: 3, offset: 2 });
    const next = await k.call({ memoryRef: mem.id, limit: 3, after: p.nextCursor });
    expect(k.rows(next).map((r: any) => r.loc)).toEqual(all.slice(5, 8));
  });
});

describe('order is loc, then id', () => {
  it('pages rows in loc order, the order cursors continue in', async () => {
    const page = await nodesOf({ memoryRef: mem.id, limit: 5 });
    expect(page.nodes.map((n: any) => n.loc)).toEqual(LOCS.slice(0, 5));
    expect(page.nodes.every((n: any) => typeof n.id === 'string')).toBe(true);
  });
});

describe('the SDL names the contract', () => {
  const defs = parse(coreTypeDefs.replace(/^#graphql/, '')).definitions as ObjectTypeDefinitionNode[];
  const field = (type: string, name: string) => defs.filter((d) => d.name?.value === type).flatMap((d) => d.fields ?? []).find((f) => f.name.value === name);
  it.each([['memoryNodes', 'GraphNodesPage'], ['memoryEdges', 'GraphEdgesPage']])('%s takes after: String and %s has a nullable nextCursor', (query, page) => {
    const after = field('Query', query)?.arguments?.find((a) => a.name.value === 'after');
    expect(after).toBeDefined();
    expect((after!.type as any).kind).toBe('NamedType'); // nullable String, beside limit and offset
    expect(field('Query', query)?.arguments?.map((a) => a.name.value)).toEqual(['memoryRef', 'limit', 'offset', 'after']);
    const next = field(page, 'nextCursor');
    expect((next!.type as any).kind).toBe('NamedType');
  });
});

describe('resolution errors and an empty cursor (blind review of #8361)', () => {
  it.each(KINDS)('$kind: a malformed memory ref fails the same with and without a cursor, as the offset path does', async (k) => {
    const withoutCursor = await refusal(k.call({ memoryRef: 'not-a-urn', limit: 2 }));
    const withBadCursor = await refusal(k.call({ memoryRef: 'not-a-urn', limit: 2, after: 'garbage' }));
    expect(withBadCursor).toEqual(withoutCursor);
  });

  it.each(KINDS)('$kind: after: "" is a malformed cursor, refused, never read as no cursor', async (k) => {
    expect((await refusal(k.call({ memoryRef: mem.id, limit: 2, after: '' }))).code).toBe('BAD_USER_INPUT');
  });

  it('edges: an edge whose endpoint was soft-deleted between pages is neither skipped nor repeated among the live ones', async () => {
    const first = await edgesOf({ memoryRef: mem.id, limit: 3 });
    await db.node.updateMany({ where: { id: nodeRows[5].id }, data: { deletedAt: new Date() } }); // kills e.05 and e.06
    const rest: string[] = [];
    let after: string | null = first.nextCursor;
    for (let i = 0; after && i < 20; i++) { const p = await edgesOf({ memoryRef: mem.id, limit: 3, after }); rest.push(...p.edges.map((e: any) => e.loc)); after = p.nextCursor; }
    expect([...first.edges.map((e: any) => e.loc), ...rest]).toEqual(['e.01', 'e.02', 'e.03', 'e.04', 'e.07', 'e.08', 'e.09', 'e.10']);
  });
});
