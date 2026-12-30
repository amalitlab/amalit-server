/**
 * amalit-server#8635 slice A (follow-ups of #8612, cor:api:120:04): `amalit_list_nodes` paging edges, the column the
 * inherited-boot-prompt re-check reads, and one offset bound shared with `amalit_find_nodes`.
 *
 * - Item 1: the listing's narrowed select keeps `role`. `retainEffective` drops an inherited row whose version AS READ
 *   is a boot prompt (cor:dmo:050:14); without `role` on the row it would serve a boot prompt read in a race.
 * - Item 4: one bound for both tools, and the handler's refusal is what a client sees: the zod shape no longer refuses
 *   a larger offset first with its own text.
 * - Item 5: total equal to limit, offset equal to total, an odd limit at depth 2, paging over an inherited memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { agentBaseInheritance } from '../../modules/platform/lib/agentBaseInheritance.js';

/**
 * The GraphQL Int bound both tools hold `offset` to (`MAX_NODES_OFFSET` in core's findNodesPaging.ts). Redeclared here on
 * purpose, not imported: the test pins the number itself, so a change to the source constant shows up as a failure.
 * The off-by-one at the bound (`>` vs `>=`) is pinned by the #7217 cases in src/composition/mcp/findNodesHasMore7217.test.ts,
 * which this file relies on rather than repeats.
 */
const MAX_NODES_OFFSET = 2147483647;

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.restoreAllMocks(); });

const pad = (i: number) => String(i).padStart(3, '0');
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

async function reader(urn: string) {
  const user = await db.user.create({ data: { handle: `lister-${urn.split('.')[0]}`, roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn, name: 'Paging 8635' } });
  const auth: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { user, org, srv: createTestableMcpServer(auth) };
}

/** A private memory with `big` and `childCount` children `big:cNNN`. */
async function tree(childCount: number) {
  const { user, org, srv } = await reader('paging8635.example');
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { urn: 'paging8635.example:tree', name: 'tree', class: 'private', organizationId: org.id, userId: user.id } });
  await db.node.create({ data: { memoryId: memory.id, loc: 'big', name: 'big' } });
  await db.node.createMany({ data: Array.from({ length: childCount }, (_, i) => ({ memoryId: memory.id, loc: `big:c${pad(i)}`, name: `child ${pad(i)}` })) });
  return { memory, srv, args: { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big' } };
}

/** A base Agent and a derived Agent extending it, each with a system memory; the reader is a member of an App installing the derived one. */
async function inheritance() {
  const { user, org, srv } = await reader('inherit8635.example');
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'READER' } });
  const agent = async (slug: string, baseId?: string) => {
    const memUrn = `${org.urn}:${slug}-system`;
    const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: memUrn } });
    const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
    return { id: a.id, mem: mem.id, memUrn };
  };
  const base = await agent('base');
  const derived = await agent('derived', base.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: derived.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  return { srv, base, derived };
}

