/**
 * #7802 PR 1 (slice 2 of hadron-internal#6, plan revision 4, class order): a team chat post takes its authority anchors (the App,
 * its organization, its owner and the caller) BEFORE the chat-root lock, on every post by a person or worker.
 *
 * The class order is authority anchors, then loc keys, then rows. A post that holds the chat's loc keys and then waits for an
 * anchor closes a cycle with no hash collision at all: an effect holds the org anchor and waits for the chat's loc key, the post
 * holds that key and waits for the App anchor, and `deleteApp` holds the App anchor exclusively and waits for the org anchor.
 *
 * Every post takes them, not only one that mentions someone: a reply adds its target's author to the mentions under the lock
 * (#1842), and with team tags on every post takes them, so which posts need them is only known once the lock is held.
 *
 * Real resolvers (`createTeamChatMessage`, `deleteApp`) on the pooled client; the effect, which slice 2 adds later, is stood in
 * for by the shared helpers it will use (`lockAuthorityAnchors`, then `lockPathForCreateUnder` on the chat's path). Every
 * interleave is staged by a lock wait observed with `pg_blocking_pids`, never by timing.
 */
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { deadline, waitBlocked, within } from '../../shared/test/lockObserver.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { authorityAnchorDomain, lockAuthorityAnchors } from '../../modules/auth/lib/auth/authorityAnchors.js';
import { lockPathForCreateUnder } from '../../modules/core/lib/nodeSubtreeLock.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { postSystemNotice, teamChatMutations } from '../../modules/platform/api/graphql/schema/resolvers.teamChat.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as unknown as Context;

let org: { id: string; urn: string };
let manager: { id: string };
/** Who posts: the org's admin, except in the owner case, where a member of a person's App posts. */
let poster: { id: string };
let app: { id: string };
let memory: { id: string };
const CHAT = 'chats:team';
const clients: Client[] = [];

async function raw(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  clients.push(c);
  return c;
}
const pidOf = async (c: Client) => Number((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
const post = (body: string) =>
  teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq: null, sessionRef: null }, ctx(poster.id));
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value }), (error: unknown) => ({ error }));
const isDeadlock = (r: object) => 'error' in r && /40P01|deadlock/i.test(String((r.error as Error)?.message ?? r.error));

