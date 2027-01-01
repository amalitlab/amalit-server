/**
 * `detachMemoryFromApp`: a caller whose only authority is managing the App has a say over a link of that memory in that
 * App; with none, managing the App gives no authority, and the caller is answered as for a memory they cannot open
 * (cor:api:140:03), before any anchor is taken. A memory that is linked in the App detaches as before, and so do the owner,
 * organization-administrator and attacher arms. The same holds when the App is named by a `linkHandle`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { mintAppLinkHandle } from '../../../lib/appLinkHandle.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let mgr: string; // manages their own user-owned App, belongs to no organization
let reader: string; // org reader and manager of the org App
let attacher: string; // org reader, member of the org App
let mgrApp: { id: string };
let orgApp: { id: string };

const asUser = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] } as Context);
const detach = (c: Context, memoryRef: string, appRef: string) => M.detachMemoryFromApp(null, { memoryRef, appRef }, c);
const detachByHandle = (c: Context, memoryRef: string, linkHandle: string) => M.detachMemoryFromApp(null, { memoryRef, linkHandle }, c);
const attach = (c: Context, memoryRef: string, appRef: string) => M.attachMemoryToApp(null, { memoryRef, appRef }, c);
const codeOf = (e: any) => e?.extensions?.code ?? e?.code;
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: codeOf(e), message: String(e.message) }));
const links = (memoryId: string) => db.appMemoryLink.findMany({ where: { memoryId } });
const same = (r: { code: string; message: string } | null, ref: string) => r && { code: r.code, message: r.message.split(ref).join('<ref>') };

async function memory(data: Record<string, unknown>) {
  return db.memory.create({
    data: { id: generateId(), name: 'm', urn: `${org.urn}:m-${generateId().slice(-8)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...data } as never,
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'nolink221', graphName: 'base' });
  org = made.org;
  const person = async (n: number, h: string) =>
    (await db.user.create({ data: { id: generateId(), githubId: 221_000 + n, githubUsername: h, handle: `${h}-${generateId().slice(-6)}` } })).id;
  [mgr, reader, attacher] = [await person(1, 'mgr'), await person(2, 'reader'), await person(3, 'attacher')];
  for (const u of [reader, attacher]) await db.orgMember.create({ data: { organizationId: org.id, userId: u, role: 'READER' } });
  mgrApp = await db.app.create({ data: { id: generateId(), ownerUserId: mgr, name: 'MgrApp', urn: `mgr-${generateId().slice(-6)}:app` } as never });
  await db.appMember.create({ data: { appId: mgrApp.id, userId: mgr, role: 'owner' } });
  orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } as never });
  await db.appMember.create({ data: { appId: orgApp.id, userId: reader, role: 'owner' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: attacher, role: 'member' } });
});

describe('detachMemoryFromApp: a manager of the App, a memory with no link in it', () => {
  it('a live memory of another tenant, a deleted one, one in a deleted organization and an unknown ref answer alike', async () => {
    const live = await memory({});
    const deleted = await memory({ deletedAt: new Date() });
    const orgGone = await db.organization.create({ data: { id: generateId(), name: 'gone-221', urn: 'gone-221.example', deletedAt: new Date() } });
    const inGoneOrg = await db.memory.create({
      data: { id: generateId(), name: 'g', urn: `${orgGone.urn}:g`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgGone.id } as never,
    });
    const unknown = generateId();
    const answers = [
      same(await refusal(detach(asUser(mgr), live.id, mgrApp.id)), live.id),
      same(await refusal(detach(asUser(mgr), deleted.id, mgrApp.id)), deleted.id),
      same(await refusal(detach(asUser(mgr), inGoneOrg.id, mgrApp.id)), inGoneOrg.id),
      same(await refusal(detach(asUser(mgr), unknown, mgrApp.id)), unknown),
    ];
    expect(answers[0]).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    for (const a of answers) expect(a).toEqual(answers[0]);
  });

  it('a memory linked only in another App answers as an unknown one, and its link stays', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const unknown = generateId();
    const elsewhere = same(await refusal(detach(asUser(mgr), m.id, mgrApp.id)), m.id);
    expect(elsewhere).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(elsewhere).toEqual(same(await refusal(detach(asUser(mgr), unknown, mgrApp.id)), unknown));
    expect(await links(m.id)).toHaveLength(1);
  });

  /**
   * Holds the exclusive anchor on a memory until `release()`; `settled` resolves when the holder has committed. `pid` is the
   * holder's backend, for a probe that something waits behind it (#8671).
   */
  async function holdMemoryAnchor(memoryId: string) {
    let release!: () => void;
    let held!: (pid: number) => void;
    const gate = new Promise<void>((r) => { release = r; });
    const isHeld = new Promise<number>((r) => { held = r; });
    const settled = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'memory', id: memoryId }], 'exclusive');
      held(await backendPid(tx));
      await gate;
    }, { timeout: 20_000 });
    const pid = await isHeld;
    return { release, settled, pid };
  }

  /** Resolves 'waited' if `call` is still pending after `ms`, else what it resolved to. The timer never outlives the race. */
  async function raceTimer<T>(call: Promise<T>, ms: number): Promise<T | 'waited'> {
    let timer!: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([call, new Promise<'waited'>((r) => { timer = setTimeout(() => r('waited'), ms); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  it('takes no anchor on the memory: a held memory lock is not waited for', async () => {
    const live = await memory({});
    const holder = await holdMemoryAnchor(live.id);
    try {
      expect(await raceTimer(refusal(detach(asUser(mgr), live.id, mgrApp.id)), 3000)).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    } finally {
      holder.release();
      await holder.settled;
    }
  });

  it('positive control: an authorized detach of a linked memory does wait for the held lock, then completes', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const holder = await holdMemoryAnchor(m.id);
    const losing = detach(asUser(reader), m.id, orgApp.id);
    // Settled however the assertions go, so a failure below never leaves the detach dangling (#8671 item 2).
    const outcome = losing.then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    try {
      // #8671 item 1: the detach is BLOCKED on the holder's lock, read from the database (pg_blocking_pids), not inferred from a
      // timer: a slow detach cannot pass for a waiting one. Then a short race shows it has not finished while it waits.
      await waitForLockWaitersBlockedBy(db, holder.pid, 1, 3_000);
      expect(await raceTimer(outcome, 200)).toBe('waited');
      expect(await links(m.id)).toHaveLength(1);
    } finally {
      holder.release();
      await holder.settled;
    }
    expect(await outcome).toEqual({ value: true });
    expect(await links(m.id)).toEqual([]);
  });

  it('a manager who can read the memory in their own right is refused FORBIDDEN, and nothing is written', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const other = await memory({});
    expect(await refusal(detach(asUser(reader), other.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await links(m.id)).toHaveLength(1);
    expect(await links(other.id)).toEqual([]);
  });

  it('a memory linked in the App still detaches, whoever attached it, and a second detach is then refused', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    expect(await detach(asUser(reader), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toEqual([]);
    expect(await refusal(detach(asUser(reader), m.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('replaying a handle whose links are gone: the manager is answered as for a memory they cannot open, the owner succeeds', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const handle = mintAppLinkHandle(m.id, orgApp.id);
    expect(await detachByHandle(asUser(reader), m.id, handle)).toBe(true);
    expect(await links(m.id)).toEqual([]);
    expect(await refusal(detachByHandle(asUser(reader), m.id, handle))).toMatchObject({ code: 'FORBIDDEN' });
    const unreadable = await memory({ ownerUserId: attacher, organizationId: null, visibility: null, urn: `own-221h-${generateId().slice(-6)}:m` });
    const own = mintAppLinkHandle(unreadable.id, mgrApp.id);
    expect(await refusal(detachByHandle(asUser(mgr), unreadable.id, own))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await detachByHandle(asUser(attacher), unreadable.id, own)).toBe(true);
  });

  it('the link is re-read inside the transaction, through the transaction\'s own client, not the request\'s', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const outer = vi.spyOn(db.appMemoryLink, 'findFirst');
    try {
      expect(await detach(asUser(reader), m.id, orgApp.id)).toBe(true);
      // One read through the request's client (the check before any anchor); the re-check under the anchors goes through the
      // transaction's client, so it never shows here. The number is a pin on WHERE the re-check reads, not a budget: a change
      // to the count of outer reads is a decision to make and restate here, not a regression by itself (#8671 item 3).
      expect(outer).toHaveBeenCalledTimes(1);
    } finally {
      outer.mockRestore();
    }
  });

  it('the owner and an organization administrator still succeed on a memory with no link', async () => {
    const owned = await memory({ ownerUserId: attacher, organizationId: null, visibility: null, urn: `own-221-${generateId().slice(-6)}:m` });
    expect(await detach(asUser(attacher), owned.id, orgApp.id)).toBe(true);
    const admin = (await db.user.create({ data: { id: generateId(), githubId: 221_900, githubUsername: 'adm', handle: `adm-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
    const m = await memory({});
    expect(await detach(asUser(admin), m.id, orgApp.id)).toBe(true);
  });
});
