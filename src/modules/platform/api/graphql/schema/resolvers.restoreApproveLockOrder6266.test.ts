/**
 * #6266: `restoreRevision` and `approveMemoryNodes` take the node rows they share in one order (by id), so a restore
 * running against a bulk approval in the same memory waits instead of deadlocking.
 *
 * The deadlock (lock trace on the issue): bulk approval locks every live node `ORDER BY id FOR UPDATE`, compiled boot
 * prompts included. Restore locked only the rows it tombstones (#6263), then its snapshot edge upsert took the
 * foreign-key share lock on a compiled target it had not locked. With the compiled prompt sorting below an ordinary
 * node, approval held the prompt and waited on the node; restore held the node and waited on the prompt.
 *
 * The pins drive both mutations through the GraphQL executor with the production error formatter, so what a caller
 * sees is asserted at the boundary (cor:api:260:01), not the resolver's error inside the test.
 * Each ordering pin also asserts the approval outcome cor:dmo:120:03/:04 give it: which nodes bulk approval stamped, at
 * which revision, and the note's state after both commit.
 *
 * Synchronization follows the blocker chain (`pg_blocking_pids`) from the pause transaction's backend, so a waiter
 * elsewhere in the database can neither satisfy a wait nor time one out.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../../../shared/test/lockWait.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { BOOT_PROMPT_COMPILED_ROLE } from '../../../lib/bootPrompt.js';
import { lockNodeRowsInIdOrder } from './resolvers.mutation.session.js';

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

type Answer = { data: any; error: { message: string; extensions: Record<string, unknown> } | null };

async function ask(query: string, variables: Record<string, unknown>): Promise<Answer> {
  const res = await graphql.executeOperation({ query, variables }, { contextValue: { db, userId, roles: ['ADMIN'] } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const { data, errors } = res.body.singleResult;
  const e = errors?.[0];
  const { stacktrace: _drop, ...extensions } = (e?.extensions ?? {}) as Record<string, unknown>;
  return { data: data ? Object.values(data)[0] ?? null : null, error: e ? { message: e.message, extensions } : null };
}

const RESTORE = `mutation($a: ID!, $r: String!) { restoreRevision(agentRef: $a, revisionLoc: $r) { revisionLoc } }`;
const APPROVE_ALL = `mutation($m: String!) { approveMemoryNodes(memoryRef: $m) {
  approvedCount alreadyApprovedCount skippedBootPromptCount approved { nodeId loc approval { revision } } } }`;
const APPROVE_ONE = `mutation($n: ID!) { approveNode(nodeRef: $n) { __typename } }`;
const CREATE_REVISION = `mutation($a: ID!) { createRevision(agentRef: $a) { revisionLoc } }`;
const UPDATE = `mutation($m: String!, $l: String!, $c: String!) { updateNode(input: { memoryRef: $m, loc: $l, content: $c }) { id } }`;
const STATUS = `query($r: ID!, $m: ID!) { node(ref: $r, memoryRef: $m) { urn content revision approvalStatus { state approval { revision } } } }`;

// The compiled prompt (or, in the control, an ordinary target) sorts below the ordinary node, so bulk approval
// locks it first.
const LOW = '00000000-0000-7000-8000-000000000001';
const NOTE = 'ffffffff-ffff-7000-8000-000000000002';
// Approve-first only: the highest id, held by the pause transaction so approval stops after locking LOW and NOTE.
const LAST = 'ffffffff-ffff-7000-8000-00000000000f';

let userId: string;
let agentId: string;
let memoryId: string;

/** A caller answer at the boundary: success, or the generic code with a request id and no database text. */
function expectBoundaryShape(a: Answer) {
  const text = JSON.stringify(a);
  expect(text).not.toMatch(/deadlock|40P01|ShareLock|prisma|Raw query/i);
  if (a.error) expect(a.error.extensions).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', requestId: expect.any(String) });
}

