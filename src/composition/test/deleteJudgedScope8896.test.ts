/**
 * amalit-server#8896: a recursive delete removes the rows it judged, and only those. Both doors (GraphQL `deleteNode`, MCP
 * `amalit_delete_node`) read the subtree under the root's address key and ask their refusals (comment, owner-written, kept
 * record, governed) of that list. A row that joins the subtree after that read, from a door that takes no address key the
 * delete holds, was not judged, so the write may not reach it.
 *
 * The comment door is such a door: it writes `comments:<id>` under the memory's shared authority lock. The interleave is two
 * connections: B holds a descendant's row lock; A starts a recursive delete of a node at `comments`, reads its scope and waits
 * for that row; a comment is created meanwhile; B lets go. A removes what it judged and the new comment stays, live, with its
 * thread. Each case runs on both doors, soft and hard.
 *
 * #8906 F1, the other doors, read for the address keys each takes (both deletes hold the memory's structure key
 * (`lockMemoryStructure`) and the root's address key (`lockNodeForDelete`) from before the scope read to the commit):
 * - A create or upsert at or under the root (`createNode`, the MCP write and parent-node tools, spec and revision writes, the
 *   channel and team-work writers) takes every strict ancestor's key, the root's among them (`lockAncestorsForCreate`,
 *   `lockPathForCreateUnder`, `lockAncestorsForCreateMany`). It waits for the delete's transaction and runs after it.
 * - A move into the subtree (`moveNodeSubtree`, GraphQL and MCP) takes the destination's ancestor keys the same way, and
 *   `lockMemoryStructures` on the memory, which the delete holds. A restore of a tombstone under it (`restoreNode`) takes
 *   `[...ancestors, loc]`, the root's key included, and the memory's structure key.
 * - The GitHub sync takes the structure key of the edge-endpoint memories and `lockAncestorsForCreateMany` over every path it
 *   writes. The memory merge, the parent-node extract and the memory clone take `lockMemoryStructures` of both memories.
 * - The doors that add no row (the bulk node edit, `compileBootPrompt`, `retireSpec`, an update of an existing node) take only
 *   the node's own key or none: they change a row that exists. The delete judges that row under its row lock (#8860).
 * - The context-reset checkpoint writer (`registerContextResetRecovery`, `contextReset.ts`, loc `sheds:auto-<stamp>` in the
 *   worker's own working memory) takes the per-worker lock and no structure or address key, and joins like the comment door.
 *   Probed by E004: it committed while another transaction held the delete's keys on `sheds`. Like a late comment, its row
 *   stays live under the deleted root (a delete removes only the ids it judged). Whether it should take its ancestors' keys
 *   is a lock-order decision under the per-worker lock, not made here.
 * Probed after a committed recursive delete of the root, soft and hard: a create at `root:x:late`, a create at `root:late2`
 * and a move to `root:x:moved` succeed (the address is free again; the row is a new node written after the delete, not a row
 * the delete left behind), and a restore of a tombstone under the deleted root is refused (`NODE_PARENT_DELETED`, or
 * `NODE_NOT_FOUND` once hard-deleted). Doors that take no address key and join: the comment door and the checkpoint writer (#8905 keeps a late row
 * from being removed unjudged; the row stays live). The question family takes ancestor keys and does not join (#8896 step 1).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { backendPid, lockWaitersBehind, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let admin: { id: string };
let memory: { id: string; urn: string };
let ids: Record<string, string>;

const as = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
const adminAuth = (): AuthContext => ({ workerCredential: null, userId: admin.id, roles: [], clientId: `user:${admin.id}` });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Judged Scope', urn: 'judged-scope.example' } });
  admin = await db.user.create({ data: { githubId: 889601, githubUsername: 'js-admin', handle: 'js-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await M.createMemory(null, { orgRef: org.id, name: 'kb' }, as());
  ids = {};
  for (const loc of ['target', 'other', 'comments', 'comments:x', 'comments:x:y']) {
    ids[loc] = (await M.createNode(null, { input: { memoryRef: memory.id, loc, name: loc } }, as())).id;
  }
});

type Door = 'graphql' | 'mcp';
const deleteComments = async (door: Door, hard: boolean): Promise<string> => {
  try {
    if (door === 'graphql') {
      await M.deleteNode(null, { nodeRef: ids.comments, recursive: true, hard }, as());
      return 'deleted';
    }
    const text = await createTestableMcpServer(adminAuth()).callToolText('amalit_delete_node', { urn: `hrn:node:${memory.urn}:comments`, recursive: true, hard });
    return /^(Soft|Hard)-deleted /.test(text) ? 'deleted' : `refused: ${text}`;
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};

const comment = async (body: string): Promise<string> => (await M.createComment(null, { targetRef: ids.target, body }, as())).id;

/**
 * #8906 F2: an unrelated lock wait in this database, parked before the race starts: C holds `other`'s row, D waits for it.
 * `fn` runs while it stands; then C lets go and D finishes. A barrier that counts any lock wait is satisfied by D alone.
 */
