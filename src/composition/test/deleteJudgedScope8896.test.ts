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
 *   worker's own working memory) took the per-worker lock and no address key, and joined like the comment door (E004's
 *   probe). Since #9023 it takes its ancestors' address keys after the per-worker lock, so it waits for the delete and
 *   writes after it (`checkpointLockOrder9023.test.ts`).
 *
 * This inventory is pinned (#8985 item 5): the last describe of this file fails when a door above stops calling the key helpers
 * named here, or when the checkpoint writer stops taking its ancestors' keys; change the table there with this header.
 * Probed after a committed recursive delete of the root, soft and hard: a create at `root:x:late`, a create at `root:late2`
 * and a move to `root:x:moved` succeed (the address is free again; the row is a new node written after the delete, not a row
 * the delete left behind), and a restore of a tombstone under the deleted root is refused (`NODE_PARENT_DELETED`, or
 * `NODE_NOT_FOUND` once hard-deleted). Doors that take no address key and join: the comment door (#8905 keeps a late row
 * from being removed unjudged; the row stays live). The question family takes ancestor keys and does not join (#8896 step 1).
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { withUnrelatedWait as sharedUnrelatedWait } from '../../shared/test/unrelatedLockWait.js';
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

/** #8906 F2: the shared unrelated lock wait (src/shared/test/unrelatedLockWait.ts), parked on `other`'s row. */
const withUnrelatedWait = <T>(fn: () => Promise<T>): Promise<T> => sharedUnrelatedWait(db, ids.other, fn);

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
    // The barrier counts the waiters behind B's backend (A's own wait), so an unrelated wait cannot satisfy it (#8985 item 2).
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

/**
 * #8985 item 5: the lock inventory in the header above is a claim about source files, and nothing failed when a door changed
 * its keys. Each row names a door's file and the key helpers it must CALL (comments stripped, so a mention is not a call);
 * the checkpoint writer's row says it takes its ancestors' address keys through `acquireLockSet` (#9023; it took none before).
 * A door that moves to another file, or drops a key, fails here and sends its author to the header.
 */
describe('the lock inventory in the header holds in the doors', () => {
  /** The helpers a file calls; with `resolver`, only inside that resolver (from its key to the next resolver key in the same map). */
  const callsIn = (path: string, resolver?: string): Set<string> => {
    let text = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    if (resolver) {
      const start = text.indexOf(`\n    ${resolver}: async`);
      expect(start, `${path} has no resolver ${resolver}`).toBeGreaterThan(-1);
      text = text.slice(start + 1);
      const next = text.slice(1).search(/\n    [A-Za-z]+: async/);
      if (next > -1) text = text.slice(0, next + 1);
    }
    return new Set([...text.matchAll(/\b(lock[A-Za-z]+)\(/g)].map((m) => m[1]!));
  };
  const KEY_HELPERS = ['lockMemoryStructure', 'lockMemoryStructures', 'lockNodeForDelete', 'lockAncestorsForCreate', 'lockAncestorsForCreateMany', 'lockPathForCreateUnder'];
  const DOORS: Array<[string, string, string[], string?]> = [
    ['recursive delete, GraphQL (structure key, then the root\'s address key)', 'src/modules/core/api/graphql/schema/resolvers.mutation.node.ts', ['lockMemoryStructure', 'lockNodeForDelete'], 'deleteNode'],
    ['recursive delete, MCP', 'src/modules/core/mcp/nodeDeleteMoveTools.ts', ['lockMemoryStructure', 'lockNodeForDelete']],
    ['createNode', 'src/modules/core/controller/operations/createNode.ts', ['lockAncestorsForCreate']],
    ['MCP write tools', 'src/modules/core/mcp/nodeWriteTools.ts', ['lockAncestorsForCreate']],
    ['MCP parent-node tools', 'src/modules/core/mcp/parentNodeTools.ts', ['lockAncestorsForCreate']],
    ['team-work writer', 'src/modules/team/api/graphql/schema/resolvers.teamWork.ts', ['lockAncestorsForCreateMany']],
    ['channel writers', 'src/modules/platform/lib/channels.ts', ['lockAncestorsForCreateMany', 'lockMemoryStructure']],
    ['move into the subtree', 'src/modules/core/lib/nodeSubtreeMove.ts', ['lockAncestorsForCreate']],
    ['restore of a tombstone', 'src/modules/core/api/graphql/schema/resolvers.recovery.ts', ['lockMemoryStructure']],
    ['GitHub sync', 'src/tools/gh/integrations/github/syncGraphFromGithub.ts', ['lockAncestorsForCreateMany', 'lockMemoryStructures']],
    ['memory merge', 'src/modules/core/controller/operations/mergeMemories.ts', ['lockMemoryStructures']],
    ['parent-node extract', 'src/modules/core/controller/operations/extractParentNode.ts', ['lockMemoryStructures']],
    ['memory clone', 'src/modules/core/controller/operations/cloneMemory.ts', ['lockMemoryStructures']],
  ];

  it.each(DOORS)('%s calls the keys the header names', (_door, path, helpers, resolver) => {
    const calls = callsIn(path, resolver);
    for (const h of helpers) expect(calls.has(h), `${path} no longer calls ${h}: the header of this file says it does`).toBe(true);
  });

  it('the checkpoint writer takes its ancestors\' address keys and no structure key (#9023, the header)', () => {
    const path = 'src/modules/team/lib/contextReset/contextReset.ts';
    const text = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(text, `${path} no longer takes the checkpoint's ancestor keys: the header says it does (#9023)`).toMatch(/\bacquireLockSet\(\s*tx,\s*ancestorLocs\(/);
    const calls = callsIn(path);
    expect(KEY_HELPERS.filter((h) => calls.has(h)), 'the header says the writer takes no structure key (#9023); change both together').toEqual([]);
  });
});
