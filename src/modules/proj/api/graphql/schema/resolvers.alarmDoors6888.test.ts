/**
 * hadron-server#6888 (slice 24 of #6864): the doors of `resolvers.agentTaskAlarms.ts` reach `team` through `proj`'s
 * slot `alarmDoors` (`src/modules/proj/needs.ts`) and import none of `team`'s files.
 *
 * Each test wraps the record the setup filled the slot with (`team`'s own functions) in a recorder, under `team`'s
 * name as the composition does, and puts the setup's filler back afterwards. What the pins hold:
 *
 * - **the host-lapse lock keeps its place.** A write of the lapse count or of the report timeout takes the App's
 *   host-lapse lock exclusive, inside the write transaction, after the App's authority anchors and before the schedule
 *   row is read or written; a write of neither does not ask for it;
 * - **an availability write still cancels a live context reset**, inside its transaction, and while a stop lease is
 *   outstanding it hands the worker to the hold and writes no record of its own;
 * - **the health view is the slot's answer**, read on the client of the gated read.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { projNeeds, type AlarmDoors } from '../../../needs.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

/** Every member of the slot's record: a member added to `AlarmDoors` fails to compile here until it is listed. */
const MEMBERS: Record<keyof AlarmDoors, true> = { lockAppHostLapse: true, cancelLiveReset: true, holdForStopLease: true, teamHealthView: true };

type Held = { advisory: number; scheduleRowLocked: boolean };
type Call = { member: keyof AlarmDoors; args: unknown[]; inTransaction: boolean; held?: Held };

/** What the backend behind `tx` holds now: how many advisory locks, and whether it has touched the schedule table. */
async function heldBy(tx: Prisma.TransactionClient): Promise<Held> {
  const rows = await tx.$queryRaw<{ kind: string; what: string | null }[]>`
    SELECT l.locktype AS kind, c.relname::text AS what
    FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = pg_backend_pid() AND l.granted AND l.locktype IN ('advisory', 'relation')`;
  return {
    advisory: rows.filter((r) => r.kind === 'advisory').length,
    scheduleRowLocked: rows.some((r) => r.kind === 'relation' && r.what === 'agent_task_stall_schedule'),
  };
}

let original: AlarmDoors;
let calls: Call[];
let restore: () => void = () => {};

/** Fill the slot with the setup's record, each member recording its call; `replace` swaps members. */
function wrapSlot(replace: Partial<AlarmDoors> = {}): void {
  const record: Record<string, unknown> = {};
  for (const member of Object.keys(MEMBERS) as (keyof AlarmDoors)[]) {
    const own = (replace[member] ?? original[member]) as (...a: unknown[]) => unknown;
    record[member] = async (...args: unknown[]) => {
      const client = args[0] as object;
      const call: Call = { member, args, inTransaction: !('$transaction' in client) };
      calls.push(call);
      if (member === 'lockAppHostLapse') call.held = await heldBy(client as Prisma.TransactionClient);
      return own(...args);
    };
  }
  const filled = Object.freeze(record) as unknown as AlarmDoors;
  projNeeds.provide('alarmDoors', 'team', async () => filled);
}

let appId: string;
let ownerId: string;
let memberId: string;
let workerId: string;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const availability = () => db.workerAvailability.findUnique({ where: { workerId } });
const hostLapseHeld = (tx: Prisma.TransactionClient) => tx.$queryRaw<{ mode: string }[]>`
  SELECT l.mode FROM pg_locks l,
       (SELECT hashtext(${'host-lapse:' + appId}) AS h) k
  WHERE l.pid = pg_backend_pid() AND l.granted AND l.locktype = 'advisory' AND l.objid = (k.h::bigint & 4294967295)::oid`;

beforeEach(async () => {
  await cleanDb(db);
  calls = [];
  const setupFiller = projNeeds.use('alarmDoors');
  original = await setupFiller();
  restore = () => projNeeds.provide('alarmDoors', 'team', setupFiller);
  const n = generateId().slice(-8).toLowerCase();
  const user = (h: string) => db.user.create({ data: { handle: `${h}-${n}`, roles: ['READER'] as never } }).then((u) => u.id);
  ownerId = await user('owner');
  memberId = await user('member');
  const org = await db.organization.create({ data: { name: 'Alarm doors', urn: `ad6888-${n}.test` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team Agent', urn: `${org.urn}:agent` }, select: { id: true } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  // hadron-internal#125: an owner of an org App is a live member of it
  await db.orgMember.create({ data: { organizationId: org.id, userId: ownerId, role: 'CONTRIBUTOR' } });
  await db.appMember.createMany({ data: [{ appId, userId: ownerId, role: 'owner' }, { appId, userId: memberId, role: 'member' }] });
  workerId = generateId();
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: workerId, appId, agentId: agent.id, name: 'Baloo', slug: 'baloo', role: 'reviewer', heldByUserId: memberId } });
});

afterEach(() => restore());