beforeEach(async () => {
  await cleanDb(db);
  const tag = `cpa7802-${generateId().slice(-8).toLowerCase()}`;
  org = await db.organization.create({ data: { id: generateId(), name: `${tag}-org`, urn: `${tag}.com` } });
  manager = await db.user.create({ data: { handle: `${tag}-manager`, roles: [] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  await ensureChannelWithRoot(db, { memoryId: memory.id, loc: CHAT, name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  poster = manager;
});

/**
 * An App is owned by an organization or by a person, never both (`apps` CHECK). The owner's anchor is held only on a person's
 * App; for it to be pinned apart from the caller's, a member who is not the owner posts (LOCAL P3-1, BLIND F1 on #9129).
 */
async function personOwnedApp(): Promise<{ owner: { id: string } }> {
  const tag = `cpa7802p-${generateId().slice(-8).toLowerCase()}`;
  const owner = await db.user.create({ data: { handle: `${tag}-owner`, roles: [] } });
  const member = await db.user.create({ data: { handle: `${tag}-member`, roles: [] } });
  const agent = await db.agent.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'Team', urn: `${tag}:team`, visibility: 'PERSONAL' } });
  app = await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'Team', urn: `${tag}:app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  memory = await db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, urn: `${tag}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  await ensureChannelWithRoot(db, { memoryId: memory.id, loc: CHAT, name: 'team', createdBy: owner.id, asDefaultOfAppId: app.id });
  poster = member;
  return { owner };
}

/** Hold one anchor on its own connection, in `mode`, until `release`. */
async function holdAnchor(kind: 'app' | 'org' | 'user', id: string, mode: 'exclusive' | 'shared') {
  const holder = await raw();
  const pid = await pidOf(holder);
  await holder.query('BEGIN');
  const fn = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await holder.query(`SELECT ${fn}(hashtext($1), hashtext($2))`, [authorityAnchorDomain(kind), id]);
  return { pid, release: () => holder.query('COMMIT') };
}

afterEach(async () => {
  for (const c of clients.splice(0)) await c.end().catch(() => undefined);
});

/** Whether the chat's loc keys (the set a post takes under `<chat>:messages`) are free now: a probe takes them or times out. */
async function chatKeysFree(): Promise<boolean> {
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '500ms'`);
      await lockPathForCreateUnder(tx, memory.id, `${CHAT}:messages`, { owns: 'channel' });
      throw new ProbeDone();
    });
  } catch (e) {
    if (e instanceof ProbeDone) return true;
    if (/55P03|lock timeout/i.test(String((e as Error).message))) return false;
    throw e;
  }
  return true;
}
class ProbeDone extends Error {}

describe('#7802 a team chat post takes its anchors before the chat-root lock', () => {
  const anchors: Array<[string, 'app' | 'org' | 'user', () => string]> = [
    ['the App', 'app', () => app.id],
    ['its organization', 'org', () => org.id],
    ['the caller', 'user', () => manager.id],
  ];
  const posts: Array<[string, string]> = [
    ['a post that mentions someone', 'please look @all'],
    ['a plain post, with no mention', 'a plain message'],
  ];
  it.each(anchors.flatMap(([who, kind, id]) => posts.map(([what, body]) => [what, who, kind, id, body] as const)))(
    '%s: while the anchor of %s is held exclusively it waits holding no chat key, then posts', async (_what, _who, kind, id, body) => {
    const dl = deadline(15_000);
    const holder = await raw();
    const holderPid = await pidOf(holder);
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [authorityAnchorDomain(kind), id()]);
    const posted = settle(post(body));
    // The post waits for that anchor: it asks for each one on every post, before anything else of its transaction.
    await waitBlocked(db, dl, { blockedBy: [holderPid] });
    // And it waits there holding none of the chat's keys: another writer of the chat is not held up behind it.
    expect(await chatKeysFree()).toBe(true);
    await holder.query('COMMIT');
    const r = await within(dl, 'the post', posted);
    expect('error' in r ? r.error : null).toBeNull();
    expect((r as { value: { seq: number } }).value.seq).toBe(1);
  }, 30_000);

  it.each(posts)('%s: while the anchor of the App\'s owner (a person, not the caller) is held exclusively it waits holding no chat key, then posts', async (_what, body) => {
    const { owner } = await personOwnedApp();
    const dl = deadline(15_000);
    const held = await holdAnchor('user', owner.id, 'exclusive');
    const posted = settle(post(body));
    await waitBlocked(db, dl, { blockedBy: [held.pid] });
    expect(await chatKeysFree()).toBe(true);
    await held.release();
    const r = await within(dl, 'the post', posted);
    expect('error' in r ? r.error : null).toBeNull();
  }, 30_000);

  it.each(posts)('%s: the anchors are taken shared, so a post is not held up by another holder sharing them', async (_what, body) => {
    const dl = deadline(10_000);
    const held = await Promise.all([holdAnchor('app', app.id, 'shared'), holdAnchor('org', org.id, 'shared'), holdAnchor('user', manager.id, 'shared')]);
    try {
      const r = await within(dl, 'the post beside shared holders', settle(post(body)));
      expect('error' in r ? r.error : null).toBeNull();
    } finally {
      for (const h of held) await h.release();
    }
  }, 20_000);

  it('a system post takes no anchor: it posts while the App anchor is held exclusively', async () => {
    const dl = deadline(10_000);
    const held = await holdAnchor('app', app.id, 'exclusive');
    try {
      expect(await within(dl, 'the system post', postSystemNotice(db, app.id, 'a notice from the platform'))).toBe(true);
    } finally {
      await held.release();
    }
  }, 20_000);

  it('a post on a Channel with no App takes no anchor: it posts while the caller\'s anchor is held exclusively', async () => {
    // A free-standing personal memory has no App (`app_id` NULL), so its Channel resolves with `app: null` (#1196).
    const personal = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:own-notes`, name: 'own-notes', class: 'personal', userId: manager.id, visibility: null },
    });
    const { channel } = await ensureChannelWithRoot(db, { memoryId: personal.id, loc: 'chats:journal', name: 'journal', createdBy: manager.id });
    const dl = deadline(10_000);
    const held = await holdAnchor('user', manager.id, 'exclusive');
    try {
      const r = await within(dl, 'the App-less post', settle(teamChatMutations.createChannelMessage({}, { channelRef: channel.id, body: 'a note to myself' }, ctx(manager.id))));
      expect('error' in r ? r.error : null).toBeNull();
    } finally {
      await held.release();
    }
  }, 20_000);

  it('P5c: an effect holding the org anchor, a post and deleteApp do not deadlock', async () => {
    const dl = deadline(25_000);
    // The effect (slice 2) stands in through the shared helpers it will use: the org anchor shared, then the chat's path.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let effectPid = 0;
    let deleted: Promise<object> = Promise.resolve({});
    let posted: Promise<object> = Promise.resolve({});
    const effect = settle(db.$transaction(async (tx) => {
      effectPid = Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: org.id }], 'shared');
      await gate;
      await lockPathForCreateUnder(tx, memory.id, `${CHAT}:messages`, { owns: 'channel' });
    }, { timeout: 25_000 }));
    try {
    while (!effectPid) {
      if (dl.left() === 0) throw new Error('the effect did not start');
      await new Promise((r) => setTimeout(r, 5));
    }
    await waitUntilHolding(effectPid, dl);
    // deleteApp takes the App anchor exclusively, then waits for the org anchor the effect holds.
    deleted = settle(M.deleteApp({}, { ref: app.id }, ctx(manager.id)));
    const del = await waitBlocked(db, dl, { blockedBy: [effectPid] });
    // The post waits behind deleteApp for the App anchor (before the chat lock, after the fix).
    posted = settle(post('please look @all'));
    await waitBlocked(db, dl, { blockedBy: [del.pid] });
    // The effect now asks for the chat's keys.
    release();
    } finally {
      release(); // a failed staging must not leave the effect holding the org anchor and its connection
    }
    const [e, d, p] = await within(dl, 'effect, deleteApp and post', Promise.all([effect, deleted, posted]));
    for (const r of [e, d, p]) expect(isDeadlock(r), String((r as { error?: Error }).error?.message)).toBe(false);
    expect('error' in e ? e.error : null).toBeNull();
    expect('error' in d ? d.error : null).toBeNull();
    // The post ran after the App was deleted: it is refused, or posts; either way it is never a deadlock.
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { deletedAt: true } })).deletedAt).not.toBeNull();
  }, 30_000);
});

/** Bounded poll until `pid` holds the org anchor it asked for (granted), so the next staging step starts from that state. */
async function waitUntilHolding(pid: number, dl: ReturnType<typeof deadline>): Promise<void> {
  for (;;) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND granted`;
    if (n > 0) return;
    if (dl.left() === 0) throw new Error(`pid ${pid} did not take its anchor within ${dl.ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
