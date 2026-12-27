/**
 * amalit-server#8860: a recursive delete judges the compiled-prompt refusal (Guard A) on the rows it has locked, not only on the
 * plain read before the locks. A role committed on a descendant between that read and the locks is seen by the second judgement,
 * and the whole delete refuses (the transaction rolls back).
 *
 * The interleave is two connections: B updates a descendant's role and holds the row lock uncommitted; A starts the delete, passes
 * the early read (B's change is not visible to it), and waits for the row lock; B commits; A proceeds. Each case runs on the
 * GraphQL door and on MCP `amalit_delete_node`, soft and hard.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { backendPid, lockWaitersBehind, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { BOOT_PROMPT_COMPILED_ROLE } from '../../../lib/bootPrompt.js';

let user: { id: string };
let memory: { id: string; urn: string };
let ids: Record<string, string>;

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { handle: 'del8860', roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn: 'del8860.example', name: 'Delete 8860' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  memory = await db.memory.create({ data: { urn: 'del8860.example:kb', name: 'kb', class: 'knowledge', organizationId: org.id } });
  ids = {};
  for (const loc of ['p', 'p:d', 'p:d:x', 'p:e', 'solo']) {
    ids[loc] = (await db.node.create({ data: { memoryId: memory.id, loc, name: loc, nodeType: 'system' } })).id;
  }
});

const ctx = (): Context => ({ workerCredential: null, db, userId: user.id, roles: ['READER'] }) as unknown as Context;
const mcp = () => createTestableMcpServer({ workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` } as AuthContext);

type Door = 'graphql' | 'mcp';
const run = (door: Door, loc: string, args: { hard: boolean; recursive: boolean }) => async (): Promise<string> => {
  try {
    if (door === 'graphql') {
      await (resolvers.Mutation as any).deleteNode(null, { nodeRef: ids[loc], ...args }, ctx());
      return 'deleted';
    }
    const text = await mcp().callToolText('amalit_delete_node', { urn: `hrn:node:${memory.urn}:${loc}`, ...args });
    return /deleted|Deleted/.test(text) && !/refus|cannot|BOOT_PROMPT/i.test(text) ? 'deleted' : `refused: ${text}`;
  } catch (e) {
    return `refused: ${(e as Error).message} ${JSON.stringify((e as { extensions?: unknown }).extensions ?? {})}`;
  }
};

/**
 * #8906 F2: an unrelated lock wait in this database, parked before the race starts: C holds `solo`'s row, D waits for it.
 * `fn` runs while it stands; then C lets go and D finishes. A barrier that counts any lock wait is satisfied by D alone.
 */
