/**
 * amalit-server#8635 slice B (item 2; cor:api:120:04): `amalit_list_nodes` reads a bounded set from the database.
 *
 * Before: the listing read every live descendant of the prefix (one row per node, whatever the depth asked), and computed
 * the synthesized parents and the child counts from that whole set in the server. After: the rows within the depth window
 * plus one level below it come back as rows; everything deeper comes back as one row per window ancestor (an aggregate),
 * so the rows read follow the size of the window, not of the subtree under it.
 *
 * - The bound: the statements and rows a listing reads do not change when the subtree under its window grows.
 * - The same answer: every listing below is the literal text main gave before the change (captured at f8e408ed68), across
 *   depths 1 to 3, gaps under a missing parent, the runnable filter, paging, an inherited memory (an override, a boot
 *   prompt, a deep inherited branch), a branch-scoped memory and a parent that resolves in two memories.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { newWorkScope, runInWorkScope } from '../../shared/lib/telemetry/workScope.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant } from '../../modules/platform/test/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 60_000 });
afterEach(() => { vi.restoreAllMocks(); });

type Srv = ReturnType<typeof createTestableMcpServer>;

async function reader(urn: string) {
  const user = await db.user.create({ data: { handle: `lister-${urn.split('.')[0]}`, roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn, name: 'Bounded 8635' } });
  const auth: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { user, org, srv: createTestableMcpServer(auth) };
}

type Seed = string | { loc: string; name?: string; nodeType?: string; role?: string; isRunnable?: boolean; deleted?: boolean };
async function seed(memoryId: string, rows: Seed[]) {
  await db.node.createMany({
    data: rows.map((r) => {
      const s = typeof r === 'string' ? { loc: r } : r;
      return {
        memoryId, loc: s.loc, name: s.name ?? s.loc, nodeType: s.nodeType ?? 'info', role: s.role ?? null,
        isRunnable: s.isRunnable ?? null, deletedAt: s.deleted ? new Date() : null,
      };
    }),
  });
}

/** A comment node at `loc` on `targetId`, as the comment path makes one (the node and its comment_meta together). */
async function comment(memoryId: string, loc: string, targetId: string, userId: string) {
  await db.$transaction(async (tx) => {
    const c = await tx.node.create({ data: { memoryId, loc, name: `comment ${loc}`, nodeType: 'comment', content: 'a comment' } });
    await tx.commentMeta.create({ data: { nodeId: c.id, targetNodeId: targetId, threadState: 'OPEN', authorKey: `u:${userId}` } });
    await tx.edge.create({ data: {
      memoryId, sourceId: c.id, targetId, loc: `${loc}:anchor`, name: 'comments_on',
      governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'd'.repeat(64),
    } as never });
  });
}

/** The statements and rows one tool call reads, from the work scope the database client counts into (#7097). */
async function measured(srv: Srv, args: Record<string, unknown>) {
  const scope = newWorkScope('mcp');
  const text = await runInWorkScope(scope, () => srv.callToolText('amalit_list_nodes', args));
  return { text, ops: scope.dbOps, rows: scope.dbRows };
}

/**
 * #9613: the tool is charged before it runs. The exact path's statements and rows vary with what the counters already hold
 * (a running server counts in memory, with none), and this file measures the listing's own reads, so the admission is stubbed.
 * #9782: in EVERY describe that measures, not only the first: the admission reads the caller's rows of the current rate window (one row
 * once an earlier call made it, none in a new window), so a measurement that includes it changes by one row when the window rolls over
 * between two identical calls, which is what failed 'another tenant' under CPU load ("expected 29 to be 30").
 */
function stubAdmission() {
  const real = db.$transaction.bind(db) as (...a: unknown[]) => unknown;
  vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
    if (typeof args[0] === 'function' && String(args[0]).includes('admitRateInTx')) return Promise.resolve({ admitted: true, retryAfterSeconds: 0, fieldClass: 'FAN_OUT_READS' });
    return real(...args);
  }) as never);
}

