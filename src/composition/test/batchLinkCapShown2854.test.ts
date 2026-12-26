/**
 * hadron-server#2854 (cor:api:040:02, cor:api:140:03): the links `amalit_get_nodes` counts against its cap are the links it
 * SHOWS, for the two shapes a stored-edge fixture does not reach.
 *  - An inherited node (#1885): its edges come through the child it is read through. Links into a memory the caller cannot
 *    read are neither shown nor counted, so the cap refusal says nothing of them; readable ones are counted and refuse.
 *  - A branch-only read (#5412): it serves no edges, so it is never refused for them.
 * Count and render are one function (`resolveShownEdges`), and each case asserts the answer shows what was counted.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { BATCH_READ_MAX_EDGES } from '../../modules/core/lib/batchRead.js';
import { batchShownLinkCount } from '../../modules/core/mcp/readProjection.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';

type ToolResult = { isError?: boolean; content: Array<{ text?: string }> };
const text = (r: ToolResult) => r.content.map((c) => c.text ?? '').join('');
const tagCount = (out: string, tag: string) => out.split(`${tag}-`).length - 1;
async function links(memoryId: string, from: string, to: string, count: number, tag: string) {
  await db.edge.createMany({ data: Array.from({ length: count }, (_, i) =>
    ({ id: generateId(), loc: `${from}:${tag}-${i}`, name: `${tag}-${i}`, memoryId, sourceId: from, targetId: to })) as never });
}

describe('amalit_get_nodes link cap, an inherited node (#2854)', () => {
  let reader: string;
  let engineerMem: string;
  let release: string;
  let openDoc: string;
  let closedDoc: string;
  let childUrn: string;
  const call = (refs: string[]) => createTestableMcpServer({ workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}` })
    .callTool('amalit_get_nodes', { refs }) as Promise<ToolResult>;

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    const org = await db.organization.create({ data: { name: 'Cap', urn: `cap-${n}.example` }, select: { id: true, urn: true } });
    const other = await db.organization.create({ data: { name: 'CapOther', urn: `cap-other-${n}.example` }, select: { id: true, urn: true } });
    reader = (await db.user.create({ data: { handle: `cap-reader-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const agent = async (slug: string, baseId?: string) => {
      const memUrn = `${org.urn}:${slug}-system`;
      const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: memUrn } });
      const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
      return { id: a.id, mem: mem.id, memUrn };
    };
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer.id);
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: backend.id } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    const open = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Open', urn: `${org.urn}:open`, visibility: 'PUBLIC' } });
    const closed = await db.memory.create({ data: { class: 'knowledge', organizationId: other.id, name: 'Closed', urn: `${other.urn}:closed`, visibility: 'ORGANIZATION' } });
    const mk = async (memoryId: string, loc: string) => (await db.node.create({ data: { memoryId, loc, name: loc, content: `${loc} body` } })).id;
    engineerMem = engineer.mem;
    release = await mk(engineer.mem, 'processes:release');
    openDoc = await mk(open.id, 'docs:open');
    closedDoc = await mk(closed.id, 'docs:closed');
    childUrn = `hrn:node:${backend.memUrn}:processes:release`;
  });

  it('readable links are shown and counted: the answer shows exactly what was counted', async () => {
    await links(engineerMem, release, openDoc, 9, 'seen');
    const out = text(await call([childUrn]));
    expect(out).toContain('returned 1 node(s)');
    expect(tagCount(out, 'seen')).toBe(9);
  }, 170_000);

  it('links into a memory the caller cannot read are neither shown nor counted: the answer shows what was counted', async () => {
    await links(engineerMem, release, openDoc, 10, 'seen');
    await links(engineerMem, release, closedDoc, 40, 'hid');
    const res = await call([childUrn]);
    expect(res.isError).toBeFalsy();
    const out = text(res);
    expect(tagCount(out, 'seen')).toBe(10);
    expect(tagCount(out, 'hid')).toBe(0);
  }, 170_000);
});

describe('amalit_get_nodes link cap, a branch-only read (#5412, #2854)', () => {
  it('serves no edges, so it is never refused for links; a whole-memory grant on the same shape is refused', async () => {
    await cleanDb(db);
    await upsertPlatformActions(db);
    const org = (await createDbOrgAndGraph(db, { orgName: 'cap-branch', graphName: 'base' })).org;
    const alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
    const keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
    await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
    const grant = (values: Record<string, unknown>) => insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
    const memory = async () => {
      const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
      await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
      const m = await db.memory.create({
        data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
      });
      const docs = (await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs', name: 'docs', content: 'body' } as never })).id;
      const other = (await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs:other', name: 'other', content: 'body' } as never })).id;
      await links(m.id, docs, other, BATCH_READ_MAX_EDGES + 1, 'bl');
      return { m: m as unknown as { id: string; urn: string }, docs };
    };
    const branch = await memory();
    const whole = await memory();
    await grant({ memory: branch.m.id, branch: 'docs' });
    await grant({ memory: whole.m.id });
    const mcp = () => createTestableMcpServer({ workerCredential: null, appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
    const viaBranch = await mcp().callTool('amalit_get_nodes', { refs: [emitNodeUrnV2(branch.m.urn, 'docs')] }) as ToolResult;
    expect(viaBranch.isError).toBeFalsy();
    expect(text(viaBranch)).toContain('returned 1 node(s)');
    expect(tagCount(text(viaBranch), 'bl')).toBe(0);
    const viaWhole = await mcp().callTool('amalit_get_nodes', { refs: [emitNodeUrnV2(whole.m.urn, 'docs')] }) as ToolResult;
    expect(viaWhole.isError).toBe(true);
  }, 170_000);
});

/** The inherited-chain world of #2854: `back` extends `eng` extends `grand`, an organization the reader cannot read. */
async function inheritedWorld(tag: string) {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: tag, urn: `${tag}-${n}.example` } });
  const foreign = await db.organization.create({ data: { name: `${tag} Grand`, urn: `${tag}-grand-${n}.example` } });
  const reader = (await db.user.create({ data: { handle: `${tag}-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  const agent = async (o: { id: string; urn: string }, slug: string, baseId?: string) => {
    const mem = await db.memory.create({ data: { class: 'system', organizationId: o.id, name: slug, urn: `${o.urn}:${slug}-system` } });
    const a = await db.agent.create({ data: { organizationId: o.id, name: slug, urn: `${o.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
    return { id: a.id, mem: mem.id };
  };
  const grand = await agent(foreign, 'grand');
  const eng = await agent(org, 'eng', grand.id);
  const back = await agent(org, 'back', eng.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: back.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  const open = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Open', urn: `${org.urn}:open`, visibility: 'PUBLIC' } });
  const mk = async (memoryId: string, loc: string) => db.node.create({ data: { memoryId, loc, name: loc, content: 'b' } });
  const release = await mk(eng.mem, 'processes:release');
  const hidden = await mk(grand.mem, 'docs:hidden');
  const seen = await mk(eng.mem, 'docs:seen');
  // A node OUTSIDE the chain that the reader can read.
  const outside = await mk(open.id, 'docs:outside');
  const inherited = async () => {
    const row = await db.node.findUniqueOrThrow({ where: { id: release.id }, include: { outgoingEdges: { include: { target: true } }, incomingEdges: { include: { source: true } }, memory: { select: { isEncrypted: true } } } });
    return { ...row, inheritedFrom: { agentId: eng.id, agentUrn: `${org.urn}:eng`, via: back.mem } };
  };
  const auth = { userId: reader, roles: ['READER'], clientId: `user:${reader}` } as AuthContext;
  return { eng, grand, release, hidden, seen, outside, inherited, auth };
}

describe('batchShownLinkCount, an inherited node whose links end in a base the caller cannot read (#2854, SEC F3; hadron-internal#82)', () => {
  // hadron-internal#82 (cor:dmo:050:14, Decided): the chain's own memories come through the child, so a link held in or ending in a chain base
  // the caller cannot read in their own right is SHOWN, and so counted: the count is the number of edges GraphQL's `Node.outgoingEdges` lists for
  // the same reader. (Before #82 these two cases counted such links as 0, which was MCP's alone: GraphQL showed them.)
  const graphqlCount = async (w: Awaited<ReturnType<typeof inheritedWorld>>) => {
    const ctx = { workerCredential: null, db, userId: w.auth.userId, roles: ['READER'] } as never;
    return ((await ((resolvers as any).Node.outgoingEdges(await w.inherited(), {}, ctx))) as unknown[]).length;
  };

  it('links into a chain base the caller cannot read come through the child: shown ones and those are counted, as GraphQL lists them', async () => {
    const w = await inheritedWorld('f3');
    await links(w.eng.mem, w.release.id, w.hidden.id, 8, 'hid');
    await links(w.eng.mem, w.release.id, w.seen.id, 3, 'seen');
    const inherited = await w.inherited();
    expect(await graphqlCount(w)).toBe(11);
    expect(await batchShownLinkCount(w.auth, inherited as never)).toBe(11);
    expect(await batchShownLinkCount(w.auth, inherited as never, { remaining: 11 })).toBe(11); // exactly at the budget is not over
    expect(await batchShownLinkCount(w.auth, inherited as never, { remaining: 5 })).toBe(6); // the walk stops at the first one past it
  }, 170_000);

  it('edges HELD in a chain base the caller cannot read, to a readable node outside the chain, come through the child too', async () => {
    const w = await inheritedWorld('o6905');
    await links(w.grand.mem, w.release.id, w.outside.id, 8, 'held');
    await links(w.eng.mem, w.release.id, w.outside.id, 3, 'seen');
    const inherited = await w.inherited();
    expect(await graphqlCount(w)).toBe(11);
    expect(await batchShownLinkCount(w.auth, inherited as never)).toBe(11);
    expect(await batchShownLinkCount(w.auth, inherited as never, { remaining: 5 })).toBe(6);
  }, 170_000);

  it('an edge held in, or ending in, a memory OUTSIDE the chain that the caller cannot read is never counted (the one thing that is still refused)', async () => {
    const w = await inheritedWorld('x82');
    const closed = await db.memory.create({ data: { class: 'knowledge', organizationId: (await db.organization.create({ data: { name: 'closed82', urn: `closed82-${generateId().slice(-6)}.example` } })).id, name: 'Closed', urn: `closed82-${generateId().slice(-6)}:c`, visibility: 'ORGANIZATION' } as never });
    const closedNode = await db.node.create({ data: { memoryId: closed.id, loc: 'docs:closed', name: 'closed', content: 'b' } });
    await links(w.eng.mem, w.release.id, closedNode.id, 4, 'toclosed'); // ends outside the chain, unreadable
    await links(closed.id, w.release.id, w.seen.id, 4, 'heldclosed'); // held outside the chain, unreadable
    await links(w.eng.mem, w.release.id, w.seen.id, 2, 'seen');
    const inherited = await w.inherited();
    expect(await graphqlCount(w)).toBe(2);
    expect(await batchShownLinkCount(w.auth, inherited as never)).toBe(2);
  }, 170_000);

  it('a budget with more shown links than remaining + 1 stops the walk at exactly remaining + 1 (#6905)', async () => {
    const w = await inheritedWorld('c6905');
    await links(w.eng.mem, w.release.id, w.seen.id, 6, 'seen');
    const inherited = await w.inherited();
    // 6 shown links, budget 2: the walk stops at the first one past the budget, so the count is exactly 3, not 6.
    expect(await batchShownLinkCount(w.auth, inherited as never, { remaining: 2 })).toBe(3);
  }, 170_000);
});
