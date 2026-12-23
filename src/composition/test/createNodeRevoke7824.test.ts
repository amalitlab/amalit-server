/**
 * #7824 — GraphQL `createNode` over a tombstone, and an upsert over a live node, judge write access again after the row lock.
 *
 * The write waits on the tombstone row (another connection holds it `FOR UPDATE`). The caller's org membership is
 * revoked during that wait; once the row is released the write must be refused and the row left unchanged. Before the
 * fix the only access check ran before the wait, so the write committed. A caller who keeps access still revives the
 * tombstone (the control).
 */
import { setImmediate } from 'node:timers/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { attestedAuthoring } from '../../modules/core/lib/authoringAttestation.js';
import { writeNodeCore } from '../../modules/core/api/graphql/schema/resolvers.mutation.node.js';

let orgId: string;
let userId: string;
let memoryId: string;

// No platform role: the org membership is the caller's only write authority, so revoking it must refuse.
const gqlCtx = (): Context => ({ db, roles: [], userId, clientId: `user:${userId}` } as unknown as Context);

/** A transaction that locks node rows `FOR UPDATE` and holds them until released. */
function holdNodeRows(ids: string[]) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const self = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    self.pid = pid;
    for (const id of [...ids].sort()) await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR UPDATE`;
    held();
    await gate;
  }, { timeout: 60_000 });
  return { ready, release, done, self };
}

/** Waits until some backend is blocked by the holder's backend on a row lock. */
async function waitingOnHolder(holderPid: number, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // #8117: behind the holder directly or queued behind another waiter (the waits-for closure), on a row lock.
    const behind = [...(await lockWaitersBehind(db, holderPid)).values()];
    if (behind.some((w) => w.waitEvent === 'transactionid' || w.waitEvent === 'tuple')) return true;
    await setImmediate();
  }
  return false;
}

const outcome = (p: Promise<unknown>) => p.then(
  () => 'ok',
  (e) => `ERR:${(e as { extensions?: { code?: string } })?.extensions?.code ?? ''}:${String((e as Error)?.message).slice(0, 160)}`,
);

async function writeOverExisting(loc: string, revoke: boolean, kind: 'tombstone' | 'live') {
  const t = await db.node.create({
    data: { id: generateId(), memoryId, loc, name: loc, content: 'old', nodeType: 'note', ...(kind === 'tombstone' ? { deletedAt: new Date() } : {}) } as never,
  });
  const h = holdNodeRows([t.id]);
  await h.ready;
  // A live node is only reached by an upsert (createNode refuses it), which server-internal callers use directly.
  const writer = outcome(kind === 'tombstone'
    ? resolvers.Mutation.createNode({}, { input: { memoryRef: memoryId, loc, name: loc, content: 'late' } as never }, gqlCtx())
    : writeNodeCore({ memoryId, loc, name: loc, content: 'late' } as never, gqlCtx(), 'upsert', { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(gqlCtx(), undefined) } as never));
  try {
    expect(await waitingOnHolder(h.self.pid)).toBe(true);
    if (revoke) await db.orgMember.updateMany({ where: { organizationId: orgId, userId }, data: { deletedAt: new Date() } });
  } finally {
    h.release();
    await h.done;
  }
  return { answer: await writer, row: await db.node.findUniqueOrThrow({ where: { id: t.id } }) };
}

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'revoke-7824', urn: 'revoke7824.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'revoke7824', email: 'revoke7824@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: 'revoke7824.example:mem', name: 'mem', class: 'knowledge' },
  })).id;
});

describe('a node write that waits on an existing row: access revoked during the wait (#7824)', () => {
  it.each(['tombstone', 'live'] as const)('createNode / upsert over a %s: refuses the write and leaves the row unchanged', async (kind) => {
    const { answer, row } = await writeOverExisting(`r-${kind}`, true, kind);
    expect(answer).toMatch(/^ERR:/);
    expect(row).toMatchObject({ content: 'old', deletedAt: kind === 'tombstone' ? expect.any(Date) : null });
  });

  it.each(['tombstone', 'live'] as const)('control, %s: a writer who keeps access commits after the wait', async (kind) => {
    const { answer, row } = await writeOverExisting(`k-${kind}`, false, kind);
    expect(answer).toBe('ok');
    expect(row).toMatchObject({ content: 'late', deletedAt: null });
  });
});
