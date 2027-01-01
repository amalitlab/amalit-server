/**
 * cor:api:140:02 (revision 10; QAAQ A, QAAR A): `removeAppMember` on oneself, the App side of `detachMemoryFromApp` and `joinApp`
 * follow `updateApp`'s reach partition. A caller who cannot reach the named App gets the door's unknown-App answer, the same for a
 * live App of another organization, a deleted App, a live App of a deleted organization and a ref that names nothing, and it is
 * judged on the App before any anchor or lock. A caller who reaches the App keeps today's answers; for `joinApp`, an App that
 * admits the caller's self-join is reached by the joiner (a joinable App is still joined).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';

const M = resolvers.Mutation as any;

let me: string; // the caller: a member of their own organization's App, nothing in the other organization
let colleague: string;
let home: { id: string; urn: string };
let mine: { id: string }; // my personal memory
let homeApp: { id: string; urn: string };
let other: { id: string; urn: string };
let otherAgent: { id: string };

const asUser = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] } as unknown as Context);
const codeOf = (e: any) => e?.extensions?.code ?? e?.code;
/** The answer, with the ref the caller sent replaced, so a refusal that echoes the ref compares across refs. */
const answer = async (p: Promise<unknown>, ref: string) => p.then(
  () => ({ code: 'OK', message: '' }),
  (e: any) => ({ code: String(codeOf(e)), message: String(e?.message ?? e).split(ref).join('<ref>') }),
);

let seq = 0;
async function person(tag: string) {
  seq += 1;
  return (await db.user.create({ data: { id: generateId(), githubId: 220_000 + seq, githubUsername: `${tag}-${seq}`, handle: `${tag}-${generateId().slice(-6)}` } })).id;
}
async function orgApp(organizationId: string, urn: string, data: Record<string, unknown> = {}) {
  return db.app.create({ data: { id: generateId(), organizationId, name: 'app', urn, appAgents: { create: { agentId: otherAgent.id } }, ...data } as never });
}

/** Every App the caller cannot reach, by the ref the caller would send. */
async function unreachable(): Promise<Array<[string, string]>> {
  const live = await orgApp(other.id, `${other.urn}:live`);
  const deleted = await orgApp(other.id, `${other.urn}:deleted`, { deletedAt: new Date() });
  const gone = await db.organization.create({ data: { id: generateId(), name: 'gone-220', urn: `gone-220-${generateId().slice(-6)}.example`, deletedAt: new Date() } });
  const inGone = await orgApp(gone.id, `${gone.urn}:app`);
  return [
    ['a live App of another organization', live.id],
    ['a deleted App', deleted.id],
    ['a live App of a deleted organization', inGone.id],
    ['a ref that names no App', generateId()],
  ];
}

