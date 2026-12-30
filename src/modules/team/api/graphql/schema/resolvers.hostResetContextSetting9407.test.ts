/**
 * amalit-server#9407 (follow-up of #9333 / PR #9391): `setHostResetContext`, the one door that writes
 * `host_registrations.reset_context_enabled`, a host's opt-in to the context resets the platform asks for
 * (hrn:node:hadronmemory.com:specs:cor:agt:070:01, Proposed: "Off unless whoever manages the App turns it on ... A host key
 * never changes it").
 *
 * One pin per item of the gate (Xenophon's CHECKED comment on #9407): the shared App-manager gate (`host-command`, the act
 * `updateAgentTeamHost` and the host assignments ask), a refusal for a host key, another App's manager, a plain member and
 * a platform role with no right on that App, a one-statement write, "off" at the next issue and the next registration
 * refresh, and the audit event with its old and new value.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { MIN, code, ctx, setUpResetFixture, type ResetFixture } from '../../../test/contextResetFixture.js';
import { agentTeamHostMutations } from './resolvers.agentTeamHost.js';
import { lockStopFence } from '../../../lib/stopSignals/state.js';
import { testContext } from '../../../../core/test/testContext.js';
import { sweepLostHosts } from '../../../lib/agentTasks/hosts.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const H = agentTeamHostMutations as any;
let f: ResetFixture;
beforeEach(async () => {
  f = await setUpResetFixture();
});

const set = (input: Record<string, unknown>, c = ctx(f.manager.id)) => H.setHostResetContext({}, { input: { appRef: f.app.id, hostId: 'orca1', enabled: true, ...input } }, c);
const stored = async (hostId = 'orca1') =>
  (await db.hostRegistration.findUniqueOrThrow({ where: { appId_hostId: { appId: f.app.id, hostId } }, select: { resetContextEnabled: true, capabilities: true } }));
const updatedEvents = async () =>
  (await db.agentTeamEvent.findMany({ where: { appId: f.app.id, type: 'host.updated' }, orderBy: { id: 'asc' } })).map((e) => ({ actorUserId: e.actorUserId, ...(e.payload as Record<string, any>) }) as { actorUserId: string | null; hostId: string; changes: Record<string, { old: boolean; new: boolean }> });
/** A host registered with the capability declared and its opt-in OFF (the default). */
const registeredOff = async () => {
  await db.hostRegistration.deleteMany({});
  await f.register(f.orca1, { optedIn: false });
};

describe('#9407 a manager turns a host\'s reset opt-in on and off', () => {
  it('on, then off: the answer carries the host and the new value only, and the row follows', async () => {
    await registeredOff();
    expect((await stored()).resetContextEnabled).toBe(false);
    expect(await set({ enabled: true })).toEqual({ hostId: 'orca1', enabled: true });
    expect((await stored()).resetContextEnabled).toBe(true);
    expect(await set({ enabled: false })).toEqual({ hostId: 'orca1', enabled: false });
    expect((await stored()).resetContextEnabled).toBe(false);
  });

  it('on: the next registration refresh carries the capability, and the host is issued the reset', async () => {
    await registeredOff();
    await set({ enabled: true });
    const answer = (await f.register(f.orca1, { optedIn: false })) as { capabilities: string[]; capabilitiesNotAccepted: string[] };
    expect(answer.capabilities).toEqual(['worker.reset-context']);
    expect(answer.capabilitiesNotAccepted).toEqual([]);
    const t = await f.startedTask();
    await f.finish(t.id);
    expect(await db.contextReset.findFirstOrThrow({ where: { taskId: t.id } })).toMatchObject({ phase: 'requested', hostId: 'orca1' });
    expect(await db.hostOperation.count()).toBe(1);
  });

  it('off takes effect at the next issue, with the host still registered with the capability', async () => {
    expect((await stored()).capabilities).toEqual(['worker.reset-context']);
    expect((await stored()).resetContextEnabled).toBe(true);
    await set({ enabled: false });
    const t = await f.startedTask();
    await f.finish(t.id);
    expect(await db.contextReset.findFirstOrThrow({ where: { taskId: t.id } })).toMatchObject({ phase: 'failed', reason: 'HOST_UNSUPPORTED' });
    expect(await db.hostOperation.count()).toBe(0);
  });

  it('off takes effect at the next registration refresh: the capability is not accepted again', async () => {
    await set({ enabled: false });
    const answer = (await f.register(f.orca1, { optedIn: false })) as { capabilities: string[]; capabilitiesNotAccepted: string[] };
    expect(answer.capabilities).toEqual([]);
    expect(answer.capabilitiesNotAccepted).toEqual(['worker.reset-context']);
    expect((await stored()).capabilities).toEqual([]);
  });

  it('it changes one host: the App\'s other host keeps its own opt-in', async () => {
    const other = await f.hostKey('orca2');
    await f.register(other, { optedIn: false });
    await db.hostRegistration.updateMany({ where: { hostId: 'orca2' }, data: { resetContextEnabled: false } });
    await set({ hostId: 'orca2', enabled: true });
    expect((await stored('orca2')).resetContextEnabled).toBe(true);
    expect((await stored('orca1')).resetContextEnabled).toBe(true);
    await set({ hostId: 'orca2', enabled: false });
    expect((await stored('orca1')).resetContextEnabled).toBe(true);
  });
});

