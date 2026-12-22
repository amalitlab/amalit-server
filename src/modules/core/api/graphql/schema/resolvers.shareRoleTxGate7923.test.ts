/**
 * #7923 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08, supporting cor:acl:010:02): `updateMemoryShareRole` checks the principal twice, once in the
 * resolver and once INSIDE the write's transaction (`withAuthorizedMemoryTx`, the `(txCtx) => requireMemorySharePrincipal(txCtx, memoryId)` callback),
 * because the memory can change between the two. Only the owner changes a share's role or end time, so an owner who stopped being the owner after the
 * resolver gate passed must not write, and the share row must stay as it was.
 *
 * FORBIDDEN on a soft-deleted memory is built behaviour (the comment above the resolver gate, #4137), not a ruled rule; the pin cites it as built-as.
 *
 * The race is staged with two connections. A competing transaction changes the memory's row and is held uncommitted; the resolver is fired, passes its
 * own gate (it reads the committed row), and parks on the memory row lock the write's transaction takes; the competitor commits; the resolver proceeds
 * and must refuse. Red with the in-transaction callback removed: without it nothing re-reads the principal and the write lands (the owner-change case).
 *
 * The soft-delete case is NOT red with the callback removed: the transaction's own anchor check (`withAuthorizedTx`, a deleted memory anchor throws
 * `authorizationDenied`) refuses a soft-deleted memory on its own. It pins the answer a client sees (FORBIDDEN, row unchanged), not the callback.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as {
  updateMemoryShareRole: (_: unknown, args: { memoryRef: string; granteeRef: string; role?: string | null; endsAt?: Date | null }, ctx: Context) => Promise<unknown>;
};

let ada: { id: string };
let ben: { id: string };
let cleo: { id: string };
let memory: { id: string; urn: string };

const ctx = (userId: string): Context => ({ db, userId, roles: [] });
const shareRow = () => db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: memory.id, granteeId: ben.id } } });

/**
 * Change the memory on a second connection, held uncommitted until the returned `release()`, then fire `updateMemoryShareRole` as Ada. The competitor
 * has changed the row before the resolver's first read could see it only if it had committed, so it has not: the resolver gate passes on the old row.
 * Resolves once the resolver is parked behind the competitor, which is what puts the change strictly between the resolver gate and the transaction.
 */
async function interleave(change: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let locked!: (pid: number) => void;
  const lockedP = new Promise<number>((resolve) => { locked = resolve; });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const competitor = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
    await change(tx);
    locked(pid);
    await hold;
  }, { timeout: 20_000 });
  const ready = Promise.race([lockedP, competitor.then(() => { throw new Error('the competitor committed before it was observed holding its change'); })]);
  const pid = await ready;
  const call = M.updateMemoryShareRole(null, { memoryRef: memory.id, granteeRef: ben.id, role: 'writer' }, ctx(ada.id))
    .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
  // The resolver is parked behind the competitor's row lock: its gate has passed on the committed row and its write has not begun.
  await waitForLockWaitersBlockedBy(db, pid);
  release();
  await competitor;
  return call;
}

beforeEach(async () => {
  await cleanDb(db);
  ada = await db.user.create({ data: { id: generateId(), githubId: 792301, githubUsername: 'ada7923', handle: 'ada7923' } });
  ben = await db.user.create({ data: { id: generateId(), githubId: 792302, githubUsername: 'ben7923', handle: 'ben7923' } });
  cleo = await db.user.create({ data: { id: generateId(), githubId: 792303, githubUsername: 'cleo7923', handle: 'cleo7923' } });
  memory = await db.memory.create({
    data: { id: generateId(), urn: `p7923-${generateId().slice(-8)}`, name: 'p7923', class: 'personal', userId: ada.id, ownerUserId: ada.id },
    select: { id: true, urn: true },
  });
  await db.memoryShare.create({ data: { memoryId: memory.id, granteeId: ben.id, grantorId: ada.id, role: 'reader', endsAt: null } });
});

describe('#7923 updateMemoryShareRole: the principal gate inside the transaction', () => {
  it('without a change in between, the owner changes the role (the pin is not vacuous)', async () => {
    await M.updateMemoryShareRole(null, { memoryRef: memory.id, granteeRef: ben.id, role: 'writer' }, ctx(ada.id));
    expect((await shareRow()).role).toBe('writer');
  });

  it('refuses FORBIDDEN, and leaves the row unchanged, when the memory changes owner after the resolver gate passed', async () => {
    const before = await shareRow();
    const result = await interleave((tx) => tx.memory.update({ where: { id: memory.id }, data: { userId: cleo.id, ownerUserId: cleo.id } }));
    expect(result.ok).toBe(false);
    expect((result as { error: { extensions?: { code?: string } } }).error.extensions?.code).toBe('FORBIDDEN');
    expect(await shareRow()).toEqual(before);
  });

  it('refuses FORBIDDEN, and leaves the row unchanged, when the memory is soft-deleted after the resolver gate passed (held by the anchor check, not the callback)', async () => {
    const before = await shareRow();
    const result = await interleave((tx) => tx.memory.update({ where: { id: memory.id }, data: { deletedAt: new Date() } }));
    expect(result.ok).toBe(false);
    expect((result as { error: { extensions?: { code?: string } } }).error.extensions?.code).toBe('FORBIDDEN');
    expect(await shareRow()).toEqual(before);
  });
});