async function withUnrelatedWait<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const heldP = new Promise<number>((r) => { held = r; });
  const c = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids.other} FOR UPDATE`;
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  const cPid = await heldP;
  const d = db.$executeRaw`UPDATE nodes SET name = name WHERE id = ${ids.other}`.then(() => undefined); // .then starts it: a Prisma raw query is lazy
  try {
    await waitForLockWaitersBlockedBy(db, cPid);
    return await fn();
  } finally {
    release();
    await c;
    await d;
  }
}

/**
 * B holds `comments:x:y` locked while A (`start`) reads its scope and waits; `meanwhile` runs; then B lets go. `meanwhile`
 * runs once A's own wait on B is seen (#8906 F2: the waiters behind B's backend, not any lock wait in the database).
 */
async function interleaved<T>(start: () => Promise<string>, meanwhile: () => Promise<T>): Promise<{ answer: string; made: T }> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const heldP = new Promise<number>((r) => { held = r; });
  const b = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids['comments:x:y']} FOR UPDATE`;
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  const bPid = await heldP;
  const a = start();
  try {
    await waitForLockWaitersBlockedBy(db, bPid);
    // The barrier's contract at its use: A's own wait on B stands now (an unrelated wait must not have satisfied it).
    expect((await lockWaitersBehind(db, bPid)).size).toBeGreaterThanOrEqual(1);
    const made = await meanwhile();
    release();
    await b;
    return { answer: await a, made };
  } finally {
    release(); // a failed check must not leave B holding the row for the next cell
    await b.catch(() => undefined);
    await a.catch(() => undefined);
  }
}

/** The row's state: gone, deleted (a tombstone) or live. */
const state = async (id: string) => {
  const row = await db.node.findUnique({ where: { id }, select: { deletedAt: true } });
  return !row ? 'gone' : row.deletedAt ? 'deleted' : 'live';
};
const judged = ['comments', 'comments:x', 'comments:x:y'];

describe('#8896: a recursive delete removes only the rows it judged', () => {
  for (const door of ['graphql', 'mcp'] as const) {
    for (const hard of [false, true]) {
      const removedAs = hard ? 'gone' : 'deleted';

      it(`${door} ${hard ? 'hard' : 'soft'}: a comment created while the delete waits is not removed with the subtree`, async () => {
        const { answer, made } = await interleaved(() => deleteComments(door, hard), () => comment('late'));
        expect(answer).toBe('deleted');
        for (const loc of judged) expect(await state(ids[loc])).toBe(removedAs);
        expect(await state(made)).toBe('live');
        expect(await db.commentMeta.findUnique({ where: { nodeId: made }, select: { targetNodeId: true, threadDeletedAt: true } }))
          .toEqual({ targetNodeId: ids.target, threadDeletedAt: null });
      });

      it(`${door} ${hard ? 'hard' : 'soft'}: an unrelated lock wait does not release the barrier before the delete has read its scope`, async () => {
        const { answer, made } = await withUnrelatedWait(() => interleaved(() => deleteComments(door, hard), () => comment('late')));
        expect(answer).toBe('deleted');
        for (const loc of judged) expect(await state(ids[loc])).toBe(removedAs);
        expect(await state(made)).toBe('live');
      });

      it(`${door} ${hard ? 'hard' : 'soft'}: a comment already in the subtree is still refused, and nothing is removed`, async () => {
        const early = await comment('early');
        expect(await deleteComments(door, hard)).toMatch(/^refused: .*comment/i);
        for (const id of [...judged.map((loc) => ids[loc]), early]) expect(await state(id)).toBe('live');
      });

      it(`${door} ${hard ? 'hard' : 'soft'}: with no row joining, the wait still removes the whole subtree`, async () => {
        const { answer } = await interleaved(() => deleteComments(door, hard), async () => undefined);
        expect(answer).toBe('deleted');
        for (const loc of judged) expect(await state(ids[loc])).toBe(removedAs);
        expect(await state(ids.target)).toBe('live');
      });
    }
  }
});