beforeEach(async () => {
  await cleanDb(db);
  home = await db.organization.create({ data: { id: generateId(), name: 'home-220', urn: `home-220-${generateId().slice(-6)}.example` } });
  other = await db.organization.create({ data: { id: generateId(), name: 'other-220', urn: `other-220-${generateId().slice(-6)}.example` } });
  me = await person('me');
  colleague = await person('colleague');
  await db.orgMember.create({ data: { organizationId: home.id, userId: me, role: 'READER' } });
  otherAgent = await db.agent.create({ data: { id: generateId(), organizationId: other.id, urn: `${other.urn}:agent`, name: 'agent' } });
  homeApp = await db.app.create({ data: { id: generateId(), organizationId: home.id, name: 'home', urn: `${home.urn}:app` } as never });
  await db.appMember.create({ data: { appId: homeApp.id, userId: me, role: 'member' } });
  await db.appMember.create({ data: { appId: homeApp.id, userId: colleague, role: 'member' } });
  mine = await db.memory.create({ data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:mine`, name: 'mine', class: 'personal', userId: me, visibility: null } as never });
});

describe('cor:api:140:02 r10: one answer for an App the caller cannot reach', () => {
  it('removeAppMember on oneself', async () => {
    const rows = await unreachable();
    const unknown = rows.at(-1)![1];
    const expected = await answer(M.removeAppMember(null, { appRef: unknown, userRef: me }, asUser(me)), unknown);
    const table = await Promise.all(rows.map(async ([what, ref]) => [what, await answer(M.removeAppMember(null, { appRef: ref, userRef: me }, asUser(me)), ref)] as const));
    console.log('removeAppMember (self):', JSON.stringify(table));
    expect(expected.code).not.toBe('OK');
    for (const [what, got] of table) expect({ what, ...got }).toEqual({ what, ...expected });
  });

  it('detachMemoryFromApp, my own memory, the App named by appRef', async () => {
    const rows = await unreachable();
    const unknown = rows.at(-1)![1];
    const expected = await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: unknown }, asUser(me)), unknown);
    const table = await Promise.all(rows.map(async ([what, ref]) => [what, await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: ref }, asUser(me)), ref)] as const));
    console.log('detachMemoryFromApp (App side):', JSON.stringify(table));
    expect(expected.code).not.toBe('OK');
    for (const [what, got] of table) expect({ what, ...got }).toEqual({ what, ...expected });
  });

  it('joinApp, an App that does not admit my self-join', async () => {
    const rows = await unreachable();
    const unknown = rows.at(-1)![1];
    const expected = await answer(M.joinApp(null, { appRef: unknown }, asUser(me)), unknown);
    const table = await Promise.all(rows.map(async ([what, ref]) => [what, await answer(M.joinApp(null, { appRef: ref }, asUser(me)), ref)] as const));
    console.log('joinApp:', JSON.stringify(table));
    expect(expected.code).toBe('AppNotFoundError');
    for (const [what, got] of table) expect({ what, ...got }).toEqual({ what, ...expected });
    expect(await db.appMember.count({ where: { userId: me, appId: { not: homeApp.id } } })).toBe(0);
  });

  it('joinApp: an uninstalled App the caller cannot reach answers as an unknown one', async () => {
    const uninstalled = await orgApp(other.id, `${other.urn}:uninstalled`, { uninstalledAt: new Date() });
    const unknown = generateId();
    expect(await answer(M.joinApp(null, { appRef: uninstalled.id }, asUser(me)), uninstalled.id))
      .toEqual(await answer(M.joinApp(null, { appRef: unknown }, asUser(me)), unknown));
  });
});

describe('detachMemoryFromApp by appRef: a memory linked in each App state', () => {
  const link = (appId: string, memoryId: string, attachedBy: string) => db.appMemoryLink.create({ data: { appId, memoryId, attachedBy } });

  it('a caller with no say over the link gets the unknown-App answer in every state, and the link stays', async () => {
    // An organization memory I read (READER of home) but neither own, administer nor attached.
    const theirs = await db.memory.create({ data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:theirs`, name: 'theirs', class: 'knowledge', visibility: 'ORGANIZATION' } as never });
    const rows = await unreachable();
    for (const [, ref] of rows.slice(0, 3)) await link(ref, theirs.id, colleague);
    const unknown = rows.at(-1)![1];
    const expected = await answer(M.detachMemoryFromApp(null, { memoryRef: theirs.id, appRef: unknown }, asUser(me)), unknown);
    expect(expected.code).not.toBe('OK');
    for (const [what, ref] of rows) {
      expect({ what, ...(await answer(M.detachMemoryFromApp(null, { memoryRef: theirs.id, appRef: ref }, asUser(me)), ref)) }).toEqual({ what, ...expected });
    }
    expect(await db.appMemoryLink.count({ where: { memoryId: theirs.id } })).toBe(3);
  });

  it('the memory\'s owner detaches a link in a live App they cannot reach; a deleted App and a deleted organization\'s App answer as an unknown one', async () => {
    const rows = await unreachable();
    for (const [, ref] of rows.slice(0, 3)) await link(ref, mine.id, colleague);
    const [[, live], [, deleted], [, inGone], [, unknown]] = rows;
    expect(await M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: live }, asUser(me))).toBe(true);
    const expected = await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: unknown }, asUser(me)), unknown);
    expect(expected.code).not.toBe('OK');
    expect(await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: deleted }, asUser(me)), deleted)).toEqual(expected);
    expect(await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: inGone }, asUser(me)), inGone)).toEqual(expected);
    expect(await db.appMemoryLink.count({ where: { memoryId: mine.id } })).toBe(2);
  });

  it('a deleted organization\'s App is refused before any anchor: the answer does not wait for its organization\'s anchor', async () => {
    const rows = await unreachable();
    const [, , [, inGone], [, unknown]] = rows;
    await link(inGone, mine.id, colleague);
    const gone = (await db.app.findUniqueOrThrow({ where: { id: inGone }, select: { organizationId: true } })).organizationId!;
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: gone }], 'exclusive');
      held();
      await new Promise<void>((r) => { release = r; });
    }, { timeout: 20_000 });
    await holding;
    try {
      const expected = await answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: unknown }, asUser(me)), unknown);
      const got = await Promise.race([
        answer(M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: inGone }, asUser(me)), inGone),
        new Promise<'waited'>((r) => setTimeout(() => r('waited'), 3_000)),
      ]);
      expect(got).toEqual(expected);
    } finally {
      release();
      await holder;
    }
  }, 20_000);
});