async function withUnrelatedWait<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const heldP = new Promise<number>((r) => { held = r; });
  const c = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids.solo} FOR UPDATE`;
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  const cPid = await heldP;
  const d = db.$executeRaw`UPDATE nodes SET name = name WHERE id = ${ids.solo}`.then(() => undefined); // .then starts it: a Prisma raw query is lazy
  try {
    await waitForLockWaitersBlockedBy(db, cPid);
    return await fn();
  } finally {
    release();
    await c;
    await d;
  }
}

/** B holds `updates` uncommitted while A (`start`) runs up to its lock wait; then B commits and A's answer is returned. */
async function interleaved(updates: Array<{ id: string; role: string }>, start: () => Promise<string>): Promise<string> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const heldP = new Promise<number>((r) => { held = r; });
  const b = db.$transaction(async (tx) => {
    for (const u of updates) await tx.node.update({ where: { id: u.id }, data: { role: u.role } });
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  const bPid = await heldP;
  const a = start();
  try {
    // #8906 F2: A's own wait on B's row, not any lock wait in the database.
    await waitForLockWaitersBlockedBy(db, bPid);
    // The barrier's contract at its use: A's own wait on B stands now (an unrelated wait must not have satisfied it).
    expect((await lockWaitersBehind(db, bPid)).size).toBeGreaterThanOrEqual(1);
    release();
    await b;
    return await a;
  } finally {
    release(); // a failed check must not leave B holding the row for the next cell
    await b.catch(() => undefined);
    await a.catch(() => undefined);
  }
}

const live = (loc: string) => db.node.count({ where: { id: ids[loc], deletedAt: null } });
const present = (loc: string) => db.node.count({ where: { id: ids[loc] } });

describe.each(['graphql', 'mcp'] as const)('%s door', (door) => {
  describe.each([false, true])('hard: %s', (hard) => {
    it('a recursive delete refuses when a descendant becomes a compiled prompt after the early read, and nothing is removed', async () => {
      const answer = await interleaved([{ id: ids['p:d'], role: BOOT_PROMPT_COMPILED_ROLE }], run(door, 'p', { hard, recursive: true }));
      expect(answer).toMatch(/^refused/);
      expect(answer).toMatch(/BOOT_PROMPT_COMPILED_WRITE|compiled/i);
      for (const loc of ['p', 'p:d', 'p:d:x', 'p:e']) expect(await present(loc), loc).toBe(1);
      for (const loc of ['p', 'p:d', 'p:d:x', 'p:e']) expect(await live(loc), loc).toBe(1);
    });

    it('an unrelated lock wait does not release the barrier before the delete has read its scope: the same refusal, nothing removed', async () => {
      const answer = await withUnrelatedWait(() => interleaved([{ id: ids['p:d'], role: BOOT_PROMPT_COMPILED_ROLE }], run(door, 'p', { hard, recursive: true })));
      expect(answer).toMatch(/^refused/);
      expect(answer).toMatch(/BOOT_PROMPT_COMPILED_WRITE|compiled/i);
      for (const loc of ['p', 'p:d', 'p:d:x', 'p:e']) expect(await present(loc), loc).toBe(1);
    });

    it('a recursive delete with nothing concurrent still refuses a compiled descendant at the early read, with the same refusal', async () => {
      await db.node.update({ where: { id: ids['p:d'] }, data: { role: BOOT_PROMPT_COMPILED_ROLE } });
      const answer = await run(door, 'p', { hard, recursive: true })();
      expect(answer).toMatch(/^refused/);
      expect(answer).toMatch(/BOOT_PROMPT_COMPILED_WRITE|compiled/i);
      expect(await live('p:d')).toBe(1);
    });

    it('a recursive delete of an ordinary subtree, with a concurrent edit that is not a compiled role, still deletes it', async () => {
      const answer = await interleaved([{ id: ids['p:d'], role: 'note' }], run(door, 'p', { hard, recursive: true }));
      expect(answer).toBe('deleted');
      expect(await live('p')).toBe(0);
      expect(await live('p:d')).toBe(0);
    });

    it('a governed descendant keeps priority over a compiled one in the locked judgement', async () => {
      const answer = await interleaved(
        [{ id: ids['p:d'], role: 'review' }, { id: ids['p:e'], role: BOOT_PROMPT_COMPILED_ROLE }],
        run(door, 'p', { hard, recursive: true }),
      );
      expect(answer).toMatch(/^refused/);
      expect(answer).toMatch(/ROLE_GOVERNED|governed|review/i);
      expect(answer).not.toMatch(/BOOT_PROMPT_COMPILED_WRITE/);
      expect(await live('p:e')).toBe(1);
    });
  });
});

describe('a single-node delete (no recursion) is unchanged', () => {
  it.each(['graphql', 'mcp'] as const)('%s door: refuses a compiled node on the early read and deletes an ordinary one', async (door) => {
    await db.node.update({ where: { id: ids['solo'] }, data: { role: BOOT_PROMPT_COMPILED_ROLE } });
    expect(await run(door, 'solo', { hard: false, recursive: false })()).toMatch(/^refused/);
    expect(await live('solo')).toBe(1);
    await db.node.update({ where: { id: ids['solo'] }, data: { role: null } });
    expect(await run(door, 'solo', { hard: false, recursive: false })()).toBe('deleted');
    expect(await live('solo')).toBe(0);
  });
});
