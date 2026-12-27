/**
 * amalit-server#8911: two loc doors answer one way.
 *
 * 1. An edge between two STORED nodes whose locs hold white space, with no loc sent, derives its loc from them. The
 *    MCP door carries that derived loc, as GraphQL `createEdge` does (a carried loc is not authored, ruling A on #8898);
 *    only a loc the caller SUPPLIES is held to the grammar, on both doors.
 * 2. A node update by memory + loc whose loc holds a NUL or a lone surrogate is refused BAD_USER_INPUT before any
 *    Channel lookup (the lookup would throw a database error for text no node can hold).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { addEdge, createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';

let admin: { id: string };
let memory: { id: string; urn: string };
let spacedA: { id: string; loc: string };
let spacedB: { id: string; loc: string };
let plain: { id: string; loc: string };

const gqlCtx = (): Context => ({ workerCredential: null, db, roles: ['ADMIN'], userId: admin.id });
const adminAuth = (): AuthContext => ({ workerCredential: null, userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` });
const urnOf = (n: { loc: string }) => `hrn:node:${memory.urn}:${n.loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'loc8911-org', urn: 'loc8911-org' } });
  admin = await db.user.create({ data: { githubId: 8911, githubUsername: 'loc8911-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'loc8911-mem' }, gqlCtx());
  // Stored before today's grammar: a loc with a space in it.
  spacedA = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'old notes:first one', name: 'first one' } });
  spacedB = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'old notes:second one', name: 'second one' } });
  plain = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'plain', name: 'plain' } });
});

afterEach(() => vi.restoreAllMocks());

/** Spies on every Channel read and on the node lookups that follow it: none may run for an unstorable loc. The first is `channel.findMany`, the lookup that threw. */
const channelAndNodeLookups = () => [
  vi.spyOn(db.channel, 'findMany'), vi.spyOn(db.channel, 'findFirst'), vi.spyOn(db.channel, 'findUnique'), vi.spyOn(db.channel, 'count'),
  vi.spyOn(db.node, 'findUnique'), vi.spyOn(db.node, 'findFirst'),
];

describe('amalit-server#8911 item 1: the edge loc derived from stored endpoints is carried, not validated', () => {
  it('the MCP door writes an edge between two stored spaced nodes, as GraphQL createEdge does', async () => {
    const viaMcp = await addEdge({ sourceUrn: urnOf(spacedA), targetUrn: urnOf(spacedB), name: 'next', auth: adminAuth() });
    expect(viaMcp).not.toHaveProperty('error');

    const viaGraphql = await (resolvers.Mutation as any).createEdge(
      {}, { sourceRef: urnOf(spacedB), targetRef: urnOf(spacedA), name: 'next' }, gqlCtx(),
    );
    expect(viaGraphql).toBeTruthy();

    const edges = await db.edge.findMany({ where: { memoryId: memory.id }, select: { loc: true } });
    const stored = new Set(edges.map((e) => e.loc));
    expect(stored).toEqual(new Set([
      `${spacedA.loc}:next:${spacedB.loc}`, // written through the MCP door
      `${spacedB.loc}:next:${spacedA.loc}`, // written through GraphQL createEdge
    ]));
  });

  it('a spaced endpoint on either side alone is carried too', async () => {
    expect(await addEdge({ sourceUrn: urnOf(spacedA), targetUrn: urnOf(plain), name: 'to', auth: adminAuth() })).not.toHaveProperty('error');
    expect(await addEdge({ sourceUrn: urnOf(plain), targetUrn: urnOf(spacedB), name: 'from', auth: adminAuth() })).not.toHaveProperty('error');
  });

  it('a NEW caller-supplied loc with white space is still refused on the MCP door, and writes nothing', async () => {
    const result = await addEdge({ sourceUrn: urnOf(plain), targetUrn: urnOf(spacedA), name: 'next', loc: 'new loc with space', auth: adminAuth() });
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toMatch(/loc/i);
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(0);
  });
});

describe('amalit-server#8911 item 1: the caller\'s name inside a derived loc stays safe', () => {
  // The name is slugified to one valid atom when the loc derives (`deriveEdgeLoc`), so nothing the caller types reaches the loc unsanitized.
  it.each(['a b', 'x$y', 'Ünï cödé'])('a name %j derives a valid loc and writes the edge', async (name) => {
    const result = await addEdge({ sourceUrn: urnOf(plain), targetUrn: urnOf(spacedA), name, auth: adminAuth() });
    expect(result, JSON.stringify(result)).not.toHaveProperty('error');
    const edge = await db.edge.findFirstOrThrow({ where: { memoryId: memory.id } });
    expect(edge.loc.startsWith('plain:') && edge.loc.endsWith(`:${spacedA.loc}`)).toBe(true);
    expect(edge.loc.slice('plain:'.length, -`:${spacedA.loc}`.length)).toMatch(/^[a-z0-9][a-z0-9._-]*$/i);
  });

  it.each([['a NUL byte', 'x\u0000y'], ['a lone surrogate', 'x\ud800y']])('a name holding %s is refused typed, with no edge written', async (_label, name) => {
    const result = await addEdge({ sourceUrn: urnOf(plain), targetUrn: urnOf(spacedA), name, auth: adminAuth() });
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toMatch(/bad_user_input/i);
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(0);
  });
});

describe('amalit-server#8911 item 2: an unstorable loc on a node update is refused before the Channel lookup', () => {
  it.each([
    ['a NUL byte', 'notes\u0000x'],
    ['a lone surrogate', 'notes\ud800x'],
  ])('refuses %s as BAD_USER_INPUT and queries no Channel', async (_label, loc) => {
    const lookups = channelAndNodeLookups();
    await expect((resolvers.Mutation as any).updateNode({}, { input: { memoryRef: memory.urn, loc, name: 'x' } }, gqlCtx()))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
  });

  it('a well-formed loc still reaches the Channel lookup (the spy is live)', async () => {
    const [channelRead] = channelAndNodeLookups();
    await (resolvers.Mutation as any).updateNode({}, { input: { memoryRef: memory.urn, loc: plain.loc, name: 'renamed' } }, gqlCtx());
    expect(channelRead).toHaveBeenCalled();
  });

  // The MCP update door takes the node as a URN; a loc holding unstorable text answers typed there too, never a database error.
  it.each([
    ['a NUL byte', 'notes\u0000x'],
    ['a lone surrogate', 'notes\ud800x'],
  ])('the MCP update door refuses %s typed, with no Channel lookup', async (_label, loc) => {
    const lookups = channelAndNodeLookups();
    const result = await createTestableMcpServer({ workerCredential: null, userId: admin.id, roles: ['ADMIN'] })
      .callTool('amalit_update_node', { urn: `hrn:node:${memory.urn}:${loc}`, name: 'x' }) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toMatch(/prisma|invocation|postgres|request id/i);
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
  });
});