describe('joinApp: an App open to self-join that the caller could not join today', () => {
  const open = { maxMembers: 'unlimited', memberRoles: ['owner', 'member'], selfJoinRole: 'member' };
  it('an uninstalled open App and an open App of a deleted organization answer as an unknown one', async () => {
    await db.agent.update({ where: { id: otherAgent.id }, data: { installationPolicy: open as never } });
    const uninstalled = await orgApp(other.id, `${other.urn}:open-uninstalled`, { uninstalledAt: new Date() });
    const gone = await db.organization.create({ data: { id: generateId(), name: 'gone-open', urn: `gone-open-${generateId().slice(-6)}.example`, deletedAt: new Date() } });
    const inGone = await orgApp(gone.id, `${gone.urn}:open`);
    const unknown = generateId();
    const expected = await answer(M.joinApp(null, { appRef: unknown }, asUser(me)), unknown);
    expect(await answer(M.joinApp(null, { appRef: uninstalled.id }, asUser(me)), uninstalled.id)).toEqual(expected);
    expect(await answer(M.joinApp(null, { appRef: inGone.id }, asUser(me)), inGone.id)).toEqual(expected);
    expect(await db.appMember.count({ where: { userId: me, appId: { in: [uninstalled.id, inGone.id] } } })).toBe(0);
  });
});

describe('a caller who reaches the App keeps today\'s answers', () => {
  it('a member leaves their App', async () => {
    expect(await M.removeAppMember(null, { appRef: homeApp.id, userRef: me }, asUser(me))).toBe(true);
    expect(await db.appMember.findUnique({ where: { appId_userId: { appId: homeApp.id, userId: me } } })).toBeNull();
  });

  it('a caller who does not reach the App, removing someone else, keeps today\'s refusal (not covered by the ruling)', async () => {
    const live = await orgApp(other.id, `${other.urn}:others`);
    const member = await person('member');
    await db.appMember.create({ data: { appId: live.id, userId: member, role: 'member' } });
    await expect(M.removeAppMember(null, { appRef: live.id, userRef: member }, asUser(me)))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.appMember.count({ where: { appId: live.id, userId: member } })).toBe(1);
  });

  it('a member still may not remove another member', async () => {
    await expect(M.removeAppMember(null, { appRef: homeApp.id, userRef: colleague }, asUser(me)))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  it('a memory owner detaches their memory from an App they reach', async () => {
    await M.attachMemoryToApp(null, { memoryRef: mine.id, appRef: homeApp.id }, asUser(me));
    expect(await M.detachMemoryFromApp(null, { memoryRef: mine.id, appRef: homeApp.id }, asUser(me))).toBe(true);
    expect(await db.appMemoryLink.count({ where: { memoryId: mine.id } })).toBe(0);
  });

  it('a stranger joins an App that admits self-join', async () => {
    await db.agent.update({ where: { id: otherAgent.id }, data: { installationPolicy: { maxMembers: 'unlimited', memberRoles: ['owner', 'member'], selfJoinRole: 'member' } as never } });
    const open = await orgApp(other.id, `${other.urn}:open`);
    const r = await M.joinApp(null, { appRef: open.id }, asUser(me));
    expect(r.appMember).toMatchObject({ appId: open.id, userId: me, role: 'member' });
  });

  it('a manager of a closed App who is not a member still gets the self-join refusal', async () => {
    const admin = await person('admin');
    await db.orgMember.create({ data: { organizationId: other.id, userId: admin, role: 'ADMIN' } });
    const closed = await orgApp(other.id, `${other.urn}:closed`);
    await expect(M.joinApp(null, { appRef: closed.id }, asUser(admin)))
      .rejects.toMatchObject({ extensions: { code: 'SelfJoinNotAllowedError' } });
  });
});
