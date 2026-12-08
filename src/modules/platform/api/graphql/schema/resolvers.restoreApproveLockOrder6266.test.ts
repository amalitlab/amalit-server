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
 * Each ordering pin also asserts the approval outcome cor:dmo:120:03/:04 give it.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { BOOT_PROMPT_COMPILED_ROLE } from '../../../lib/bootPrompt.js';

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
const APPROVE_ALL = `mutation($m: String!) { approveMemoryNodes(memoryRef: $m) { approvedCount alreadyApprovedCount } }`;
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

/** Backends of this database that wait on another backend's lock. */
async function blockedCount(): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
  return rows[0].n;
}

/**
 * A transaction that takes `lock` and holds it until `release()`: a pause button only, so one mutation stops at a
 * known point while the other starts.
 */
function pause(lock: (tx: any) => Promise<unknown>) {
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  let held = false;
  const done = db.$transaction(async (tx) => {
    await lock(tx);
    held = true;
    await hold;
  }, { timeout: 30_000 });
  return { release, done, isHeld: () => held };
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
  try {
    await waitFor(async () => d.isHeld(), 'the pause');
    const restore = ask(RESTORE, { a: agentId, r: rev });
    await waitFor(async () => (await blockedCount()) === 1, 'restore to wait on the pause');
    const approve = ask(APPROVE_ALL, { m: memoryId });
    await waitFor(async () => (await blockedCount()) === 2, 'approval to wait on restore');
    d.release();
    await d.done;
    return { restore: await restore, approve: await approve };
  } finally {
    d.release();
    await d.done.catch(() => undefined);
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
    const note = await status();
    expect(note.content).toBe('a');
    expect(note.approvalStatus.state).toBe('APPROVED');
  }, 40_000);

  it('approve first: restore waits, both succeed, and restore ends the approval even where the text matches an earlier one (cor:dmo:120:04)', async () => {
    const { edgeId: _edge } = await seed({ compiledTarget: true, withLast: true });
    // 'a' is approved, snapshotted, then edited to 'b'.
    expect((await ask(APPROVE_ONE, { n: (await status()).urn })).error).toBeNull();
    const rev = await snapshot();
    await edit('b');

    // KEY SHARE on the highest row: approval's FOR UPDATE stops there, after locking LOW and NOTE.
    const d = pause((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${LAST} FOR KEY SHARE`);
    let approve!: Promise<Answer>;
    let restore!: Promise<Answer>;
    try {
      await waitFor(async () => d.isHeld(), 'the pause');
      approve = ask(APPROVE_ALL, { m: memoryId });
      await waitFor(async () => (await blockedCount()) === 1, 'approval to wait on the pause');
      restore = ask(RESTORE, { a: agentId, r: rev });
      await waitFor(async () => (await blockedCount()) === 2, 'restore to wait on approval');
      d.release();
      await d.done;
    } finally {
      d.release();
      await d.done.catch(() => undefined);
    }
    const [a, r] = await Promise.all([approve, restore]);

    expectBoundaryShape(a);
    expectBoundaryShape(r);
    expect(a.error).toBeNull();
    expect(r.error).toBeNull();
    // Approval stamped 'b'; restore then wrote 'a' back. 'a' was approved once, before the snapshot, and is not
    // approved again by the restore.
    const note = await status();
    expect(note.content).toBe('a');
    expect(note.approvalStatus.state).toBe('SUPERSEDED');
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
    expect(note.approvalStatus.state).toBe('APPROVED');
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
      await waitFor(async () => d.isHeld(), 'the pause');
      restore = ask(RESTORE, { a: agentId, r: rev });
      await waitFor(async () => (await blockedCount()) === 1, 'restore to wait on NOTE');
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
      d.release();
      await d.done.catch(() => undefined);
    }
    const r = await restore!;
    expect(r.error).toBeNull();
  }, 40_000);

  it('the restored edge into the compiled prompt is live after the race', async () => {
    const { edgeId } = await seed({ compiledTarget: true });
    const rev = await snapshot();
    await edit('b');
    await restoreThenApprove(rev, edgeId);
    const live = await db.edge.findMany({ where: { memoryId, deletedAt: null, targetId: LOW }, select: { sourceId: true } });
    expect(live).toEqual([{ sourceId: NOTE }]);
    // The compiled prompt itself is untouched by the restore (cor:agt:040:12).
    const compiled = await db.node.findUniqueOrThrow({ where: { id: LOW }, select: { content: true, deletedAt: true } });
    expect(compiled).toEqual({ content: 'low', deletedAt: null });
  }, 40_000);
});