describe('#9407 who may turn it on: whoever manages the App, in its own right (host-command), as for updateAgentTeamHost', () => {
  beforeEach(async () => {
    await registeredOff();
  });
  const refused = async (c: Parameters<typeof set>[1]) => {
    expect(await code(set({ enabled: true }, c))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect((await stored()).resetContextEnabled).toBe(false);
    expect(await updatedEvents()).toEqual([]);
  };

  it('a host key is refused, even its own host\'s key with host:operate (a host never opts itself in)', async () => {
    await refused(f.keyCtx(f.orca1));
  });
  it('an App key that never held host:operate is refused', async () => {
    const raw = await db.appKey.create({ data: { id: generateId(), appId: f.app.id, keyHash: `k9407-${generateId()}`, keyPreview: 'abcd' }, select: { id: true } });
    await refused(f.keyCtx(raw));
  });
  it('a plain member of the App is refused', async () => {
    const member = await db.user.create({ data: { githubId: 9_407_001 + Math.floor(Math.random() * 1e6), githubUsername: `m9407-${generateId()}`, roles: ['READER'] }, select: { id: true } });
    await db.appMember.create({ data: { appId: f.app.id, userId: member.id, role: 'member' } });
    await refused(ctx(member.id));
  });
  it('the manager of ANOTHER App is refused with APP_NOT_FOUND: the other App is not told this one exists', async () => {
    const other = await db.organization.create({ data: { name: 'Other', urn: `other9407-${generateId()}.example` }, select: { id: true } });
    const boss = await db.user.create({ data: { githubId: 9_407_002 + Math.floor(Math.random() * 1e6), githubUsername: `o9407-${generateId()}`, roles: ['READER'] }, select: { id: true } });
    await db.orgMember.create({ data: { organizationId: other.id, userId: boss.id, role: 'ADMIN' } });
    const code1 = await code(set({ enabled: true }, ctx(boss.id)));
    expect(code1).toBe('APP_NOT_FOUND');
    expect((await stored()).resetContextEnabled).toBe(false);
  });
  it('a platform ADMIN with no membership of a USER-owned App is refused with APP_NOT_FOUND (the role gives no sight of it)', async () => {
    const owner = await db.user.create({ data: { githubId: 9_407_003 + Math.floor(Math.random() * 1e6), githubUsername: `u9407-${generateId()}`, roles: ['READER'] }, select: { id: true } });
    const admin = await db.user.create({ data: { githubId: 9_407_004 + Math.floor(Math.random() * 1e6), githubUsername: `a9407-${generateId()}`, roles: ['ADMIN'] }, select: { id: true } });
    const personal = await db.app.create({ data: { ownerUserId: owner.id, name: 'Mine', urn: `hrn:app:${generateId()}:mine` }, select: { id: true } });
    await db.agentTeamHost.create({ data: { id: generateId(), appId: personal.id, hostId: 'orca1', label: 'Mac' } });
    await db.hostRegistration.create({ data: { id: generateId(), appId: personal.id, hostId: 'orca1', label: 'Mac', pollIntervalSeconds: 600, refreshedAt: new Date() } });
    const c = testContext(db, { userId: admin.id, roles: ['ADMIN'] });
    // Not a participant of a person's own App, the role gives no sight of it: APP_NOT_FOUND, never a hint it exists.
    expect(await code(H.setHostResetContext({}, { input: { appRef: personal.id, hostId: 'orca1', enabled: true } }, c))).toBe('APP_NOT_FOUND');
    expect((await db.hostRegistration.findFirstOrThrow({ where: { appId: personal.id } })).resetContextEnabled).toBe(false);
  });
  it('the App\'s own manager is admitted (the control)', async () => {
    expect(await set({ enabled: true })).toEqual({ hostId: 'orca1', enabled: true });
  });
  it('a platform ADMIN with no membership on an ORGANIZATION\'s App is admitted (the role gives host-command there)', async () => {
    const admin = await db.user.create({ data: { githubId: 9_407_005 + Math.floor(Math.random() * 1e6), githubUsername: `p9407-${generateId()}`, roles: ['ADMIN'] }, select: { id: true } });
    const c = testContext(db, { userId: admin.id, roles: ['ADMIN'] });
    expect(await set({ enabled: true }, c)).toEqual({ hostId: 'orca1', enabled: true });
    expect((await stored()).resetContextEnabled).toBe(true);
  });
  it('a platform ADMIN who IS a member of a USER-owned App is refused: the act is host-command, which the role does not give there (host-remove, which it does, would admit them)', async () => {
    const owner = await db.user.create({ data: { githubId: 9_407_006 + Math.floor(Math.random() * 1e6), githubUsername: `w9407-${generateId()}`, roles: ['READER'] }, select: { id: true } });
    const admin = await db.user.create({ data: { githubId: 9_407_007 + Math.floor(Math.random() * 1e6), githubUsername: `x9407-${generateId()}`, roles: ['ADMIN'] }, select: { id: true } });
    const personal = await db.app.create({ data: { ownerUserId: owner.id, name: 'Mine2', urn: `hrn:app:${generateId()}:mine2` }, select: { id: true } });
    await db.appMember.create({ data: { appId: personal.id, userId: admin.id, role: 'member' } });
    await db.agentTeamHost.create({ data: { id: generateId(), appId: personal.id, hostId: 'orca1', label: 'Mac' } });
    await db.hostRegistration.create({ data: { id: generateId(), appId: personal.id, hostId: 'orca1', label: 'Mac', pollIntervalSeconds: 600, refreshedAt: new Date() } });
    const c = testContext(db, { userId: admin.id, roles: ['ADMIN'] });
    expect(await code(H.setHostResetContext({}, { input: { appRef: personal.id, hostId: 'orca1', enabled: true } }, c))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect((await db.hostRegistration.findFirstOrThrow({ where: { appId: personal.id } })).resetContextEnabled).toBe(false);
  });
  describe('a held worker, on an instruction, acts on its holder\'s right', () => {
    const live = { kind: 'LIVE_CHAT', ref: 'client-chat:turn-9509' };
    const asHeldWorker = (instruction: unknown) => {
      const c: Context = testContext(db, { userId: f.holder.id, roles: ['READER'], sessionId: f.session.id });
      return f.asWorker(f.kit, () => H.setHostResetContext({}, { input: { appRef: f.app.id, hostId: 'orca1', enabled: true }, instruction }, c));
    };
    it('a holder who does not manage the App: the worker is refused, with or without the instruction, and nothing is written', async () => {
      expect(await code(asHeldWorker(live))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
      expect(await code(asHeldWorker(undefined))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
      expect((await stored()).resetContextEnabled).toBe(false);
      expect(await updatedEvents()).toEqual([]);
    });
    it('a holder who manages the App: the worker is admitted on an instruction, and refused without one', async () => {
      await db.orgMember.create({ data: { organizationId: f.orgId, userId: f.holder.id, role: 'ADMIN' } });
      expect(await code(asHeldWorker(undefined))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
      expect(await asHeldWorker(live)).toEqual({ hostId: 'orca1', enabled: true });
      expect((await stored()).resetContextEnabled).toBe(true);
    });
  });
});

describe('#9407 a host that is not there', () => {
  it('an unknown host, a removed host and a joined host that never registered all answer HOST_NOT_FOUND and write nothing', async () => {
    expect(await code(set({ hostId: 'nope' }))).toBe('HOST_NOT_FOUND');
    await db.agentTeamHost.create({ data: { id: generateId(), appId: f.app.id, hostId: 'fresh', label: 'Fresh' } });
    expect(await code(set({ hostId: 'fresh' }))).toBe('HOST_NOT_FOUND');
    await db.agentTeamHost.update({ where: { appId_hostId: { appId: f.app.id, hostId: 'orca1' } }, data: { removedAt: new Date(), removedByUserId: f.manager.id } });
    expect(await code(set({ hostId: 'orca1', enabled: false }))).toBe('HOST_NOT_FOUND');
    expect((await stored()).resetContextEnabled).toBe(true);
    expect(await updatedEvents()).toEqual([]);
  });
  it('a bad host id or a missing boolean is the caller\'s own input error', async () => {
    expect(await code(set({ hostId: '../x' }))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
    expect(await code(set({ enabled: null }))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
    expect(await code(H.setHostResetContext({}, { input: undefined }, ctx(f.manager.id)))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
  });
});

describe('#9407 it is an audited act: who, when, the old and the new value', () => {
  it('a change appends host.updated with the one setting, its old and new value and the person; no label, no key', async () => {
    await registeredOff();
    await set({ enabled: true });
    await set({ enabled: false });
    const events = await updatedEvents();
    expect(events).toEqual([
      { actorUserId: f.manager.id, hostId: 'orca1', changes: { resetContextEnabled: { old: false, new: true } } },
      { actorUserId: f.manager.id, hostId: 'orca1', changes: { resetContextEnabled: { old: true, new: false } } },
    ]);
    const rows = await db.agentTeamEvent.findMany({ where: { appId: f.app.id, type: 'host.updated' }, select: { createdAt: true } });
    expect(rows.every((r) => Date.now() - r.createdAt.getTime() < 60_000)).toBe(true);
  });
  it('setting the value it already has changes nothing and records nothing', async () => {
    await registeredOff();
    expect(await set({ enabled: false })).toEqual({ hostId: 'orca1', enabled: false });
    expect(await updatedEvents()).toEqual([]);
  });
});

describe('#9407 the write is one statement: parallel changes leave a consistent trail', () => {
  it('twelve parallel on/off changes: the final row is the last event\'s new value, and each event\'s old is the one before\'s new', async () => {
    await registeredOff();
    await Promise.allSettled(Array.from({ length: 12 }, (_, i) => set({ enabled: i % 2 === 0 })));
    const events = await updatedEvents();
    // Not vacuous: an all-failed run would leave no events and pass the chain below with nothing in it.
    expect(events.length).toBeGreaterThan(0);
    const changes = events.map((e) => e.changes.resetContextEnabled as { old: boolean; new: boolean });
    changes.forEach((c, i) => expect(c.old).toBe(i === 0 ? false : changes[i - 1]!.new));
    expect((await stored()).resetContextEnabled).toBe(changes.length ? changes[changes.length - 1]!.new : false);
  });
});

describe('#9407 "off" is ordered with the issue decision: the App\'s stop fence is taken exclusive, as registerHost takes it', () => {
  it('a change waits for a task write that holds the fence shared, and goes through when it lets go', async () => {
    await registeredOff();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let holding!: () => void;
    const holdingP = new Promise<void>((r) => { holding = r; });
    const holder = db.$transaction(async (tx) => {
      await lockStopFence(tx, f.app.id, 'shared');
      holding();
      await held;
    }, { timeout: 30_000 });
    await holdingP;
    let settled = false;
    const change = set({ enabled: true }).then((r: unknown) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 600));
    expect(settled).toBe(false);
    release();
    await holder;
    expect(await change).toEqual({ hostId: 'orca1', enabled: true });
    expect((await stored()).resetContextEnabled).toBe(true);
  });
});

describe('#9407 the registration row is read under its own lock, so the event\'s old value is the one the write replaced', () => {
  // The stop fence is not held here (the other writer takes only the row), so this pins the row lock alone: the CTE's
  // `FOR UPDATE` makes the read of `was` wait for a writer that has not committed, and see what it committed. Without it
  // the read keeps the value from before the wait, the change reports "no change" and appends no event for a real one.
  it('a change that waits on another writer of the row records the value that writer left as its old value', async () => {
    expect((await stored()).resetContextEnabled).toBe(true);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let holding!: () => void;
    const holdingP = new Promise<void>((r) => { holding = r; });
    const writer = db.$transaction(async (tx) => {
      await tx.hostRegistration.updateMany({ where: { appId: f.app.id, hostId: 'orca1' }, data: { resetContextEnabled: false } });
      holding();
      await held;
    }, { timeout: 30_000 });
    await holdingP;
    let settled = false;
    const change = set({ enabled: true }).then((r: unknown) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 600));
    expect(settled).toBe(false);
    release();
    await writer;
    expect(await change).toEqual({ hostId: 'orca1', enabled: true });
    expect((await stored()).resetContextEnabled).toBe(true);
    expect(await updatedEvents()).toEqual([
      { actorUserId: f.manager.id, hostId: 'orca1', changes: { resetContextEnabled: { old: false, new: true } } },
    ]);
  });
});

describe('#9407 (Victor\'s FIT) removed and joined again starts OFF; a host that only lapsed keeps its setting', () => {
  it('removing the host clears the opt-in, so a machine that joins under the same id is never issued a reset nobody turned on for it', async () => {
    expect((await stored()).resetContextEnabled).toBe(true);
    await H.removeAgentTeamHost({}, { input: { appRef: f.app.id, hostId: 'orca1', force: true } }, ctx(f.manager.id));
    expect((await stored()).resetContextEnabled).toBe(false);
    await H.joinAgentTeamHost({}, { input: { appRef: f.app.id, hostId: 'orca1', label: 'New machine' } }, ctx(f.manager.id));
    expect((await stored()).resetContextEnabled).toBe(false);
  });
  it('a host that only lapsed (lost, not removed) keeps its opt-in', async () => {
    // The production path: the sweep's own `recordHostLost` stamps `lostAt` (a registration unseen for a day has lapsed), so a
    // future clear of the opt-in in that path turns this red; a hand-written `updateMany` on `lostAt` could not.
    await db.hostRegistration.updateMany({ where: { hostId: 'orca1' }, data: { refreshedAt: new Date(Date.now() - 24 * 60 * MIN) } });
    expect(await sweepLostHosts(db, new Date())).toBe(1);
    const row = await db.hostRegistration.findFirstOrThrow({ where: { hostId: 'orca1' }, select: { lostAt: true, resetContextEnabled: true } });
    expect(row.lostAt).not.toBeNull();
    expect(row.resetContextEnabled).toBe(true);
  });
});
