/**
 * #6059 (cor:api:040:03 r8; cor:urn:030:02): an explicit-ref batch read that names a node under a legacy memory
 * address held by several live memories.
 *
 * Two doors, one rule: MCP `amalit_get_nodes` (refs) and GraphQL `nodeBatch(refs:)`.
 *  - The caller reads at least one claimant: the WHOLE batch is refused with the ambiguous-address error, naming no
 *    memory and no count, even when other refs of the batch are readable.
 *  - The caller reads none: partial success. The entry is listed unavailable exactly like a never-existing address and
 *    the rest of the batch returns.
 *  - A batch with no ambiguous entry is unchanged.
 * The refusal is identical on both doors in code and text.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mintUserApiKey, type AuthContext } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ id: string }>>;

// Legacy addresses, in the lookup form the resolvers compute (bare, single colon).
const MISSING = 'gone6059:nothing';
const ONE = 'amb6059:one'; // [foreign, own]
const THREE = 'amb6059:three'; // [foreign, foreign, own], the readable one last
const NONE = 'amb6059:none'; // [foreign, foreign]
const NONE2 = 'amb6059:none2'; // [foreign, foreign], a second all-foreign address
// Moved-node aliases: no memory holds the prefix, two nodes claim the old node address (the resolveNodeRef path, not
// the memory-prefix one). The node's old address is `<prefix>:x`, so these are the refs built by `at()`.
const MOVED_ONE = 'amb6059:moved-one'; // [foreign node, own node]
const MOVED_NONE = 'amb6059:moved-none'; // [foreign node, foreign node]
// Rename-map (urnAlias, MEMORY) claimants where only ONE claimant has the node: node resolution alone answers with that
// one claimant and never sees the ambiguity, so the address has to be judged first (the address must be judged before node resolution).
const REN_READER_HAS = 'amb6059:ren-reader'; // [foreign without the node, own with it]
const REN_FOREIGN_HAS = 'amb6059:ren-foreign'; // [foreign with the node, own without it]
const REN_NONE = 'amb6059:ren-none'; // [foreign with the node, foreign without it]
// A prefix the caller reads no claimant of (concealed) AND a moved-node alias under it to a node the caller reads: the
// concealed address must not stop node resolution,, which main and MCP answer with that node.
const REN_MOVED = 'amb6059:ren-moved'; // [foreign, foreign] + NODE alias `<it>:x` to the caller's own node
const AMBIGUOUS_MESSAGE = 'AMBIGUOUS_LEGACY_URN: the legacy URN matches more than one entity; use its id or current URN.';

let server: Server;
let url: string;
let caller: { id: string };
let callerKey: string;
let claimantNames: string[];
let ownNodeUrn: string;
let ownNodeId: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
});
afterAll(async () => { await closeServerIfStarted(server); });

async function mkNode(memoryId: string): Promise<string> {
  const id = generateId();
  await db.node.create({ data: { id, memoryId, loc: 'x', name: 'x', content: 'marker6059' } });
  return id;
}

beforeEach(async () => {
  await cleanDb(db);
  const mkUser = (h: string) => db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}`.toLowerCase(), roles: ['READER'] } });
  caller = await mkUser('c6059');
  const other = await mkUser('o6059');
  const personal = async (ownerId: string, name: string) =>
    M.createMemory(null, { name, memoryClass: 'personal' }, { workerCredential: null, db, userId: ownerId, roles: ['READER'] }) as Promise<{ id: string; urn: string }>;
  // Ids are time-ordered UUIDv7s whose tail is random within a millisecond: pause between creations so the order the
  // fixture states (a readable claimant after the unreadable ones) holds, and check it below.
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
  const u = [];
  for (let i = 0; i < 7; i++) { u.push(await personal(other.id, `amb-u${i}`)); await tick(); }
  const r = [];
  for (let i = 0; i < 3; i++) { r.push(await personal(caller.id, `amb-r${i}`)); await tick(); }
  expect([u[1]!.id, u[2]!.id, r[1]!.id]).toEqual([u[1]!.id, u[2]!.id, r[1]!.id].sort());
  
  const holds: Array<[string, string]> = [
    [u[0]!.id, ONE], [r[0]!.id, ONE],
    [u[1]!.id, THREE], [u[2]!.id, THREE], [r[1]!.id, THREE],
    [u[3]!.id, NONE], [u[4]!.id, NONE],
    [u[5]!.id, NONE2], [u[6]!.id, NONE2],
  ];
  for (const [id, legacyUrn] of holds) await db.memory.update({ where: { id }, data: { legacyUrn } });
  // Every claimant holds a node at `x`, so a ref cannot pass by finding nothing.
  for (const m of [...u, ...r]) {
    await mkNode(m.id);
  }
  // The rename-map claimants: f* are the other user's, o* the caller's.
  const f = [], o = [];
  for (let i = 0; i < 4; i++) f.push(await personal(other.id, `amb-f${i}`));
  for (let i = 0; i < 2; i++) o.push(await personal(caller.id, `amb-o${i}`));
  for (const m of [f[1]!, f[2]!, o[0]!]) {
    await mkNode(m.id);
  }
  await db.urnAlias.createMany({
    data: [
      ['a6059-r1', REN_READER_HAS, f[0]!.id], ['a6059-r2', REN_READER_HAS, o[0]!.id],
      ['a6059-f1', REN_FOREIGN_HAS, f[1]!.id], ['a6059-f2', REN_FOREIGN_HAS, o[1]!.id],
      ['a6059-n3', REN_NONE, f[2]!.id], ['a6059-n4', REN_NONE, f[3]!.id],
      ['a6059-v1', REN_MOVED, f[0]!.id], ['a6059-v2', REN_MOVED, f[3]!.id],
    ].map(([id, urn, entityId]) => ({ id: id!, urn: urn!, entityType: 'MEMORY' as const, entityId: entityId!, reason: 'RENAME' as const })),
  });
  const own = await personal(caller.id, 'amb-own');
  ownNodeId = await mkNode(own.id);
  // The foreign nodes the moved-node aliases point at, named by their memory (u[0..2]), not by id order.
  const foreignNodes = await Promise.all(u.slice(0, 3).map((m) => db.node.findFirstOrThrow({ where: { memoryId: m.id, loc: 'x' }, select: { id: true } })));
  await db.urnAlias.createMany({
    data: [
      ['a6059-m1', MOVED_ONE, foreignNodes[0]!.id], ['a6059-m2', MOVED_ONE, ownNodeId],
      ['a6059-n1', MOVED_NONE, foreignNodes[1]!.id], ['a6059-n2', MOVED_NONE, foreignNodes[2]!.id],
    ].map(([id, urn, entityId]) => ({ id: id!, urn: `${urn}:x`, entityType: 'NODE' as const, entityId: entityId!, reason: 'RENAME' as const })),
  });
  await db.urnAlias.create({ data: { id: 'a6059-v3', urn: `${REN_MOVED}:x`, entityType: 'NODE', entityId: ownNodeId, reason: 'RENAME' } });
  ownNodeUrn = emitNodeUrnV2(own.urn, 'x');
  const rows = await db.memory.findMany({ where: { id: { in: [...u, ...r, ...f, ...o].map((m) => m.id) } }, select: { id: true, urn: true } });
  claimantNames = rows.flatMap((m) => [m.id, m.urn]);
  callerKey = (await mintUserApiKey(db, { userId: caller.id, createdBy: caller.id, label: '6059', issuedVia: 'portal' })).rawKey;
});

/** A node ref under a legacy memory address. */
const at = (addr: string) => `hrn:node:${addr}:x`;