describe('#8635 item 1: the listing reads the role its inherited-boot-prompt re-check needs', () => {
  it('an inherited node read while it was a boot prompt is not listed, though it is ordinary again at the re-check', async () => {
    const { srv, base, derived } = await inheritance();
    await db.node.create({ data: { memoryId: base.mem, loc: 'tasks', name: 'Tasks' } });
    await db.node.create({ data: { memoryId: base.mem, loc: 'tasks:keep', name: 'BaseKeep' } });
    const flipped = await db.node.create({ data: { memoryId: base.mem, loc: 'tasks:flip', name: 'BaseFlip' } });

    // The seam: nodeReadTools reaches these through core's memoryInheritance.ts, whose `memoryInheritance` need the
    // composition provides as this same `agentBaseInheritance` object (src/composition/hooks.ts), so spying on its methods
    // intercepts the handler's calls. If it did not, the flipped node would be listed and the case would fail.
    // A concurrent writer: the node becomes a boot prompt after the scope snapshot (so the listing reads it as one),
    // and is ordinary again before the re-check runs (so only the role on the row as read can drop it).
    const scope = agentBaseInheritance.effectiveScope;
    const retain = agentBaseInheritance.retainEffective;
    vi.spyOn(agentBaseInheritance, 'effectiveScope').mockImplementation(async (d, ids) => {
      const out = await scope(d, ids);
      await db.node.update({ where: { id: flipped.id }, data: { role: 'boot-prompt', name: 'BaseFlipBoot' } });
      return out;
    });
    vi.spyOn(agentBaseInheritance, 'retainEffective').mockImplementation(async (d, rows, s) => {
      await db.node.update({ where: { id: flipped.id }, data: { role: null } });
      return retain(d, rows, s);
    });

    const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${derived.memUrn}`, parentRel: 'tasks' });
    expect(text).toContain('BaseKeep');
    expect(text).not.toContain('BaseFlip');
  });
});

describe('#8635 item 4: one offset bound for amalit_list_nodes and amalit_find_nodes, answered by the handler', () => {
  it.each(['amalit_list_nodes', 'amalit_find_nodes'])('%s: the shape passes a larger offset on, so the handler line answers it', async (tool) => {
    const { srv } = await tree(0);
    // The SDK parses arguments with this schema before the handler runs: a `.max` here would answer first, in zod's words.
    expect(srv.toolParamSchema(tool, 'offset').parse(MAX_NODES_OFFSET + 1)).toBe(MAX_NODES_OFFSET + 1);
    expect(srv.toolParamSchema(tool, 'offset').parse(1.9)).toBe(1.9); // still truncated by the handler (#7217), not refused
  });

  it.each([
    ['amalit_list_nodes', { parentRel: 'big' }],
    ['amalit_find_nodes', { query: 'child' }],
  ] as const)('%s refuses an offset past the bound in the same words', async (tool, extra) => {
    const { srv, args } = await tree(1);
    const text = await srv.callToolText(tool, { memoryUrn: args.memoryUrn, ...extra, offset: MAX_NODES_OFFSET + 1 });
    expect(text).toBe(`offset must be at most ${MAX_NODES_OFFSET} (the GraphQL Int bound, one paging rule on every transport).`);
  });
});

describe('#8635 item 5: paging edges', () => {
  it('a total equal to the limit is one whole page: no cut line', async () => {
    const { srv, args } = await tree(20);
    const text = await srv.callToolText('amalit_list_nodes', { ...args, limit: 20 });
    expect([...text.matchAll(/:big:c(\d{3})\b/g)]).toHaveLength(20);
    expect(cutLine(text)).toEqual([]);
  });

  it('an offset equal to the total is past the end and says how many entries there are', async () => {
    const { srv, args } = await tree(20);
    const text = await srv.callToolText('amalit_list_nodes', { ...args, limit: 7, offset: 20 });
    expect(text).toBe('offset 20 is past the end of this listing (20 entries); send an offset below 20.');
  });

  it('an odd limit at depth 2 pages parents and children together, with none lost or repeated', async () => {
    const { memory, srv, args } = await tree(0);
    for (let i = 0; i < 4; i++) {
      await db.node.createMany({ data: [
        { memoryId: memory.id, loc: `big:p${i}`, name: `p${i}` },
        { memoryId: memory.id, loc: `big:p${i}:a`, name: `p${i}a` },
        { memoryId: memory.id, loc: `big:p${i}:b`, name: `p${i}b` },
      ] });
    }
    const rows: string[] = [];
    const cuts: string[] = [];
    for (let offset = 0; offset < 12; offset += 5) {
      const text = await srv.callToolText('amalit_list_nodes', { ...args, depth: 2, limit: 5, offset });
      rows.push(...[...text.matchAll(/:big:(p\d(?::[ab])?) —/g)].map((m) => m[1]));
      cuts.push(...cutLine(text));
    }
    expect(rows).toEqual(['p0', 'p0:a', 'p0:b', 'p1', 'p1:a', 'p1:b', 'p2', 'p2:a', 'p2:b', 'p3', 'p3:a', 'p3:b']);
    expect(cuts).toEqual([
      '[cut] Showing entries 1-5 of 12 (limit 5); send offset: 5 for the next page.',
      '[cut] Showing entries 6-10 of 12 (limit 5); send offset: 10 for the next page.',
      '[end] Showing entries 11-12 of 12 (limit 5); no more entries.',
    ]);
  });

  it('pages over an inherited memory: own and inherited entries in one order, an override shown once, base boot prompts never', async () => {
    const { srv, base, derived } = await inheritance();
    await db.node.create({ data: { memoryId: base.mem, loc: 'tasks', name: 'Tasks' } });
    for (const s of ['a', 'c', 'e']) await db.node.create({ data: { memoryId: base.mem, loc: `tasks:${s}`, name: `base-${s}` } });
    await db.node.create({ data: { memoryId: base.mem, loc: 'tasks:boot', name: 'base-boot', role: 'boot-prompt' } });
    for (const s of ['b', 'd']) await db.node.create({ data: { memoryId: derived.mem, loc: `tasks:${s}`, name: `own-${s}` } });
    await db.node.create({ data: { memoryId: derived.mem, loc: 'tasks:c', name: 'own-c' } }); // overrides base-c

    const names: string[] = [];
    const cuts: string[] = [];
    for (let offset = 0; offset < 6; offset += 2) {
      const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${derived.memUrn}`, parentRel: 'tasks', limit: 2, offset });
      names.push(...[...text.matchAll(/ — ((?:base|own)-[a-z]+) \[/g)].map((m) => m[1]));
      cuts.push(...cutLine(text));
    }
    expect(names).toEqual(['base-a', 'own-b', 'own-c', 'own-d', 'base-e']);
    expect(cuts.at(-1)).toBe('[end] Showing entries 5-5 of 5 (limit 2); no more entries.');
  });
});
