/**
 * amalit-server#9473 item 2: a membership write takes the caller's `users` row FOR SHARE, red first. Erasure holds that row
 * FOR UPDATE and rewrites every `added_by` / `removed_by` / `paused_by` that names the person to the marker; a write that
 * stamped the person's id after that sweep would keep an erased id. Each case holds the row as an erasure does, starts the
 * write, proves it waits behind the holder, runs the sweep and the soft delete, commits, and shows the write refused and no
 * stamp left naming the person. A mutant that drops the lock lets the write through while the holder is open: the waiter
 * check fails.
 * Gate: https://github.com/amalitlab/amalit-server/issues/9473#issuecomment-8206534927 (Xan, T3).
 */
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { CHANNEL_MEMBER_ERASED_MARKER } from '../../../lib/channelMemberPerson.js';

const M = resolvers.Mutation as any;
type Row = { id: string };
let owner: Row, other: Row, target: Row;
let org: { id: string; urn: string };
let pc: Row;
let holder: Client;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;

/** Waits until a backend is blocked by the holder's own pid; fails loudly when none shows (the write did not wait on the erasure). */
async function expectWaiter(write: Promise<unknown>): Promise<void> {
  const { rows: [me] } = await holder.query('SELECT pg_backend_pid() AS pid');
  const probe = new Client({ connectionString: process.env.DATABASE_URL });
  await probe.connect();
  try {
    for (let i = 0; i < 100; i++) {
      const { rows } = await probe.query('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [me.pid]);
      if (rows.length) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await probe.end();
  }
  write.catch(() => undefined);
  throw new Error('the write did not wait behind the erasure: it does not take the caller users row');
}

/** What the erasure does to the person, in the holder's transaction, then its commit. */
async function eraseAndCommit(userId: string): Promise<void> {
  for (const stamp of ['added_by', 'removed_by', 'paused_by']) {
    await holder.query(`UPDATE channel_members SET ${stamp} = $2 WHERE ${stamp} = $1`, [userId, CHANNEL_MEMBER_ERASED_MARKER]);
  }
  await holder.query('DELETE FROM channel_members WHERE user_id = $1', [userId]);
  await holder.query('UPDATE users SET deleted_at = now() WHERE id = $1', [userId]);
  await holder.query('COMMIT');
}

const namingTarget = async () =>
  db.channelMember.count({ where: { OR: [{ addedBy: target.id }, { removedBy: target.id }, { pausedBy: target.id }] } });

async function racing(write: () => Promise<unknown>, expected = 'UNAUTHENTICATED'): Promise<void> {
  await holder.query('BEGIN');
  await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
  const pending = write();
  const settled = pending.then(() => 'ok', (e) => e);
  await expectWaiter(pending);
  await eraseAndCommit(target.id);
  const outcome = await settled;
  expect(outcome).toMatchObject({ extensions: { code: expected } });
  expect(await namingTarget()).toBe(0);
}

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'er', urn: `er-${t}.example` } });
  const user = (tag: string) => db.user.create({ data: { handle: `er-${tag}-${t}` } });
  [owner, other, target] = [await user('owner'), await user('other'), await user('target')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: other.id, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: target.id, role: 'CONTRIBUTOR' } });
  const mem = await db.memory.create({
    data: { organizationId: org.id, urn: `${org.urn}:notes`, name: 'notes', class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  pc = (await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:journal', name: 'journal', createdBy: owner.id })).channel;
  holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
});

afterEach(async () => {
  await holder.query('ROLLBACK').catch(() => undefined);
  await holder.end();
});

describe('#9473 a membership write stamps no id that an erasure in flight has swept', { timeout: 30_000 }, () => {
  it('joinChannel: the joiner is erased first, the join is refused', () =>
    racing(() => M.joinChannel({}, { channelRef: pc.id }, ctx(target.id))));

  it('addChannelMember: the adder is erased first, no added_by keeps their id', () =>
    racing(() => M.addChannelMember({}, { channelRef: pc.id, userRef: other.id }, ctx(target.id))));

  it('addChannelMember: the added person is erased first, USER_NOT_FOUND', () =>
    racing(() => M.addChannelMember({}, { channelRef: pc.id, userRef: target.id }, ctx(owner.id)), 'USER_NOT_FOUND'));

  it('updateChannelMember (pause): the pauser is erased first, no paused_by keeps their id', async () => {
    const m = await M.addChannelMember({}, { channelRef: pc.id, userRef: other.id }, ctx(owner.id));
    await racing(() => M.updateChannelMember({}, { memberId: m.id, active: false }, ctx(target.id)));
  });

  it('removeChannelMember: the remover is erased first, no removed_by keeps their id', async () => {
    const m = await M.addChannelMember({}, { channelRef: pc.id, userRef: other.id }, ctx(owner.id));
    await racing(() => M.removeChannelMember({}, { memberId: m.id }, ctx(target.id)));
  });

  it('leaveChannel: the leaver is erased first, no removed_by keeps their id', async () => {
    await M.joinChannel({}, { channelRef: pc.id }, ctx(target.id));
    await racing(() => M.leaveChannel({}, { channelRef: pc.id }, ctx(target.id)));
  });
});
