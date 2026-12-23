/**
 * #8194 (ruling QLZ A, Holger 2026-12-15: "Return the node everywhere"; hrn:node:hadronmemory.com:specs:cor:api:040:01):
 * MCP `amalit_get_node` and `amalit_get_nodes` read an INHERITED node through its `#data` address, as GraphQL `node(ref:)`
 * does (#6641). An Agent's system memory reads through to its base (cor:dmo:050:14); the inherited step tried only the
 * literal loc (`<loc>#data`), so the base's `<loc>` was never read.
 *
 * Pinned, per the gate (Xan, #8194) and Vera's FIT condition:
 *   1. Clark's table: the child's address of a base node, with and without `#data`, returns the base node on both tools.
 *   2. The literal loc first: a base row whose loc is literally `<loc>#data` wins over the base's `<loc>`.
 *   3. The child's own moved node still beats the base's inherited one through `#data`, as through the plain address.
 *   4. The inherited read's own access rule decides: a caller who cannot read the child answers exactly as for a missing loc.
 *   5. An unregistered fragment (`#x`) of an inherited node stays not found / unavailable.
 * The tests live in `composition` because they drive the MCP tools through the assembled server.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let org: { id: string; urn: string };
let reader: string;
let outsider: string;
let base: { id: string; mem: string; memUrn: string };
let child: { id: string; mem: string; memUrn: string };

const urn = (loc: string, memUrn: string) => `hrn:node:${memUrn}:${loc}`;
const childUrn = (loc: string) => urn(loc, child.memUrn);

async function node(loc: string, content: string, memoryId: string) {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content } });
}

async function agent(slug: string, extendsId?: string) {
  const memUrn = `${org.urn}:${slug}-system`;
  const m = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: memUrn } });
  const a = await db.agent.create({
    data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: m.id, extendsAgentId: extendsId ?? null },
  });
  return { id: a.id, mem: m.id, memUrn };
}

const mcpAuth = (userId: string): AuthContext => ({ userId, roles: ['READER'], clientId: `user:${userId}` } as AuthContext);
const getNode = (ref: string, userId = reader) => createTestableMcpServer(mcpAuth(userId)).callToolText('amalit_get_node', { urn: ref });
const getNodes = (refs: string[], userId = reader) => createTestableMcpServer(mcpAuth(userId)).callToolText('amalit_get_nodes', { refs });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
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
});

describe('#8194 MCP: an inherited node through the child\'s #data address (Clark\'s table)', () => {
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
  });

  it('amalit_get_nodes returns the base node for the child address with #data, and lists nothing unavailable', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    const text = await getNodes([`${childUrn('processes:release')}#data`]);
    expect(text).toContain('INHERITED-BODY');
    expect(text).not.toContain('unavailable');
  });
});

describe('#8194 MCP: the literal loc first, then the parent, for an inherited node', () => {
  it('a base row whose loc is literally <loc>#data wins over the base\'s <loc>, on both tools', async () => {
    await node('q', 'PARENT-BODY', base.mem);
    await node('q#data', 'LITERAL-BODY', base.mem);
    for (const text of [await getNode(childUrn('q#data')), await getNodes([childUrn('q#data')])]) {
      expect(text).toContain('LITERAL-BODY');
      expect(text).not.toContain('PARENT-BODY');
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
    expect(deniedMany.replaceAll('release', 'X')).toBe(missingMany.replaceAll('never', 'X'));
  });

  it('a reader of the child gets nothing the base does not pass down: a missing base loc stays not found through #data', async () => {
    const one = await getNode(`${childUrn('processes:never')}#data`);
    expect(one).toContain('not found');
    expect(await getNodes([`${childUrn('processes:never')}#data`])).toContain('1 unavailable');
  });
});

describe('#8194 MCP: an unregistered fragment of an inherited node stays not found', () => {
  it('#x is not found on amalit_get_node and unavailable on amalit_get_nodes', async () => {
    await node('processes:release', 'INHERITED-BODY', base.mem);
    expect(await getNode(`${childUrn('processes:release')}#x`)).not.toContain('INHERITED-BODY');
    const many = await getNodes([`${childUrn('processes:release')}#x`]);
    expect(many).not.toContain('INHERITED-BODY');
    expect(many).toContain(`${childUrn('processes:release')}#x`);
  });
});