describe('#8635 slice B: the rows a listing reads follow its window, not the subtree under it', () => {
  beforeEach(async () => {
    await cleanDb(db);
    stubAdmission();
  });

  /**
   * `top` with four children, each the head of a chain reaching exactly `depth` levels below `top` (the window, the same in
   * every world of one depth); under each chain's last node, `fanout` children, each the head of a chain `deep` levels long
   * (everything below the window).
   */
  async function world(depth: number, fanout: number, deep: number, elsewhere = 0) {
    const { user, org, srv } = await reader('bound8635.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
    const memory = await db.memory.create({ data: { urn: 'bound8635.example:kb', name: 'kb', class: 'private', organizationId: org.id, userId: user.id } });
    const rows: string[] = ['top'];
    for (let c = 0; c < 4; c++) {
      let leaf = `top:c${c}`;
      rows.push(leaf);
      for (let w = 2; w <= depth; w++) { leaf = `${leaf}:w${w}`; rows.push(leaf); }
      for (let f = 0; f < fanout; f++) {
        let loc = `${leaf}:f${f}`;
        rows.push(loc);
        for (let d = 1; d < deep; d++) { loc = `${loc}:d${d}`; rows.push(loc); }
      }
    }
    // Outside the listed parent: nothing of it may be read, however deep (the prefix bounds the aggregate too).
    for (let e = 0; e < elsewhere; e++) rows.push(`topx:e${e}`, `topx:e${e}:a:b:c:d`, `top-x:e${e}:a:b:c:d`);
    await seed(memory.id, rows);
    return { srv, memoryUrn: `ama:mem:${memory.urn}` };
  }

  it.each([1, 2, 3])('depth %i: a subtree eight times larger below the window reads the same statements and rows', async (depth) => {
    const small = await world(depth, 2, 1);
    const a = await measured(small.srv, { memoryUrn: small.memoryUrn, parentRel: 'top', depth });
    await cleanDb(db);
    const large = await world(depth, 16, 4, 24);
    const b = await measured(large.srv, { memoryUrn: large.memoryUrn, parentRel: 'top', depth });
    expect(b.ops).toBe(a.ops);
    expect(b.rows).toBe(a.rows);
    // The window is the same in both: depth 1 shows the four children, each with its child count.
    if (depth === 1) {
      expect(a.text).toContain('top:c0 — top:c0 [info] (2 children)');
      expect(b.text).toContain('top:c0 — top:c0 [info] (16 children)');
    }
  });

  // amalit-server#8849: `depth` is `z.number()`, so a fraction reaches `listingWindow`, which floors it. Nothing else decided
  // floor against ceil: with `ceil`, 1.5 would read the rows of depth 2 and 2.9 those of depth 3.
  it.each([[1.5, 1], [2.9, 2], [1.01, 1]])('depth %f reads the same statements and rows as depth %i (the window floors)', async (fraction, whole) => {
    // Four levels of window-sized chains and a subtree below, so each whole depth reads a different number of rows.
    const w = await world(3, 2, 2);
    const args = { memoryUrn: w.memoryUrn, parentRel: 'top' };
    const exact = await measured(w.srv, { ...args, depth: whole });
    const next = await measured(w.srv, { ...args, depth: whole + 1 });
    const fractional = await measured(w.srv, { ...args, depth: fraction });
    // The two whole depths differ in rows read and in what they show, so the pin can tell floor from ceil.
    expect(next.rows).toBeGreaterThan(exact.rows);
    expect(next.text).not.toBe(exact.text);
    expect(fractional.ops).toBe(exact.ops);
    expect(fractional.rows).toBe(exact.rows);
    expect(fractional.text).toBe(exact.text);
  });
  // #9134: the other floor, one window per branch root, is reached only by a whole-memory listing of a branch-limited reader.
  it('a branch-limited listing of the whole memory at depth 1.5 reads and answers as at depth 1 (each root floors)', async () => {
    await seedBranchRig('br9134');
    const m = await alicesMemory();
    await seed(m.id, ['docs', 'docs:api', 'docs:api:v1', 'docs:api:v1:x', 'other']);
    await activeGrant({ memory: m.id, branch: 'docs' });
    const srv = createTestableMcpServer(keyAuth());
    const args = { memoryUrn: `hrn:mem:${m.urn}` };
    const exact = await measured(srv, { ...args, depth: 1 });
    const next = await measured(srv, { ...args, depth: 2 });
    const fractional = await measured(srv, { ...args, depth: 1.5 });
    expect(next.rows).toBeGreaterThan(exact.rows);
    expect(next.text).not.toBe(exact.text);
    expect(fractional.ops).toBe(exact.ops);
    expect(fractional.rows).toBe(exact.rows);
    expect(fractional.text).toBe(exact.text);
  });
});

describe('#8635 slice B: the same answer as before, literally', () => {
  beforeEach(async () => { await cleanDb(db); stubAdmission(); });

  // #9782: a measurement of a listing's own reads must not include the admission's. The admission reads the caller's rows of the current
  // rate window (one row once an earlier call made it, none in a new window), so two identical calls measured on either side of a window
  // rollover differed by one row ("expected 29 to be 30") under CPU load. With the admission stubbed it never reads or writes a bucket, so
  // no rollover can reach the count. The bucket table staying empty is what proves the stub took hold (a stub that stopped matching the
  // admission would leave buckets here and fail this loudly, instead of the flake coming back unseen).
  it('a measured listing never touches the admission\'s rate buckets, so a window rollover cannot change its rows (#9782)', async () => {
    const { user, org, srv } = await reader('roll9782.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
    const own = await db.memory.create({ data: { urn: 'roll9782.example:kb', name: 'kb', class: 'knowledge', organizationId: org.id } });
    await seed(own.id, ['top', 'top:a', 'top:a:b']);
    const args = { memoryUrn: `ama:mem:${own.urn}`, parentRel: 'top', depth: 1 };
    await measured(srv, args);
    const before = await measured(srv, args);
    const after = await measured(srv, args);
    expect(await db.rateLimitBucket.count()).toBe(0);
    expect(after.text).toBe(before.text);
    expect(after.rows).toBe(before.rows);
  });

  async function plain() {
    const { user, org, srv } = await reader('same8635.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
    const memory = await db.memory.create({ data: { urn: 'same8635.example:kb', name: 'kb', class: 'knowledge', organizationId: org.id } });
    await seed(memory.id, [
      'a', 'a:b', 'a:b:c', 'a:b:c:d', 'a:b:c:d:e',
      'a:x:y', 'a:x:y:z', // a:x is missing
      { loc: 'a:r', isRunnable: true }, { loc: 'a:r:s', isRunnable: true }, { loc: 'a:n:t', isRunnable: true }, // a:n is missing
      { loc: 'a:q', isRunnable: false }, { loc: 'a:q:deep:task', isRunnable: true },
      { loc: 'a:del:x', deleted: true }, // a:del exists nowhere live
      { loc: 'a:gone', deleted: true }, 'a:gone:kept',
      'm', 'm:1', 'm:2', 'm:3', 'm:2:i', 'm:2:i:ii', 'm-x', 'm-x:1',
      'g:h:i:j', 'g:h:i:j:k', // g and g:h are missing
    ]);
    // Comments are feedback beside the tree, never in it (cor:dmo:110:08): one in the window, one deep below it, and one
    // whose only descendants would otherwise surface a missing parent.
    for (const [loc, on] of [['a:note', 'a'], ['a:b:c:d:note', 'a:b:c:d'], ['a:cmt:only:here', 'a:b']]) {
      const target = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, loc: on } });
      await comment(memory.id, loc, target.id, user.id);
    }
    return { srv, memoryUrn: `ama:mem:${memory.urn}` };
  }

  const PLAIN: Array<[string, Record<string, unknown>]> = [
    ['whole memory, depth 1', { depth: 1 }],
    ['whole memory, depth 2', { depth: 2 }],
    ['whole memory, depth 3', { depth: 3 }],
    ['parent a, depth 1', { parentRel: 'a', depth: 1 }],
    ['parent a, depth 2', { parentRel: 'a', depth: 2 }],
    ['parent a, depth 3', { parentRel: 'a', depth: 3 }],
    ['parent a:x (missing), depth 1', { parentRel: 'a:x', depth: 1 }],
    ['parent g:h (missing), depth 2', { parentRel: 'g:h', depth: 2 }],
    ['runnable only, whole memory, depth 1', { isRunnable: true, depth: 1 }],
    ['runnable only, parent a, depth 2', { parentRel: 'a', isRunnable: true, depth: 2 }],
    ['non-runnable only, parent a, depth 1', { parentRel: 'a', isRunnable: false, depth: 1 }],
    ['parent a, depth 2, a page in the middle', { parentRel: 'a', depth: 2, limit: 3, offset: 2 }],
    ['parent a, depth 3, the last page', { parentRel: 'a', depth: 3, limit: 4, offset: 8 }],
    ['parent a:b:c:d:e (a leaf)', { parentRel: 'a:b:c:d:e' }],
    // Depths the schema admits outside 1..256: no window at 0 or below, and past 256 segments the full read stays.
    ['parent a, depth 0', { parentRel: 'a', depth: 0 }],
    ['parent a, depth -1', { parentRel: 'a', depth: -1 }],
    ['parent a, depth 300 (past the 256-segment window)', { parentRel: 'a', depth: 300 }],
  ];

  it.each(PLAIN)('%s', async (_label, args) => {
    const { srv, memoryUrn } = await plain();
    same(_label, await srv.callToolText('amalit_list_nodes', { memoryUrn, ...args }));
  });

  async function inherited() {
    const { user, org, srv } = await reader('inh8635.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'READER' } });
    const agent = async (slug: string, baseId?: string) => {
      const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: `${org.urn}:${slug}-system` } });
      const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
      return { id: a.id, mem: mem.id, memUrn: mem.urn };
    };
    const base = await agent('base');
    const derived = await agent('derived', base.id);
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: derived.id } });
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    await seed(base.mem, [
      'tasks', 'tasks:keep', 'tasks:keep:deep', 'tasks:keep:deep:x', 'tasks:keep:deep:x:y',
      { loc: 'tasks:boot', role: 'boot-prompt' }, 'tasks:boot:child', 'tasks:boot:child:leaf',
      'tasks:over', 'tasks:over:base-only', 'tasks:over:base-only:leaf',
      'tasks:gap:a:b', // tasks:gap is missing in both
      { loc: 'tasks:run', isRunnable: true }, { loc: 'tasks:run:deep:job', isRunnable: true },
    ]);
    await seed(derived.mem, [
      'tasks:own', 'tasks:own:sub', 'tasks:own:sub:leaf',
      { loc: 'tasks:over', name: 'Overridden' }, 'tasks:over:own-child',
    ]);
    return { srv, memoryUrn: `ama:mem:${derived.memUrn}` };
  }

  const INHERITED: Array<[string, Record<string, unknown>]> = [
    ['inherited, parent tasks, depth 1', { parentRel: 'tasks', depth: 1 }],
    ['inherited, parent tasks, depth 2', { parentRel: 'tasks', depth: 2 }],
    ['inherited, parent tasks, depth 3', { parentRel: 'tasks', depth: 3 }],
    ['inherited, whole memory, depth 1', { depth: 1 }],
    ['inherited, runnable only, parent tasks, depth 1', { parentRel: 'tasks', isRunnable: true, depth: 1 }],
    ['inherited, parent tasks, depth 2, a page', { parentRel: 'tasks', depth: 2, limit: 4, offset: 4 }],
  ];

  it.each(INHERITED)('%s', async (_label, args) => {
    const { srv, memoryUrn } = await inherited();
    same(_label, await srv.callToolText('amalit_list_nodes', { memoryUrn, ...args }));
  });

  it.each([
    ['branch, whole memory, depth 1', { depth: 1 }],
    ['branch, whole memory, depth 2', { depth: 2 }],
    ['branch, whole memory, depth 4', { depth: 4 }],
    ['branch, parent docs:api, depth 1', { parentRel: 'docs:api', depth: 1 }],
  ] as Array<[string, Record<string, unknown>]>)('%s', async (_label, args) => {
    await seedBranchRig('br8635');
    const m = await alicesMemory();
    await seed(m.id, [
      'docs', 'docs:api', 'docs:api:v1', 'docs:api:v1:deep:x', 'docs:guide:intro', 'docs:guide:intro:more', // docs:guide is missing
      'docsx', 'docsx:1', 'other', 'other:secret', 'other:secret:deeper',
      'team', 'team:notes', 'team:notes:a:b', // team:notes is a second, nested-deeper branch root
    ]);
    await activeGrant({ memory: m.id, branch: 'docs' });
    await activeGrant({ memory: m.id, branch: 'team:notes' });
    const text = await createTestableMcpServer(keyAuth()).callToolText('amalit_list_nodes', { memoryUrn: `ama:mem:${m.urn}`, ...args });
    same(_label, text.replaceAll(m.urn, 'MEM'));
  });

  it('branch: a listing never shows or counts anything outside the branch, at any depth', async () => {
    await seedBranchRig('br8635b');
    const m = await alicesMemory();
    await seed(m.id, ['team', 'team:notes', 'team:notes:a', 'team:hidden', 'team:hidden:deep:x', 'team:notesx:deep:y', 'teamx:deep:z']);
    await activeGrant({ memory: m.id, branch: 'team:notes' });
    const srv = createTestableMcpServer(keyAuth());
    for (const args of [{ depth: 1 }, { depth: 2 }, { depth: 3 }, { parentRel: 'team', depth: 1 }, { parentRel: 'team', depth: 3 }]) {
      const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `ama:mem:${m.urn}`, ...args });
      for (const outside of ['hidden', 'notesx', 'teamx']) expect(text).not.toContain(outside);
      expect(text).not.toMatch(/team — |team \[/); // the branch root's parent is never a row
    }
    // Under a parent above the branch root, rows outside the branch are not read either, not even into the aggregate.
    const before = await measured(srv, { memoryUrn: `ama:mem:${m.urn}`, parentRel: 'team', depth: 1 });
    await seed(m.id, Array.from({ length: 12 }, (_, i) => `team:hidden${i}:deep:x`));
    const after = await measured(srv, { memoryUrn: `ama:mem:${m.urn}`, parentRel: 'team', depth: 1 });
    expect(after.text).toBe(before.text);
    expect(after.rows).toBe(before.rows);
  });

  it('an unpinned parent: what lies below the window in a memory the caller cannot read never surfaces (#676)', async () => {
    const admin = await db.user.create({ data: { name: 'admin', roles: ['ADMIN'] } });
    const owner = await db.user.create({ data: { name: 'owner' } });
    const org = await db.organization.create({ data: { name: 'xapp', urn: 'xapp8635.example' } });
    const appA = await db.app.create({ data: { organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
    const appB = await db.app.create({ data: { organizationId: org.id, name: 'App B', urn: `${org.urn}:app-b` } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Agent', urn: `${org.urn}:agent` } });
    const other = await db.memory.create({ data: {
      class: 'personal', name: 'App B personal', urn: `${org.urn}:app-b-personal`, ownerUserId: owner.id, userId: admin.id,
      appId: appB.id, userMemoryOfAgentId: agent.id,
    } });
    await seed(other.id, ['crossapp', 'crossapp:hiddenseg:deep:x', 'crossapp:shown:hiddenkid:deep']);
    const own = await db.memory.create({ data: { class: 'knowledge', name: 'own', urn: `${org.urn}:own`, organizationId: org.id } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    await seed(own.id, ['crossapp', 'crossapp:shown', 'crossapp:shown:deep:y']);
    const srv = createTestableMcpServer({ workerCredential: null, userId: admin.id, roles: ['ADMIN'], appId: appA.id });
    for (const depth of [1, 2]) {
      const text = await srv.callToolText('amalit_list_nodes', { parentRel: 'crossapp', depth });
      expect(text).toContain('crossapp:shown');
      expect(text).not.toContain('hidden');
      expect(text).not.toContain('(2 children)'); // own crossapp:shown has one child; the other memory's is not counted
    }
  });

  it('another tenant: nodes under the same locs in a second org\'s memory are never read into the listing (SECURITY P2-1)', async () => {
    const { user, org, srv } = await reader('ten8635.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
    const own = await db.memory.create({ data: { urn: 'ten8635.example:kb', name: 'kb', class: 'knowledge', organizationId: org.id } });
    await seed(own.id, ['top', 'top:a', 'top:a:b', 't_p', 't_p:k']);
    // Bob, in another org, holds a private memory with nodes under the same locs, below every window asked here.
    const bob = await db.user.create({ data: { handle: 'bob-ten8635', roles: ['READER'] } });
    const bobOrg = await db.organization.create({ data: { urn: 'bob8635.example', name: 'Bob 8635' } });
    const bobs = await db.memory.create({ data: {
      urn: 'bob8635.example:secret', name: 'secret', class: 'private', organizationId: bobOrg.id, userId: bob.id,
    } });
    await seed(bobs.id, ['top:SECRETX:deep1', 'top:a:SECRETY:deep2:x', 'top:a:b:SECRETZ:deep3', 'SECRETW:one:two']);
    // N1: '_' in a listed prefix is a literal; 'tXp' would match an unescaped 't_p:%'.
    await seed(own.id, ['tXp:k:deep:x', 'tXp:other:deep:y']);
    const memoryUrn = `ama:mem:${own.urn}`;
    const calls: Array<Record<string, unknown>> = [
      { memoryUrn, depth: 1 }, { memoryUrn, depth: 2 },
      { memoryUrn, parentRel: 'top', depth: 1 }, { memoryUrn, parentRel: 'top', depth: 2 },
      { parentRel: `ama:node:${own.urn}:top`, depth: 1 }, { parentRel: `ama:node:${own.urn}:top:a`, depth: 1 },
    ];
    for (const args of calls) {
      const text = await srv.callToolText('amalit_list_nodes', args);
      expect(text, JSON.stringify(args)).not.toContain('SECRET');
      expect(text, JSON.stringify(args)).not.toContain('bob8635');
    }
    // The counts are the caller's own: top has one child (top:a), top:a has one (top:a:b), top:a:b none.
    expect(await srv.callToolText('amalit_list_nodes', { memoryUrn, depth: 1 })).toContain(':top — top [info] (1 children)');
    expect(await srv.callToolText('amalit_list_nodes', { memoryUrn, parentRel: 'top', depth: 1 })).toContain(':top:a — top:a [info] (1 children)');
    const deep = await srv.callToolText('amalit_list_nodes', { memoryUrn, parentRel: 'top', depth: 2 });
    expect(deep).toMatch(/:top:a:b — top:a:b \[info\]$/m);
    expect(deep).not.toMatch(/top:a:b \[info\] \(/);
    // N1: under t_p, only t_p's own child, with no count from tXp's deep rows.
    const under = await srv.callToolText('amalit_list_nodes', { memoryUrn, parentRel: 't_p', depth: 1 });
    expect(under).toBe(`Tree: t_p\n├── ama:node:${own.urn}:t_p:k — t_p:k [info]`);
    // The '_' is matched literally in the aggregate too: rows under tXp are not read, so adding them changes nothing read.
    const before = await measured(srv, { memoryUrn, parentRel: 't_p', depth: 1 });
    await seed(own.id, Array.from({ length: 12 }, (_, i) => `tXp:n${i}:deep:x`));
    const after = await measured(srv, { memoryUrn, parentRel: 't_p', depth: 1 });
    expect(after.text).toBe(before.text);
    expect(after.rows).toBe(before.rows);
  });

  it.each([
    ['two memories, parent shared, depth 2', { parentRel: 'shared', depth: 2 }],
    ['two memories, parent shared, depth 1, runnable', { parentRel: 'shared', depth: 1, isRunnable: true }],
  ] as Array<[string, Record<string, unknown>]>)('%s', async (_label, args) => {
    const { user, org, srv } = await reader('two8635.example');
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
    for (const [id, slug] of [['zz8635memaaaaaaaaaaaaaaaaaaaaaa', 'one'], ['zz8635membbbbbbbbbbbbbbbbbbbbbb', 'two']]) {
      await db.memory.create({ data: { id, urn: `two8635.example:${slug}`, name: slug, class: 'knowledge', organizationId: org.id } });
      await seed(id, [
        'shared', `shared:${slug}`, `shared:${slug}:deep:x`, 'shared:both', 'shared:both:gap:y',
        { loc: `shared:${slug}-run`, isRunnable: true }, { loc: 'shared:job:deep', isRunnable: true },
      ]);
    }
    same(_label, await srv.callToolText('amalit_list_nodes', args));
  });
});

/** The listings main gave at f8e408ed68, before slice B, for the fixtures above. */
const EXPECTED: Record<string, string> = {
  "parent a, depth 0":
    "No child nodes found under \"a\".",
  "parent a, depth -1":
    "No child nodes found under \"a\".",
  "parent a, depth 300 (past the 256-segment window)":
    "Tree: a\n├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:b:c — a:b:c [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:b:c:d — a:b:c:d [info] (1 children)\n      ├── ama:node:same8635.example:kb:a:b:c:d:e — a:b:c:d:e [info]\n├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:gone:kept — a:gone:kept [info]\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:n:t — a:n:t [info]\n├── ama:node:same8635.example:kb:a:q — a:q [info]\n  ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:q:deep:task — a:q:deep:task [info]\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]\n├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:x:y — a:x:y [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:x:y:z — a:x:y:z [info]",
  "whole memory, depth 1":
    "Tree: ama:mem:same8635.example:kb\n├── ama:node:same8635.example:kb:a — a [info] (3 children)\n├── ama:node:same8635.example:kb:g — (missing — use amalit_create_parent_node to materialize)\n├── ama:node:same8635.example:kb:m — m [info] (3 children)\n├── ama:node:same8635.example:kb:m-x — m-x [info] (1 children)",
  "whole memory, depth 2":
    "Tree: ama:mem:same8635.example:kb\n├── ama:node:same8635.example:kb:a — a [info] (3 children)\n  ├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:q — a:q [info]\n  ├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:g — (missing — use amalit_create_parent_node to materialize)\n  ├── ama:node:same8635.example:kb:g:h — (missing — use amalit_create_parent_node to materialize)\n├── ama:node:same8635.example:kb:m — m [info] (3 children)\n  ├── ama:node:same8635.example:kb:m:1 — m:1 [info]\n  ├── ama:node:same8635.example:kb:m:2 — m:2 [info] (1 children)\n  ├── ama:node:same8635.example:kb:m:3 — m:3 [info]\n├── ama:node:same8635.example:kb:m-x — m-x [info] (1 children)\n  ├── ama:node:same8635.example:kb:m-x:1 — m-x:1 [info]",
  "whole memory, depth 3":
    "Tree: ama:mem:same8635.example:kb\n├── ama:node:same8635.example:kb:a — a [info] (3 children)\n  ├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:b:c — a:b:c [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:gone:kept — a:gone:kept [info]\n  ├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:n:t — a:n:t [info]\n  ├── ama:node:same8635.example:kb:a:q — a:q [info]\n    ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]\n  ├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:x:y — a:x:y [info] (1 children)\n├── ama:node:same8635.example:kb:g — (missing — use amalit_create_parent_node to materialize)\n  ├── ama:node:same8635.example:kb:g:h — (missing — use amalit_create_parent_node to materialize)\n    ├── ama:node:same8635.example:kb:g:h:i — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:m — m [info] (3 children)\n  ├── ama:node:same8635.example:kb:m:1 — m:1 [info]\n  ├── ama:node:same8635.example:kb:m:2 — m:2 [info] (1 children)\n    ├── ama:node:same8635.example:kb:m:2:i — m:2:i [info] (1 children)\n[cut] Showing entries 1-20 of 23 (limit 20); send offset: 20 for the next page.",
  "parent a, depth 1":
    "Tree: a\n├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:a:q — a:q [info]\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)",
  "parent a, depth 2":
    "Tree: a\n├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:b:c — a:b:c [info] (1 children)\n├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:gone:kept — a:gone:kept [info]\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:n:t — a:n:t [info]\n├── ama:node:same8635.example:kb:a:q — a:q [info]\n  ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]\n├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:x:y — a:x:y [info] (1 children)",
  "parent a, depth 3":
    "Tree: a\n├── ama:node:same8635.example:kb:a:b — a:b [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:b:c — a:b:c [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:b:c:d — a:b:c:d [info] (1 children)\n├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:gone:kept — a:gone:kept [info]\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:n:t — a:n:t [info]\n├── ama:node:same8635.example:kb:a:q — a:q [info]\n  ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:q:deep:task — a:q:deep:task [info]\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]\n├── ama:node:same8635.example:kb:a:x — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:x:y — a:x:y [info] (1 children)\n    ├── ama:node:same8635.example:kb:a:x:y:z — a:x:y:z [info]",
  "parent a:x (missing), depth 1":
    "Tree: a:x\n├── ama:node:same8635.example:kb:a:x:y — a:x:y [info] (1 children)",
  "parent g:h (missing), depth 2":
    "Tree: g:h\n├── ama:node:same8635.example:kb:g:h:i — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:g:h:i:j — g:h:i:j [info] (1 children)",
  "runnable only, whole memory, depth 1":
    "Tree: ama:mem:same8635.example:kb\n├── ama:node:same8635.example:kb:a — a [info] (1 children)",
  "runnable only, parent a, depth 2":
    "Tree: a\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:n:t — a:n:t [info]\n├── ama:node:same8635.example:kb:a:q — a:q [info]\n  ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]",
  "non-runnable only, parent a, depth 1":
    "Tree: a\n├── ama:node:same8635.example:kb:a:q — a:q [info]",
  "parent a, depth 2, a page in the middle":
    "Tree: a\n├── ama:node:same8635.example:kb:a:gone — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:same8635.example:kb:a:gone:kept — a:gone:kept [info]\n├── ama:node:same8635.example:kb:a:n — (missing — use amalit_create_parent_node to materialize) (1 children)\n[cut] Showing entries 3-5 of 12 (limit 3); send offset: 5 for the next page.",
  "parent a, depth 3, the last page":
    "Tree: a\n  ├── ama:node:same8635.example:kb:a:q:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:same8635.example:kb:a:q:deep:task — a:q:deep:task [info]\n├── ama:node:same8635.example:kb:a:r — a:r [info] (1 children)\n  ├── ama:node:same8635.example:kb:a:r:s — a:r:s [info]\n[cut] Showing entries 9-12 of 15 (limit 4); send offset: 12 for the next page.",
  "parent a:b:c:d:e (a leaf)":
    "No child nodes found under \"a:b:c:d:e\".",
  "inherited, parent tasks, depth 1":
    "Tree: tasks\n├── ama:node:inh8635.example:derived-system:tasks:boot — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:gap — (missing — use amalit_create_parent_node to materialize)\n├── ama:node:inh8635.example:base-system:tasks:keep — tasks:keep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:over — Overridden [info] (2 children)\n├── ama:node:inh8635.example:derived-system:tasks:own — tasks:own [info] (1 children)\n├── ama:node:inh8635.example:base-system:tasks:run — tasks:run [info] (inherited from ama:agent:inh8635.example:base)",
  "inherited, parent tasks, depth 2":
    "Tree: tasks\n├── ama:node:inh8635.example:derived-system:tasks:boot — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:inh8635.example:base-system:tasks:boot:child — tasks:boot:child [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:gap — (missing — use amalit_create_parent_node to materialize)\n  ├── ama:node:inh8635.example:derived-system:tasks:gap:a — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:inh8635.example:base-system:tasks:keep — tasks:keep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n  ├── ama:node:inh8635.example:base-system:tasks:keep:deep — tasks:keep:deep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:over — Overridden [info] (2 children)\n  ├── ama:node:inh8635.example:base-system:tasks:over:base-only — tasks:over:base-only [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n  ├── ama:node:inh8635.example:derived-system:tasks:over:own-child — tasks:over:own-child [info]\n├── ama:node:inh8635.example:derived-system:tasks:own — tasks:own [info] (1 children)\n  ├── ama:node:inh8635.example:derived-system:tasks:own:sub — tasks:own:sub [info] (1 children)\n├── ama:node:inh8635.example:base-system:tasks:run — tasks:run [info] (inherited from ama:agent:inh8635.example:base)\n  ├── ama:node:inh8635.example:derived-system:tasks:run:deep — (missing — use amalit_create_parent_node to materialize) (1 children)",
  "inherited, parent tasks, depth 3":
    "Tree: tasks\n├── ama:node:inh8635.example:derived-system:tasks:boot — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:inh8635.example:base-system:tasks:boot:child — tasks:boot:child [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n    ├── ama:node:inh8635.example:base-system:tasks:boot:child:leaf — tasks:boot:child:leaf [info] (inherited from ama:agent:inh8635.example:base)\n├── ama:node:inh8635.example:derived-system:tasks:gap — (missing — use amalit_create_parent_node to materialize)\n  ├── ama:node:inh8635.example:derived-system:tasks:gap:a — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:inh8635.example:base-system:tasks:gap:a:b — tasks:gap:a:b [info] (inherited from ama:agent:inh8635.example:base)\n├── ama:node:inh8635.example:base-system:tasks:keep — tasks:keep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n  ├── ama:node:inh8635.example:base-system:tasks:keep:deep — tasks:keep:deep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n    ├── ama:node:inh8635.example:base-system:tasks:keep:deep:x — tasks:keep:deep:x [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:over — Overridden [info] (2 children)\n  ├── ama:node:inh8635.example:base-system:tasks:over:base-only — tasks:over:base-only [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n    ├── ama:node:inh8635.example:base-system:tasks:over:base-only:leaf — tasks:over:base-only:leaf [info] (inherited from ama:agent:inh8635.example:base)\n  ├── ama:node:inh8635.example:derived-system:tasks:over:own-child — tasks:over:own-child [info]\n├── ama:node:inh8635.example:derived-system:tasks:own — tasks:own [info] (1 children)\n  ├── ama:node:inh8635.example:derived-system:tasks:own:sub — tasks:own:sub [info] (1 children)\n    ├── ama:node:inh8635.example:derived-system:tasks:own:sub:leaf — tasks:own:sub:leaf [info]\n├── ama:node:inh8635.example:base-system:tasks:run — tasks:run [info] (inherited from ama:agent:inh8635.example:base)\n  ├── ama:node:inh8635.example:derived-system:tasks:run:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:inh8635.example:base-system:tasks:run:deep:job — tasks:run:deep:job [info] (inherited from ama:agent:inh8635.example:base)",
  "inherited, whole memory, depth 1":
    "Tree: ama:mem:inh8635.example:derived-system\n├── ama:node:inh8635.example:base-system:tasks — tasks [info] (inherited from ama:agent:inh8635.example:base) (4 children)",
  "inherited, runnable only, parent tasks, depth 1":
    "Tree: tasks\n├── ama:node:inh8635.example:base-system:tasks:run — tasks:run [info] (inherited from ama:agent:inh8635.example:base)",
  "inherited, parent tasks, depth 2, a page":
    "Tree: tasks\n├── ama:node:inh8635.example:base-system:tasks:keep — tasks:keep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n  ├── ama:node:inh8635.example:base-system:tasks:keep:deep — tasks:keep:deep [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n├── ama:node:inh8635.example:derived-system:tasks:over — Overridden [info] (2 children)\n  ├── ama:node:inh8635.example:base-system:tasks:over:base-only — tasks:over:base-only [info] (inherited from ama:agent:inh8635.example:base) (1 children)\n[cut] Showing entries 5-8 of 13 (limit 4); send offset: 8 for the next page.",
  "branch, whole memory, depth 1":
    "Tree: ama:mem:MEM\n├── ama:node:MEM:docs — docs [info] (1 children)\n├── ama:node:MEM:team:notes — team:notes [info]",
  "branch, whole memory, depth 2":
    "Tree: ama:mem:MEM\n├── ama:node:MEM:docs — docs [info] (1 children)\n  ├── ama:node:MEM:docs:api — docs:api [info] (1 children)\n  ├── ama:node:MEM:docs:guide — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:MEM:team:notes — team:notes [info]\n  ├── ama:node:MEM:team:notes:a — (missing — use amalit_create_parent_node to materialize) (1 children)",
  "branch, whole memory, depth 4":
    "Tree: ama:mem:MEM\n├── ama:node:MEM:docs — docs [info] (1 children)\n  ├── ama:node:MEM:docs:api — docs:api [info] (1 children)\n    ├── ama:node:MEM:docs:api:v1 — docs:api:v1 [info]\n      ├── ama:node:MEM:docs:api:v1:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:MEM:docs:guide — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:MEM:docs:guide:intro — docs:guide:intro [info] (1 children)\n      ├── ama:node:MEM:docs:guide:intro:more — docs:guide:intro:more [info]\n├── ama:node:MEM:team:notes — team:notes [info]\n  ├── ama:node:MEM:team:notes:a — (missing — use amalit_create_parent_node to materialize) (1 children)\n    ├── ama:node:MEM:team:notes:a:b — team:notes:a:b [info]",
  "branch, parent docs:api, depth 1":
    "Tree: docs:api\n├── ama:node:MEM:docs:api:v1 — docs:api:v1 [info]",
  "two memories, parent shared, depth 2":
    "Tree: shared\n├── ama:node:two8635.example:one:shared:both — shared:both [info]\n  ├── ama:node:two8635.example:one:shared:both:gap — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:one:shared:job — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:two8635.example:one:shared:job:deep — shared:job:deep [info]\n├── ama:node:two8635.example:one:shared:one — shared:one [info]\n  ├── ama:node:two8635.example:one:shared:one:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:one:shared:one-run — shared:one-run [info]\n├── ama:node:two8635.example:two:shared:both — shared:both [info]\n  ├── ama:node:two8635.example:two:shared:both:gap — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:two:shared:job — (missing — use amalit_create_parent_node to materialize) (1 children)\n  ├── ama:node:two8635.example:two:shared:job:deep — shared:job:deep [info]\n├── ama:node:two8635.example:two:shared:two — shared:two [info]\n  ├── ama:node:two8635.example:two:shared:two:deep — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:two:shared:two-run — shared:two-run [info]",
  "two memories, parent shared, depth 1, runnable":
    "Tree: shared\n├── ama:node:two8635.example:one:shared:job — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:one:shared:one-run — shared:one-run [info]\n├── ama:node:two8635.example:two:shared:job — (missing — use amalit_create_parent_node to materialize) (1 children)\n├── ama:node:two8635.example:two:shared:two-run — shared:two-run [info]",
};

function same(label: string, text: string) {
  expect(EXPECTED[label]).toBeDefined();
  expect(text).toBe(EXPECTED[label]);
}
