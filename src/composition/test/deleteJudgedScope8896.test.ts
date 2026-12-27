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
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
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
  for (const loc of ['target', 'comments', 'comments:x', 'comments:x:y']) {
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

/** Wait until some other connection is blocked on a lock (A, waiting for B's row). */
async function someoneWaitsOnALock(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (n > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the delete never waited for the row lock');
}

/** B holds `comments:x:y` locked while A (`start`) reads its scope and waits; `meanwhile` runs; then B lets go. */
async function interleaved<T>(start: () => Promise<string>, meanwhile: () => Promise<T>): Promise<{ answer: string; made: T }> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const heldP = new Promise<void>((r) => { held = r; });
  const b = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids['comments:x:y']} FOR UPDATE`;
    held();
    await gate;
  }, { timeout: 60_000 });
  await heldP;
  const a = start();
  await someoneWaitsOnALock();
  const made = await meanwhile();
  release();
  await b;
  return { answer: await a, made };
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