async function waitFor(pred: () => Promise<boolean>, what: string) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * The backends waiting on `blocker` itself: the members of its waits-for closure (#8117) that name `blocker` among their
 * blockers. A backend queued behind one of them is in the closure but is not a waiter on `blocker` (#8213 BLIND P2-2).
 */
async function waitersOn(blocker: number): Promise<number[]> {
  return [...(await lockWaitersBehind(db, blocker)).values()].filter((w) => w.blockers.includes(blocker)).map((w) => w.pid);
}

/** Wait until exactly one backend waits on `blocker` itself, and return it; waiters queued behind that one do not count. */
async function waiterOn(blocker: number, what: string): Promise<number> {
  let found: number[] = [];
  await waitFor(async () => (found = await waitersOn(blocker)).length === 1, what);
  return found[0];
}

/**
 * A transaction that takes `lock` and holds it until `release()`: a pause button only, so one mutation stops at a
 * known point while the other starts.
 */
function pause(lock: (tx: any) => Promise<unknown>) {
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  let pid: number | null = null;
  const done = db.$transaction(async (tx) => {
    const [{ p }] = await tx.$queryRaw<Array<{ p: number }>>`SELECT pg_backend_pid() AS p`;
    await lock(tx);
    pid = p;
    await hold;
  }, { timeout: 30_000 });
  return { release, done, pid: () => pid };
}

/** Wait for the pause to hold its lock; its backend pid. */
async function held(d: ReturnType<typeof pause>): Promise<number> {
  await waitFor(async () => d.pid() !== null, 'the pause');
  return d.pid()!;
}

/** Release the pause and let every started mutation finish before the next test cleans the database. */
async function drain(d: ReturnType<typeof pause>, started: Array<Promise<unknown> | undefined>) {
  d.release();
  await Promise.allSettled([d.done, ...started.filter(Boolean)]);
}

type Approved = { nodeId: string; loc: string; approval: { revision: number } };

/** Bulk approval's answer: the counts, and each stamped node as `loc@revision`, in loc order. */
function approvalOutcome(a: Answer) {
  const d = a.data as { approvedCount: number; alreadyApprovedCount: number; skippedBootPromptCount: number; approved: Approved[] };
  return {
    approvedCount: d.approvedCount,
    alreadyApprovedCount: d.alreadyApprovedCount,
    skippedBootPromptCount: d.skippedBootPromptCount,
    approved: d.approved.map((n) => `${n.loc}@${n.approval.revision}`),
  };
}

/** The note's state, read by its loc in the system memory. */
async function status(loc = 'notes:a') {
  const a = await ask(STATUS, { r: loc, m: memoryId });
  expect(a.error).toBeNull();
  return a.data as { urn: string; content: string; revision: number; approvalStatus: { state: string; approval: { revision: number } | null } };
}

/** The memory: LOW (compiled, or ordinary for the control), NOTE (ordinary) with an edge NOTE -> LOW, snapshotted. */
async function seed(opts: { compiledTarget: boolean; withLast?: boolean }) {
  await db.node.deleteMany({ where: { memoryId } });
  await db.node.create({
    data: {
      id: LOW, memoryId, loc: opts.compiledTarget ? 'compiled' : 'notes:low', name: 'low', nodeType: 'system',
      role: opts.compiledTarget ? BOOT_PROMPT_COMPILED_ROLE : null, content: 'low', tags: [],
    },
  });
  await db.node.create({ data: { id: NOTE, memoryId, loc: 'notes:a', name: 'a', nodeType: 'system', content: 'a', tags: [] } });
  if (opts.withLast) {
    await db.node.create({ data: { id: LAST, memoryId, loc: 'notes:z', name: 'z', nodeType: 'system', content: 'z', tags: [] } });
  }
  const edge = await db.edge.create({ data: { id: generateId(), memoryId, loc: 'a-to-low', sourceId: NOTE, targetId: LOW, name: 'uses' } });
  return { edgeId: edge.id };
}

async function snapshot(): Promise<string> {
  const a = await ask(CREATE_REVISION, { a: agentId });
  expect(a.error).toBeNull();
  return a.data.revisionLoc as string;
}

async function edit(content: string) {
  const a = await ask(UPDATE, { m: memoryId, l: 'notes:a', c: content });
  expect(a.error).toBeNull();
}

/**
 * Restore first: restore takes its row locks, then stops on the paused edge row; approval starts and waits on
 * restore; the pause is released and both finish.
 */
async function restoreThenApprove(rev: string, edgeId: string) {
  const d = pause((tx) => tx.$queryRaw`SELECT id FROM edges WHERE id = ${edgeId} FOR UPDATE`);
  let restore: Promise<Answer> | undefined;
  let approve: Promise<Answer> | undefined;
  try {
    const pausePid = await held(d);
    restore = ask(RESTORE, { a: agentId, r: rev });
    const restorePid = await waiterOn(pausePid, 'restore to wait on the pause');
    approve = ask(APPROVE_ALL, { m: memoryId });
    await waiterOn(restorePid, 'approval to wait on restore');
    d.release();
    await d.done;
    return { restore: await restore, approve: await approve };
  } finally {
    await drain(d, [restore, approve]);
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'lock-order', urn: 'lock-order-6266.example' } });
  const user = await db.user.create({ data: { githubId: 6266001, githubUsername: 'lock-order-6266', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  userId = user.id;
  const created = await ask(`mutation($o: ID!) { createAgent(orgRef: $o, name: "lock-order", visibility: ORGANIZATION) { id systemMemoryId } }`, { o: org.id });
  expect(created.error).toBeNull();
  agentId = created.data.id;
  memoryId = created.data.systemMemoryId;
});

describe('#6266 restore against bulk approval, a snapshot edge into a compiled boot prompt', () => {
  it('restore first: approval waits, both succeed, and approval stamps the restored content (cor:dmo:120:03)', async () => {
    const { edgeId } = await seed({ compiledTarget: true });
    const rev = await snapshot();
    await edit('b');

    const { restore, approve } = await restoreThenApprove(rev, edgeId);

    expectBoundaryShape(restore);
    expectBoundaryShape(approve);
    expect(restore.error).toBeNull();
    expect(approve.error).toBeNull();
    // Approval waited for the restore, so it stamped what the restore wrote: the note at its restored revision (3:
    // seeded, edited, restored), the compiled prompt (an ADMIN caller may approve it: not skipped), and the
    // revision nodes committed before its scan. The restore's own auto-save row is newer than approval's scan and is
    // not in it.
    const note = await status();
    expect(note.content).toBe('a');
    expect(note.revision).toBe(3);
    expect(approvalOutcome(approve)).toEqual({
      approvedCount: 4, alreadyApprovedCount: 0, skippedBootPromptCount: 0,
      approved: ['compiled@1', 'notes:a@3', 'revisions@1', `${rev}@1`],
    });
    expect(note.approvalStatus).toEqual({ state: 'APPROVED', approval: { revision: 3 } });
  }, 40_000);

  it('approve first: restore waits, both succeed, and restore ends the approval even where the text matches an earlier one (cor:dmo:120:04)', async () => {
    const { edgeId: _edge } = await seed({ compiledTarget: true, withLast: true });
    // 'a' is approved, snapshotted, then edited to 'b'.
    expect((await ask(APPROVE_ONE, { n: (await status()).urn })).error).toBeNull();
    const rev = await snapshot();
    await edit('b');

    // KEY SHARE on the highest row: approval's FOR UPDATE stops there, after locking LOW and NOTE.
    const d = pause((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${LAST} FOR KEY SHARE`);
    let approve: Promise<Answer> | undefined;
    let restore: Promise<Answer> | undefined;
    try {
      const pausePid = await held(d);
      approve = ask(APPROVE_ALL, { m: memoryId });
      const approvePid = await waiterOn(pausePid, 'approval to wait on the pause');
      restore = ask(RESTORE, { a: agentId, r: rev });
      await waiterOn(approvePid, 'restore to wait on approval');
      d.release();
      await d.done;
    } finally {
      await drain(d, [approve, restore]);
    }
    const [a, r] = await Promise.all([approve!, restore!]);

    expectBoundaryShape(a);
    expectBoundaryShape(r);
    expect(a.error).toBeNull();
    expect(r.error).toBeNull();
    // Approval stamped 'b'; restore then wrote 'a' back. 'a' was approved once, before the snapshot, and is not
    // approved again by the restore.
    // Approval ran first, so it stamped the edited 'b' at revision 2 (and LOW, LAST and the revision nodes); 'a' at
    // revision 1 was already approved but is not current, so nothing counts as already approved.
    expect(approvalOutcome(a)).toEqual({
      approvedCount: 5, alreadyApprovedCount: 0, skippedBootPromptCount: 0,
      approved: ['compiled@1', 'notes:a@2', 'notes:z@1', 'revisions@1', `${rev}@1`],
    });
    const note = await status();
    expect(note.content).toBe('a');
    expect(note.revision).toBe(3);
    expect(note.approvalStatus).toEqual({ state: 'SUPERSEDED', approval: { revision: 2 } });
  }, 40_000);

  it('control: an edge into an ordinary node never deadlocked, and still does not', async () => {
    const { edgeId } = await seed({ compiledTarget: false });
    const rev = await snapshot();
    await edit('b');

    const { restore, approve } = await restoreThenApprove(rev, edgeId);

    expectBoundaryShape(restore);
    expectBoundaryShape(approve);
    expect(restore.error).toBeNull();
    expect(approve.error).toBeNull();
    const note = await status();
    expect(note.content).toBe('a');
    expect(note.revision).toBe(3);
    expect(approvalOutcome(approve)).toEqual({
      approvedCount: 4, alreadyApprovedCount: 0, skippedBootPromptCount: 0,
      approved: ['notes:a@3', 'notes:low@1', 'revisions@1', `${rev}@1`],
    });
    expect(note.approvalStatus).toEqual({ state: 'APPROVED', approval: { revision: 3 } });
  }, 40_000);

  it('lock order: restore holds the compiled prompt before it waits on any ordinary row with a higher id', async () => {
    // Deterministic form of the race: an outside transaction holds NOTE, so restore's id-ordered pass stops at NOTE.
    // Everything below NOTE in that pass, the compiled LOW included, must already be held by then. Locking the
    // compiled rows after the ordinary ones (or in any order but ascending id) leaves LOW free here, which is the
    // window bulk approval took in the deadlock.
    await seed({ compiledTarget: true });
    const rev = await snapshot();
    const d = pause((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${NOTE} FOR UPDATE`);
    let restore: Promise<Answer> | undefined;
    try {
      const pausePid = await held(d);
      restore = ask(RESTORE, { a: agentId, r: rev });
      await waiterOn(pausePid, 'restore to wait on NOTE');
      // A FOR UPDATE NOWAIT on LOW fails exactly when someone holds a row lock on it; only restore can.
      const probe = await db.$transaction(async (tx) => {
        try {
          await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${LOW} FOR UPDATE NOWAIT`;
          return 'free';
        } catch (e) {
          if (String((e as Error).message).includes('55P03')) return 'held';
          throw e;
        }
      }).catch((e) => (String((e as Error).message).includes('55P03') ? 'held' : Promise.reject(e)));
      expect(probe).toBe('held');
    } finally {
      await drain(d, [restore]);
    }
    const r = await restore!;
    expect(r.error).toBeNull();
  }, 40_000);

  it('the restored edge into the compiled prompt is live after the race', async () => {
    const { edgeId } = await seed({ compiledTarget: true });
    const rev = await snapshot();
    await edit('b');
    // Retire the edge after the snapshot: only a restore that committed brings it back, so a rolled-back restore (or
    // one that skipped this edge) cannot leave the state asserted below.
    await db.edge.update({ where: { id: edgeId }, data: { deletedAt: new Date() } });
    expect(await db.edge.count({ where: { memoryId, deletedAt: null } })).toBe(0);

    const { restore, approve } = await restoreThenApprove(rev, edgeId);

    expect(restore.error).toBeNull();
    expect(approve.error).toBeNull();
    const live = await db.edge.findMany({ where: { memoryId, deletedAt: null }, select: { id: true, loc: true, sourceId: true, targetId: true } });
    expect(live).toEqual([{ id: edgeId, loc: 'a-to-low', sourceId: NOTE, targetId: LOW }]);
    // The compiled prompt itself is untouched by the restore (cor:agt:040:12).
    const compiled = await db.node.findUniqueOrThrow({ where: { id: LOW }, select: { content: true, deletedAt: true } });
    expect(compiled).toEqual({ content: 'low', deletedAt: null });
  }, 40_000);
});

describe('#6266 lockNodeRowsInIdOrder', () => {
  /** A transaction stand-in that answers the ordering read and records each locking statement. */
  function recordingTx(existing: string[]) {
    const locks: Array<{ mode: string; ids: string[] }> = [];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        const ids = values[0] as string[];
        if (!/FOR /.test(sql)) return [...existing].filter((id) => ids.includes(id)).sort().map((id) => ({ id }));
        locks.push({ mode: /FOR NO KEY UPDATE/.test(sql) ? 'NO KEY UPDATE' : 'KEY SHARE', ids });
        return [];
      }),
    };
    return { tx: tx as any, locks };
  }

  it('alternating modes lock in ascending id, one statement per run of one mode', async () => {
    const [a, b, c, d] = ['01', '02', '03', '04'].map((n) => `00000000-0000-7000-8000-0000000000${n}`);
    const { tx, locks } = recordingTx([a, b, c, d]);
    await lockNodeRowsInIdOrder(tx, [
      { id: d, mode: 'NO KEY UPDATE' }, { id: b, mode: 'KEY SHARE' }, { id: a, mode: 'NO KEY UPDATE' }, { id: c, mode: 'NO KEY UPDATE' },
    ]);
    expect(locks).toEqual([
      { mode: 'NO KEY UPDATE', ids: [a] },
      { mode: 'KEY SHARE', ids: [b] },
      { mode: 'NO KEY UPDATE', ids: [c, d] },
    ]);
  });

  it('an id given twice is locked once, in the stronger mode, whichever order it was given in; an id with no row is skipped', async () => {
    const [a, b, gone] = ['01', '02', '09'].map((n) => `00000000-0000-7000-8000-0000000000${n}`);
    const { tx, locks } = recordingTx([a, b]);
    await lockNodeRowsInIdOrder(tx, [
      { id: a, mode: 'KEY SHARE' }, { id: a, mode: 'NO KEY UPDATE' },
      { id: b, mode: 'NO KEY UPDATE' }, { id: b, mode: 'KEY SHARE' },
      { id: gone, mode: 'KEY SHARE' },
    ]);
    expect(locks).toEqual([{ mode: 'NO KEY UPDATE', ids: [a, b] }]);
  });

  it('the modes reach the database: a KEY SHARE row still admits FOR SHARE, a NO KEY UPDATE row does not', async () => {
    await seed({ compiledTarget: true });
    const d = pause((tx) => lockNodeRowsInIdOrder(tx, [{ id: LOW, mode: 'KEY SHARE' }, { id: NOTE, mode: 'NO KEY UPDATE' }]));
    try {
      await held(d);
      const probe = (id: string, mode: 'FOR SHARE' | 'FOR UPDATE') => db.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(`SELECT id FROM nodes WHERE id = $1 ${mode} NOWAIT`, id);
        return 'free';
      }).catch((e) => (String((e as Error).message).includes('55P03') ? 'held' : Promise.reject(e)));
      expect(await probe(LOW, 'FOR SHARE')).toBe('free');
      expect(await probe(LOW, 'FOR UPDATE')).toBe('held');
      expect(await probe(NOTE, 'FOR SHARE')).toBe('held');
    } finally {
      await drain(d, []);
    }
  }, 40_000);
});