describe('#6888 the schedule write takes the host-lapse lock through the slot, at its place', () => {
  it.each([
    ['the lapse count', { hostLapseCheckIns: 4 }],
    ['the report timeout', { hostReportTimeoutMinutes: 30 }],
  ])('a write of %s: exclusive, in the write transaction, after the anchors, before the schedule row', async (_label, input) => {
    let modes: string[] = [];
    wrapSlot({
      lockAppHostLapse: async (tx, app, mode) => {
        await original.lockAppHostLapse(tx, app, mode);
        modes = (await hostLapseHeld(tx)).map((r) => r.mode);
      },
    });
    const view = await M.setAgentTaskStallSchedule({}, { appRef: appId, input }, ctx(ownerId));
    expect(view).toMatchObject({ appId, ...input });
    expect(calls.map((c) => c.member)).toEqual(['lockAppHostLapse']);
    const [call] = calls;
    expect(call!.args.slice(1)).toEqual([appId, 'exclusive']);
    expect(call!.inTransaction).toBe(true);
    // The authority anchors are advisory locks the write transaction already holds; the schedule row is untouched yet.
    expect(call!.held!.advisory).toBeGreaterThan(0);
    expect(call!.held!.scheduleRowLocked).toBe(false);
    // The slot's own function ran on that transaction: the lock it takes is held there, exclusive.
    expect(modes).toEqual(['ExclusiveLock']);
  });

  it('a write of neither does not ask for the lock', async () => {
    wrapSlot();
    await M.setAgentTaskStallSchedule({}, { appRef: appId, input: { sessionEndGraceMinutes: 20, relaunchAlarmMinutes: 90 } }, ctx(ownerId));
    expect(calls).toEqual([]);
  });

  it('a refused writer never reaches it', async () => {
    wrapSlot();
    await expect(M.setAgentTaskStallSchedule({}, { appRef: appId, input: { hostLapseCheckIns: 4 } }, ctx(memberId))).rejects.toMatchObject({
      extensions: { code: 'APP_MANAGER_REQUIRED' },
    });
    expect(calls).toEqual([]);
  });
});

describe('#6888 an availability write cancels a live context reset through the slot', () => {
  const unavailable = { worker: '', state: 'UNAVAILABLE', reason: 'OTHER' };

  it('with no lease outstanding the record is written, after the cancel, in one transaction', async () => {
    wrapSlot();
    const record = await M.setWorkerAvailability({}, { input: { ...unavailable, worker: workerId, appRef: appId } }, ctx(memberId));
    expect(record).toMatchObject({ workerId, state: 'unavailable', reason: 'other', setBy: 'holder' });
    expect(calls.map((c) => c.member)).toEqual(['cancelLiveReset']);
    expect(calls[0]!.inTransaction).toBe(true);
    expect(calls[0]!.args.slice(1, 3)).toEqual([workerId, 'CANCELLED_BY_CLEAR']);
    expect(calls[0]!.args[3]).toBeInstanceOf(Date);
  });

  it('while a stop lease is outstanding, making the worker available hands it to the hold and writes nothing', async () => {
    wrapSlot();
    await M.setWorkerAvailability({}, { input: { ...unavailable, worker: workerId, appRef: appId } }, ctx(memberId));
    const before = await availability();
    calls = [];
    const lease = { resetId: generateId(), leaseEnd: new Date(Date.now() + 600_000) };
    wrapSlot({ cancelLiveReset: async () => lease, holdForStopLease: async () => undefined });
    const record = await M.setWorkerAvailability({}, { input: { worker: workerId, appRef: appId, state: 'AVAILABLE' } }, ctx(memberId));
    expect(calls.map((c) => c.member)).toEqual(['cancelLiveReset', 'holdForStopLease']);
    const hold = calls[1]!;
    expect(hold.inTransaction).toBe(true);
    expect(hold.args[0]).toBe(calls[0]!.args[0]); // the same transaction as the cancel
    expect(hold.args.slice(1, 3)).toEqual([{ workerId, appId }, lease]);
    expect(hold.args[3]).toBe(calls[0]!.args[3]); // and the same clock
    expect(record).toMatchObject({ state: 'unavailable' });
    expect(await availability()).toEqual(before);
  });

  it('an until earlier than the lease end is moved to it', async () => {
    const lease = { resetId: generateId(), leaseEnd: new Date(Date.now() + 600_000) };
    wrapSlot({ cancelLiveReset: async () => lease });
    const record = await M.setWorkerAvailability(
      {}, { input: { ...unavailable, worker: workerId, appRef: appId, until: new Date(Date.now() + 60_000).toISOString() } }, ctx(memberId),
    );
    expect(calls.map((c) => c.member)).toEqual(['cancelLiveReset']);
    expect(record.until).toEqual(lease.leaseEnd);
  });
});

describe('#6888 the health view is the answer of the slot', () => {
  it('for whoever may read the roster, on the client of the gated read', async () => {
    const answer = { appId, dark: true, episodeStart: new Date('2026-12-20T01:00:00.000Z'), windowSeconds: 1800, workers: [], asOf: new Date('2026-12-20T01:01:00.000Z'), live: false };
    wrapSlot({ teamHealthView: async () => answer });
    expect(await Q.teamHealth({}, { appRef: appId }, ctx(memberId))).toBe(answer);
    expect(calls.map((c) => c.member)).toEqual(['teamHealthView']);
    expect(calls[0]!.args[1]).toMatchObject({ id: appId });
  });

  it('with the setup filler, the view is `team`\'s own', async () => {
    wrapSlot();
    expect(await Q.teamHealth({}, { appRef: appId }, ctx(memberId))).toMatchObject({ appId, dark: false, episodeStart: null, live: true });
    expect(calls.map((c) => c.member)).toEqual(['teamHealthView']);
  });

  it('a caller outside the App is refused before the slot is asked', async () => {
    wrapSlot();
    const outsider = (await db.user.create({ data: { handle: `out-${generateId().slice(-8).toLowerCase()}`, roles: ['READER'] as never } })).id;
    await expect(Q.teamHealth({}, { appRef: appId }, ctx(outsider))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect(calls).toEqual([]);
  });
});
