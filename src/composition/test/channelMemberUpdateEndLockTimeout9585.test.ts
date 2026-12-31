import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { MEMBER_LOCK_TIMEOUT_MS } from '../../modules/platform/lib/channelMembers.js';

// #9585 PR 2 (follow-up of #9521 / #9473 item 2): updateChannelMember and endChannelMember (removeChannelMember, leaveChannel) bound
// each lock wait as the add does (#9487), and answer the retryable CHANNEL_MEMBER_BUSY instead of waiting to the transaction bound.

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const asUser = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let other: { id: string };
let mem: { id: string };

// #9668 item 9: every held transaction is released AND awaited after each test, so a failed test cannot leave a lock for the next.
const holds: Array<{ open: () => void; done: Promise<unknown> }> = [];
afterEach(async () => {
  const held = holds.splice(0);
  for (const h of held) h.open();
  await Promise.allSettled(held.map((h) => h.done));
});

async function failureOf(p: Promise<unknown>): Promise<{ code: string; retryable?: unknown } | 'OK'> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    const x = (e as { extensions?: { code?: string; retryable?: unknown } }).extensions;
    return { code: String(x?.code ?? (e as Error).message), retryable: x?.retryable };
  }
}

/**
 * Hold `lock` (a statement run in its own transaction) until released; resolves once the lock is held, and rejects if the
 * lock statement fails (#9668 item 9: it used to wait forever then).
 */
async function hold(lock: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const done = db.$transaction(async (tx) => {
    await lock(tx);
    reach();
    await opened;
  }, { timeout: 60_000 });
  holds.push({ open, done });
  await Promise.race([reached, done]);
  return { release: async () => { open(); await done; } };
}

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'r9585', urn: `r9585-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 958501, githubUsername: `r9585-admin-${t}` } });
  other = await db.user.create({ data: { id: generateId(), githubId: 958502, githubUsername: `r9585-other-${t}` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' },
  ] });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } });
});

async function channelWithMembers() {
  const { channel: ch } = await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: admin.id });
  const adminRow = await db.channelMember.create({ data: { channelId: ch.id, userId: admin.id } });
  const otherRow = await db.channelMember.create({ data: { channelId: ch.id, userId: other.id } });
  return { ch, adminRow, otherRow };
}

const BUSY = { code: 'CHANNEL_MEMBER_BUSY', retryable: true };

describe('#9585 item 2: update and end bound their lock waits', () => {
  it('updateChannelMember held behind an erasure of the caller\'s users row answers CHANNEL_MEMBER_BUSY within the bound, writes nothing; the retry succeeds', async () => {
    const { adminRow } = await channelWithMembers();
    const h = await hold((tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${admin.id} FOR UPDATE`);
    const started = Date.now();
    expect(await failureOf(M.updateChannelMember({}, { memberId: adminRow.id, notify: 'NONE' }, asUser(admin.id)))).toEqual(BUSY);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(MEMBER_LOCK_TIMEOUT_MS - 500);
    expect(waited, 'not the transaction bound').toBeLessThan(MEMBER_LOCK_TIMEOUT_MS + 8_000);
    const before = await db.channelMember.findUnique({ where: { id: adminRow.id } });
    await h.release();
    expect(await failureOf(M.updateChannelMember({}, { memberId: adminRow.id, notify: 'NONE' }, asUser(admin.id)))).toBe('OK');
    expect((await db.channelMember.findUnique({ where: { id: adminRow.id } }))!.notify).toBe('NONE');
    expect(before!.notify).toBe('ALL');
  }, 30_000);

  it('updateChannelMember held on the member row itself answers the same code', async () => {
    const { otherRow } = await channelWithMembers();
    const h = await hold((tx) => tx.$queryRaw`SELECT id FROM channel_members WHERE id = ${otherRow.id} FOR UPDATE`);
    expect(await failureOf(M.updateChannelMember({}, { memberId: otherRow.id, notify: 'NONE' }, asUser(admin.id)))).toEqual(BUSY);
    await h.release();
  }, 30_000);

  it('removeChannelMember behind a held erasure answers CHANNEL_MEMBER_BUSY and ends nothing; the retry ends the row', async () => {
    const { otherRow } = await channelWithMembers();
    const h = await hold((tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${admin.id} FOR UPDATE`);
    const started = Date.now();
    expect(await failureOf(M.removeChannelMember({}, { memberId: otherRow.id }, asUser(admin.id)))).toEqual(BUSY);
    expect(Date.now() - started).toBeLessThan(MEMBER_LOCK_TIMEOUT_MS + 8_000);
    expect((await db.channelMember.findUnique({ where: { id: otherRow.id } }))!.removedAt).toBeNull();
    await h.release();
    expect(await failureOf(M.removeChannelMember({}, { memberId: otherRow.id }, asUser(admin.id)))).toBe('OK');
    expect((await db.channelMember.findUnique({ where: { id: otherRow.id } }))!.removedAt).not.toBeNull();
  }, 30_000);

  it('leaveChannel answers the same code behind a held erasure', async () => {
    const { ch, otherRow } = await channelWithMembers();
    const h = await hold((tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${other.id} FOR UPDATE`);
    expect(await failureOf(M.leaveChannel({}, { channelRef: ch.id }, asUser(other.id)))).toEqual(BUSY);
    expect((await db.channelMember.findUnique({ where: { id: otherRow.id } }))!.removedAt).toBeNull();
    await h.release();
  }, 30_000);

  it('the timeout is local to the transaction: no pooled connection keeps it after an update and an end', async () => {
    const { adminRow, otherRow } = await channelWithMembers();
    // #9668 item 7: against the pool's own setting, read before the writes, not a literal.
    const sample = async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) seen.add((await db.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`)[0]!.lock_timeout);
      return [...seen].sort();
    };
    const baseline = await sample();
    expect(baseline).not.toContain(`${MEMBER_LOCK_TIMEOUT_MS / 1000}s`);
    await M.updateChannelMember({}, { memberId: adminRow.id, notify: 'NONE' }, asUser(admin.id));
    await M.removeChannelMember({}, { memberId: otherRow.id }, asUser(admin.id));
    expect(await sample()).toEqual(baseline);
  });

  // #9668 item 8: a refusal that is not a lock wait keeps its own code.
  it('a pause someone else made answers CHANNEL_MEMBER_PAUSED from update, not CHANNEL_MEMBER_BUSY', async () => {
    const { otherRow } = await channelWithMembers();
    await M.updateChannelMember({}, { memberId: otherRow.id, active: false }, asUser(admin.id));
    expect(await failureOf(M.updateChannelMember({}, { memberId: otherRow.id, active: true }, asUser(other.id))))
      .toEqual({ code: 'CHANNEL_MEMBER_PAUSED', retryable: undefined });
  });

  it('removing a row that is no longer a member answers NOT_FOUND, not CHANNEL_MEMBER_BUSY', async () => {
    const { otherRow } = await channelWithMembers();
    await M.removeChannelMember({}, { memberId: otherRow.id }, asUser(admin.id));
    expect(await failureOf(M.removeChannelMember({}, { memberId: otherRow.id }, asUser(admin.id)))).toEqual({ code: 'NOT_FOUND', retryable: undefined });
  });
});