interface GqlBody {
  data?: { nodeBatch: { nodes: Array<{ id: string }>; unavailable: string[] } };
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}
async function gqlBatchParsed(refs: string[]): Promise<{ status: number; body: GqlBody }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${callerKey}` },
    body: JSON.stringify({
      query: 'query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id } unavailable } }',
      variables: { refs },
    }),
  });
  return { status: response.status, body: (await response.json()) as GqlBody };
}
async function gqlBatch(refs: string[]): Promise<string> {
  const { status, body } = await gqlBatchParsed(refs);
  return `${status} ${JSON.stringify(body)}`;
}

function mcp(): ReturnType<typeof createTestableMcpServer> {
  const auth = { userId: caller.id, roles: ['READER'], clientId: `user:${caller.id}` } as AuthContext;
  return createTestableMcpServer(auth, { sessionId: `s-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
}
const mcpBatch = async (refs: string[]): Promise<string> => {
  try {
    return JSON.stringify(await mcp().callTool('amalit_get_nodes', { refs }));
  } catch (e) {
    return `thrown ${(e as Error).name}: ${(e as Error).message}`;
  }
};

const doors: Record<string, (refs: string[]) => Promise<string>> = {
  'MCP amalit_get_nodes refs': mcpBatch,
  'GraphQL nodeBatch(refs:)': gqlBatch,
};
const AMBIGUOUS = /AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/;

