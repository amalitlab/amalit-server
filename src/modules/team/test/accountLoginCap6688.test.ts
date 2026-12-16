/**
 * #6688 (the #6675 P3 follow-up; V92 to V94, Proposed): an App holds at most 200 account logins. The cap refuses a
 * CREATE on both writes (`reportAccountLoginExpiry`, `setAccountOwner`) with ACCOUNT_LOGIN_LIMIT_REACHED, never an update
 * of a row that exists; a manager removes a login (`removeAccountLogin`) and lists them (`accountLogins`), so a full App
 * has a way out. One pin per acceptance line of the issue.
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { joinHostForKey } from './agentTeamHost.js';
import { serveEveryAgent } from '../../platform/test/servedBootPrompt.js';
import { lockAccountLogins } from '../lib/accountLogin/accountLogin.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const CAP = 200;
const HOUR = 3_600_000;

let org: { id: string; urn: string };
let admin: { id: string };
let member: { id: string };
let stranger: { id: string };
let app: { id: string; urn: string };

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const ID = { label: 'max-1', host: 'orca1', family: 'claude' };
const report = (over: Record<string, unknown> = {}, c: Context = ctx(admin.id)) =>
  M.reportAccountLoginExpiry({}, { input: { appRef: app.id, ...ID, expiresAt: new Date(Date.now() + 23 * HOUR), ...over } }, c);
const setOwner = (over: Record<string, unknown> = {}, c: Context = ctx(admin.id)) =>
  M.setAccountOwner({}, { input: { appRef: app.id, ...ID, ownerUserRef: admin.id, ...over } }, c);
const remove = (over: Record<string, unknown> = {}, c: Context = ctx(admin.id)) =>
  M.removeAccountLogin({}, { input: { appRef: app.id, ...ID, ...over } }, c);
const list = (args: Record<string, unknown> = {}, c: Context = ctx(admin.id)) =>
  Q.accountLogins({}, { appRef: app.id, ...args }, c);
const count = () => db.accountLogin.count({ where: { appId: app.id } });

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected ${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

/** Wait until `n` sessions of this database are blocked on an advisory lock: the operations under test have reached the lock. */
async function waitForLockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [{ c }] = await db.$queryRaw<Array<{ c: bigint }>>`SELECT count(*) AS c FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
    if (Number(c) >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`fewer than ${n} sessions waited on the advisory lock`);
}

/** Fill the App with `n` distinct logins (`fill-0` ... on host `h`, family claude). */
async function fill(n: number, appId = app.id) {
  await db.accountLogin.createMany({
    data: Array.from({ length: n }, (_, i) => ({ id: generateId(), appId, label: `fill-${String(i).padStart(3, '0')}`, host: 'h', family: 'claude' })),
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'alc-org', urn: `alc6688-${n}.example` }, select: { id: true, urn: true } });
  const mkUser = (tag: string, gh: number) =>
    db.user.create({ data: { id: generateId(), githubId: gh + n, githubUsername: `alc-${tag}-${n}`, handle: `alc${tag}${n}`, roles: ['READER'] }, select: { id: true } });
  admin = await mkUser('adm', 91_000_000);
  member = await mkUser('mem', 92_000_000);
  stranger = await mkUser('str', 93_000_000);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  const teamAgent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  await db.appAgent.create({ data: { appId: app.id, agentId: teamAgent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await serveEveryAgent(db);
  // The first chat message creates the App's team space, the memory the report's write gate reads.
  await M.createTeamChatMessage({}, { appRef: app.id, body: 'seed' }, ctx(admin.id));
});

describe('#6688 the cap: a create at 200 is refused on each write', () => {
  it('reportAccountLoginExpiry refuses a new distinct login at the cap and writes nothing', async () => {
    await fill(CAP);
    await expectCode(report(), 'ACCOUNT_LOGIN_LIMIT_REACHED');
    expect(await count()).toBe(CAP);
    // A new host and a new family are each a new login too.
    await expectCode(report({ host: 'other' }), 'ACCOUNT_LOGIN_LIMIT_REACHED');
    await expectCode(report({ family: 'codex' }), 'ACCOUNT_LOGIN_LIMIT_REACHED');
    expect(await count()).toBe(CAP);
  });

  it('setAccountOwner refuses a new distinct login at the cap and writes nothing', async () => {
    await fill(CAP);
    await expectCode(setOwner(), 'ACCOUNT_LOGIN_LIMIT_REACHED');
    expect(await count()).toBe(CAP);
  });

  it('the refusal names the cap', async () => {
    await fill(CAP);
    await expect(report()).rejects.toThrow('An App holds at most 200 account logins.');
  });

  it('at 199 a create is admitted and the App is then full', async () => {
    await fill(CAP - 1);
    await report();
    expect(await count()).toBe(CAP);
    await expectCode(setOwner({ label: 'one-more' }), 'ACCOUNT_LOGIN_LIMIT_REACHED');
  });

  it('another App is not counted against this one', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    await fill(CAP, other.id);
    await report();
    expect(await count()).toBe(1);
  });
});

describe('#6688 the cap never refuses an update of a login that exists', () => {
  it('at 200 a report of an existing login that shortens its expiry still gets its 6-hour warning; an owner change succeeds', async () => {
    await fill(CAP - 1);
    await report();
    expect(await count()).toBe(CAP);
    const again = await report({ expiresAt: new Date(Date.now() + 5 * HOUR) });
    expect(again.loginExpiresAt).toBeInstanceOf(Date);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id, ...ID } });
    expect(row.warned6At).not.toBeNull(); // judged at once, as below the cap
    const owned = await setOwner();
    expect(owned.ownerUserId).toBe(admin.id);
    expect(await count()).toBe(CAP);
  });
});

describe('#6688 renewal at the cap', () => {
  it('a renewed login (expiry beyond 24 hours) at 200 clears both warnings', async () => {
    await fill(CAP - 1);
    await report({ expiresAt: new Date(Date.now() + 5 * HOUR) });
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id, ...ID } })).warned6At).not.toBeNull();
    await report({ expiresAt: new Date(Date.now() + 24 * 7 * HOUR) });
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id, ...ID } });
    expect(row.warned24At).toBeNull();
    expect(row.warned6At).toBeNull();
    expect(await count()).toBe(CAP);
  });
});

describe('#6688 two creates at 199 admit exactly one', () => {
  it('two concurrent reports of different logins: one is stored, one refused', async () => {
    await fill(CAP - 1);
    const results = await Promise.allSettled([report({ label: 'race-a' }), report({ label: 'race-b' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(failed).toHaveLength(1);
    expect((failed[0]!.reason as GraphQLError).extensions?.code).toBe('ACCOUNT_LOGIN_LIMIT_REACHED');
    expect(await count()).toBe(CAP);
  });

  it('two concurrent reports of the SAME new login at 199 both succeed: the second is an update, not a create', async () => {
    await fill(CAP - 1);
    const results = await Promise.allSettled([report({ label: 'same' }), report({ label: 'same' })]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await count()).toBe(CAP);
  });

  it('a report and an owner write racing at 199 admit one', async () => {
    await fill(CAP - 1);
    const results = await Promise.allSettled([report({ label: 'race-a' }), setOwner({ label: 'race-b' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect((failed[0]!.reason as GraphQLError).extensions?.code).toBe('ACCOUNT_LOGIN_LIMIT_REACHED');
    expect(await count()).toBe(CAP);
  });
});

describe('#6688 removeAccountLogin', () => {
  it('a manager removes a login at the cap, then a new one is accepted', async () => {
    await fill(CAP);
    await expectCode(report(), 'ACCOUNT_LOGIN_LIMIT_REACHED');
    const gone = await remove({ label: 'fill-007', host: 'h', family: 'claude' });
    expect(gone.label).toBe('fill-007');
    expect(await count()).toBe(CAP - 1);
    await report();
    expect(await count()).toBe(CAP);
  });

  it('a missing login is ACCOUNT_LOGIN_NOT_FOUND', async () => {
    await expectCode(remove(), 'ACCOUNT_LOGIN_NOT_FOUND');
  });

  it('removes only the named row: label, host and family are each part of the key', async () => {
    await report();
    await report({ host: 'orca2' });
    await report({ family: 'codex' });
    await remove();
    const left = await db.accountLogin.findMany({ where: { appId: app.id }, select: { host: true, family: true } });
    expect(left).toHaveLength(2);
    expect(left).not.toContainEqual({ host: 'orca1', family: 'claude' });
  });

  it('a participant who does not manage the App cannot remove; a stranger gets APP_NOT_FOUND; a missing App too', async () => {
    await report();
    await expectCode(remove({}, ctx(member.id)), 'HOST_ASSIGNMENT_NOT_PERMITTED');
    await expectCode(remove({}, ctx(stranger.id)), 'APP_NOT_FOUND');
    await expectCode(remove({ appRef: generateId() }), 'APP_NOT_FOUND');
    expect(await count()).toBe(1);
  });

  it('a stranger gets APP_NOT_FOUND at the cap too, on removal and on both writes', async () => {
    await fill(CAP);
    await expectCode(remove({ label: 'fill-001', host: 'h' }, ctx(stranger.id)), 'APP_NOT_FOUND');
    await expectCode(report({}, ctx(stranger.id)), 'APP_NOT_FOUND');
    await expectCode(setOwner({}, ctx(stranger.id)), 'APP_NOT_FOUND');
  });

  it('a host key is refused, as on the other writes', async () => {
    await report();
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
    await joinHostForKey(db, key.id, 'orca1');
    await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
    const keyCtx = { db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] } as unknown as Context;
    await expectCode(remove({}, keyCtx), 'HOST_ASSIGNMENT_NOT_PERMITTED');
    expect(await count()).toBe(1);
  });
});

describe('#6688 accountLogins: the manager reads what is stored', () => {
  it('at 200 a manager lists a login they never saw, removes it with the values shown, and a new one is then accepted', async () => {
    await fill(CAP);
    const page = await list({ first: 200 });
    expect(page.items).toHaveLength(CAP);
    const seen = page.items[42];
    expect(Object.keys(seen).sort()).toEqual(['family', 'host', 'label', 'loginExpiresAt', 'ownerUserId', 'ownerWorkerId', 'warned24At', 'warned6At']);
    await remove({ label: seen.label, host: seen.host, family: seen.family });
    await report();
    expect(await count()).toBe(CAP);
  });

  it('pages walk all 200 in label, host, family order with no repeat and no gap', async () => {
    await fill(CAP);
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const p: any = await list({ first: 50, after });
      expect(p.items.length).toBeLessThanOrEqual(50);
      seen.push(...p.items.map((i: any) => `${i.label}|${i.host}|${i.family}`));
      after = p.nextCursor;
      pages++;
    } while (after && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toHaveLength(CAP);
    expect(new Set(seen).size).toBe(CAP);
    expect(seen).toEqual([...seen].sort());
    expect((await list({ first: 50 })).total).toBe(CAP);
  });

  it('orders by label, then host, then family', async () => {
    await report({ label: 'b' });
    await report({ label: 'a', host: 'z' });
    await report({ label: 'a', host: 'y', family: 'codex' });
    await report({ label: 'a', host: 'y' });
    const p = await list();
    expect(p.items.map((i: any) => `${i.label}|${i.host}|${i.family}`)).toEqual(['a|y|claude', 'a|y|codex', 'a|z|claude', 'b|orca1|claude']);
  });

  it('first is bounded: 0 is the cheap count, above 200 is clamped, default 20', async () => {
    await fill(CAP);
    expect((await list({ first: 0 })).items).toHaveLength(0);
    expect((await list({ first: 0 })).total).toBe(CAP);
    expect((await list({ first: 5000 })).items).toHaveLength(CAP);
    expect((await list()).items).toHaveLength(20);
  });

  it('a malformed cursor is BAD_USER_INPUT', async () => {
    await expectCode(list({ after: '!!not-a-cursor' }), 'BAD_USER_INPUT');
  });

  it('a participant who does not manage the App cannot list; a stranger and a missing App get APP_NOT_FOUND; a host key is refused', async () => {
    await report();
    await expectCode(list({}, ctx(member.id)), 'HOST_ASSIGNMENT_NOT_PERMITTED');
    await expectCode(list({}, ctx(stranger.id)), 'APP_NOT_FOUND');
    await expectCode(list({ appRef: generateId() }), 'APP_NOT_FOUND');
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'plain' }, select: { id: true } });
    const keyCtx = { db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] } as unknown as Context;
    await expectCode(list({}, keyCtx), 'HOST_ASSIGNMENT_NOT_PERMITTED');
  });

  it("lists only this App's logins", async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    await fill(3, other.id);
    await report();
    const p = await list();
    expect(p.total).toBe(1);
    expect(p.items).toHaveLength(1);
  });
});

describe('#6688 review folds: removal, locking, cursors', () => {
  it('removal stays inside its App: the same label, host and family in another App survives', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    await db.accountLogin.create({ data: { id: generateId(), appId: other.id, ...ID } });
    await report();
    await remove();
    expect(await count()).toBe(0);
    expect(await db.accountLogin.count({ where: { appId: other.id } })).toBe(1);
    // And in the other App only: this App has none to remove.
    await expectCode(remove(), 'ACCOUNT_LOGIN_NOT_FOUND');
  });

  it('a removal waits for the App lock another writer holds', async () => {
    await report();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAccountLogins(tx, app.id);
      locked();
      await hold;
    });
    await gotLock;
    let settled = false;
    const removal = remove().then((r: any) => { settled = true; return r; });
    await waitForLockWaiters(1); // the removal is queued on the lock
    expect(settled).toBe(false);
    release();
    await holder;
    expect((await removal).label).toBe(ID.label);
    expect(await count()).toBe(0);
  });

  it('a report or an owner change of a login that EXISTS waits for the App lock too (no unlocked fast path)', async () => {
    await report();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => { await lockAccountLogins(tx, app.id); locked(); await hold; });
    await gotLock;
    const state = { report: false, owner: false };
    const a = report({ expiresAt: new Date(Date.now() + 23 * HOUR) }).then(() => { state.report = true; });
    const b = setOwner().then(() => { state.owner = true; });
    await waitForLockWaiters(2); // both are queued on the lock
    expect(state).toEqual({ report: false, owner: false });
    release();
    await Promise.all([holder, a, b]);
    expect(state).toEqual({ report: true, owner: true });
  });

  it("the reproduced interleaving: an update of A waits, A is removed and B created, A resumes: 200 rows, A refused", async () => {
    await fill(CAP - 1);
    await report(); // A: the 200th login
    expect(await count()).toBe(CAP);
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => { locked = r; });
    // The winning writer: holds the App lock, removes A and creates B in one transaction, then commits.
    const winner = db.$transaction(async (tx) => {
      await lockAccountLogins(tx, app.id);
      locked();
      await hold;
      await tx.accountLogin.delete({ where: { appId_label_host_family: { appId: app.id, ...ID } } });
      await tx.accountLogin.create({ data: { id: generateId(), appId: app.id, label: 'replacement-b', host: 'h', family: 'claude' } });
    });
    await gotLock;
    // A's update starts while A exists (the old fast path would have passed it); it must queue on the lock.
    const resumed = report({ expiresAt: new Date(Date.now() + 23 * HOUR) }).then(() => 'stored', (e: GraphQLError) => e.extensions?.code);
    await waitForLockWaiters(1);
    release();
    await winner;
    expect(await resumed).toBe('ACCOUNT_LOGIN_LIMIT_REACHED'); // A no longer exists and B took the slot
    expect(await count()).toBe(CAP);
    expect(await db.accountLogin.count({ where: { appId: app.id, ...ID } })).toBe(0);
    expect(await db.accountLogin.count({ where: { appId: app.id, label: 'replacement-b' } })).toBe(1);
  });

  it('an empty, non-canonical or malformed cursor is BAD_USER_INPUT, never the first page or an internal error', async () => {
    await report();
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
    for (const bad of ['', '!!', 'AAAA', `${enc(['a', 'h', 'claude'])}=`, enc(['a\u0000', 'h', 'claude']), enc(['a', 'h', 'nope']), enc(['a', 'h']), enc(['\ud800', 'h', 'claude']), enc('x')]) {
      await expectCode(list({ after: bad }), 'BAD_USER_INPUT');
    }
  });

  it('a cursor with the right content but a non-canonical encoding (spare trailing bits) is refused', async () => {
    await report();
    const good = Buffer.from(JSON.stringify(['ab', 'h', 'claude']), 'utf8').toString('base64url');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const twin = [...alphabet].map((c) => good.slice(0, -1) + c)
      .find((c) => c !== good && Buffer.from(c, 'base64url').toString('utf8') === Buffer.from(good, 'base64url').toString('utf8'));
    expect(twin).toBeDefined();
    await list({ after: good });
    await expectCode(list({ after: twin }), 'BAD_USER_INPUT');
  });

  it('first: 1 walks repeated labels and hosts through every branch of the cursor, and survives a removal of the last row seen', async () => {
    for (const [label, host, family] of [['a', 'h1', 'claude'], ['a', 'h1', 'codex'], ['a', 'h2', 'claude'], ['b', 'h1', 'claude']]) {
      await report({ label, host, family });
    }
    const seen: string[] = [];
    let after: string | null = null;
    for (let n = 0; n < 6; n++) {
      const p: any = await list({ first: 1, after });
      seen.push(...p.items.map((i: any) => `${i.label}|${i.host}|${i.family}`));
      expect(p.hasMore).toBe(p.nextCursor !== null);
      if (seen.length === 2 && p.nextCursor) await remove({ label: 'a', host: 'h1', family: 'codex' }); // the page's last row
      after = p.nextCursor;
      if (!after) break;
    }
    expect(seen).toEqual(['a|h1|claude', 'a|h1|codex', 'a|h2|claude', 'b|h1|claude']);
  });

  it('first above 200 is clamped to 200 even when more are stored', async () => {
    await fill(250);
    const p = await list({ first: 5000 });
    expect(p.items).toHaveLength(200);
    expect(p.total).toBe(250);
    expect(p.hasMore).toBe(true);
    const zero = await list({ first: 0 });
    expect(zero.items).toHaveLength(0);
    expect(zero.total).toBe(250);
    expect(zero.hasMore).toBe(false); // count only: no page was asked for
  });
});