for (const [door, call] of Object.entries(doors)) {
  describe(`#6059: ${door}`, () => {
    it('[ambiguous ref the caller reads one holder of, own readable ref]: the whole call is refused', async () => {
      const out = await call([at(ONE), ownNodeUrn]);
      expect(out).toMatch(AMBIGUOUS);
      expect(out).not.toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('claimants [foreign, foreign, own]: refused, not unavailable', async () => {
      const out = await call([at(THREE), ownNodeUrn]);
      expect(out).toMatch(AMBIGUOUS);
      expect(out).not.toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('a moved-node address two nodes claim, the caller reading one: the whole call is refused (alias path)', async () => {
      const out = await call([at(MOVED_ONE), ownNodeUrn]);
      expect(out).toMatch(AMBIGUOUS);
      expect(out).not.toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('a moved-node address the caller reads no claimant of: partial success, as a never-existing address (alias path)', async () => {
      const none = await call([at(MOVED_NONE), ownNodeUrn]);
      const missing = await call([at(MISSING), ownNodeUrn]);
      expect(none).not.toMatch(AMBIGUOUS);
      expect(none).toContain(ownNodeId);
      expect(none.replaceAll(at(MOVED_NONE), 'REF')).toBe(missing.replaceAll(at(MISSING), 'REF'));
    });

    it('rename-map claimants, only the caller\'s own claimant has the node: the whole call is refused', async () => {
      const out = await call([at(REN_READER_HAS), ownNodeUrn]);
      expect(out).toMatch(AMBIGUOUS);
      expect(out).not.toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('rename-map claimants, only the unreadable claimant has the node: refused too, never listed unavailable', async () => {
      const out = await call([at(REN_FOREIGN_HAS), ownNodeUrn]);
      expect(out).toMatch(AMBIGUOUS);
      expect(out).not.toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('rename-map claimants the caller reads none of: partial success, as a never-existing address', async () => {
      const none = await call([at(REN_NONE), ownNodeUrn]);
      const missing = await call([at(MISSING), ownNodeUrn]);
      expect(none).not.toMatch(AMBIGUOUS);
      expect(none).toContain(ownNodeId);
      expect(none.replaceAll(at(REN_NONE), 'REF')).toBe(missing.replaceAll(at(MISSING), 'REF'));
      for (const name of claimantNames) expect(none).not.toContain(name);
    });

    it('a concealed address with a moved-node alias to a node the caller reads: the node is returned, as on main', async () => {
      const out = await call([at(REN_MOVED)]);
      expect(out).not.toMatch(AMBIGUOUS);
      expect(out).toContain(ownNodeId);
      for (const name of claimantNames) expect(out).not.toContain(name);
    });

    it('the refusal is the same whichever readable-claimant address and wherever it sits in the batch', async () => {
      const a = await call([at(ONE), ownNodeUrn]);
      expect(await call([ownNodeUrn, at(ONE)])).toBe(a);
      expect(await call([at(THREE), ownNodeUrn])).toBe(a);
    });

    it('caller reads none of the claimants: partial success, the entry unavailable exactly like a never-existing address', async () => {
      const none = await call([at(NONE), ownNodeUrn]);
      const missing = await call([at(MISSING), ownNodeUrn]);
      expect(none).not.toMatch(AMBIGUOUS);
      expect(none).toContain(ownNodeId);
      // Byte-identical but for the echoed ref itself.
      expect(none.replaceAll(at(NONE), 'REF')).toBe(missing.replaceAll(at(MISSING), 'REF'));
      for (const name of claimantNames) expect(none).not.toContain(name);
    });

    it('two all-foreign addresses and no readable ref: both unavailable, no refusal', async () => {
      const out = await call([at(NONE), at(NONE2)]);
      expect(out).not.toMatch(AMBIGUOUS);
      expect(out).toContain(at(NONE));
      expect(out).toContain(at(NONE2));
    });

    it('a batch with no ambiguous entry is unchanged: partial success', async () => {
      const out = await call([ownNodeUrn, at(MISSING)]);
      expect(out).not.toMatch(AMBIGUOUS);
      expect(out).toContain(ownNodeId);
      expect(out).toContain(at(MISSING));
    });
  });
}

describe('#6059: the two doors refuse alike', () => {
  it('the same error and the same text on MCP and GraphQL, naming no claimant and no count', async () => {
    const m = await mcpBatch([at(ONE), ownNodeUrn]);
    const { body } = await gqlBatchParsed([at(ONE), ownNodeUrn]);
    const err = body.errors?.[0];
    expect(err?.extensions?.code).toBe('AmbiguousLegacyUrnError');
    // The exact text: it names no memory and no count.
    expect(err?.message).toBe(AMBIGUOUS_MESSAGE);
    // The MCP boundary renders the same error message (the harness hands it over as a thrown error).
    expect(m).toBe(`thrown AmbiguousLegacyUrnError: ${AMBIGUOUS_MESSAGE}`);
  });
});

describe('#6059: a malformed memory address in a nodeBatch(refs:) batch behaves as it did before the address was judged', () => {
  // Pinned against the answers of main's resolver (probed on both): an address that is not a memory name answers
  // unavailable; a ref that is not a fully qualified node URN is the caller's validation error. Never an internal error.
  const UNAVAILABLE = ['hrn:node:Bad Org!:mem:x', 'hrn:node:a::b::c::d:x', 'hrn:node:UPPER:Case:x'];
  const NOT_QUALIFIED = ['hrn:node:%%%:x', 'hrn:node:onlyone:x', 'hrn:node::x'];
  const NOT_QUALIFIED_CODE = 'URN_NOT_QUALIFIED';

  for (const ref of UNAVAILABLE) {
    it(`${JSON.stringify(ref)}: listed unavailable, the rest of the batch returns`, async () => {
      const { body } = await gqlBatchParsed([ref, ownNodeUrn]);
      expect(body.errors).toBeUndefined();
      expect(body.data?.nodeBatch.nodes.map((n) => n.id)).toEqual([ownNodeId]);
      expect(body.data?.nodeBatch.unavailable).toEqual([ref]);
    });
  }
  for (const ref of NOT_QUALIFIED) {
    it(`${JSON.stringify(ref)}: the validation error, not an internal one`, async () => {
      const { body } = await gqlBatchParsed([ref, ownNodeUrn]);
      expect(body.errors?.[0]?.message).toMatch(/not a fully qualified node URN/);
      expect(body.errors?.[0]?.extensions?.code).toBe(NOT_QUALIFIED_CODE);
      expect(body.data?.nodeBatch ?? null).toBeNull();
    });
  }

  it('a readable-claimant address beside a malformed one: the whole batch is refused, whatever the order', async () => {
    const malformed = UNAVAILABLE[0]!;
    const first = await gqlBatchParsed([at(ONE), malformed, ownNodeUrn]);
    const last = await gqlBatchParsed([malformed, ownNodeUrn, at(ONE)]);
    for (const { body } of [first, last]) {
      expect(body.errors?.[0]?.message).toBe(AMBIGUOUS_MESSAGE);
      expect(body.errors?.[0]?.extensions?.code).toBe('AmbiguousLegacyUrnError');
      expect(body.data?.nodeBatch ?? null).toBeNull();
    }
  });
});

describe('#6059: a fault of the address lookup is not swallowed by nodeBatch(refs:)', () => {
  // Only a missing or non-memory address is let through to node resolution. A database fault must
  // fail the batch, never let node resolution settle the address by picking one claimant.
  it('a database fault while judging the address fails the batch (no entry listed unavailable, no node returned)', async () => {
    const real = db.memory.findFirst.bind(db.memory);
    let injected = 0;
    const spy = vi.spyOn(db.memory, 'findFirst').mockImplementation(((args: { where?: { urn?: string } }) => {
      if (args?.where?.urn === MISSING) { injected++; return Promise.reject(new Error('simulated database fault')); }
      return real(args as never);
    }) as never);
    try {
      const out = await gqlBatch([at(MISSING), ownNodeUrn]);
      expect(injected).toBeGreaterThan(0);
      expect(out).toMatch(/"errors"/);
      expect(out).not.toContain(ownNodeId);
      expect(out).not.toContain('"unavailable"');
    } finally {
      spy.mockRestore();
    }
  });
});
