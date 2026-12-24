/**
 * #6671 — `holdOne` drops an observation older than one quiet window before the DATABASE clock, read under the worker's
 * advisory lock (Ada's ruling A, team chat #204450; no migration, no durable watermark). An empty sweep leaves no ordering
 * fact, so a first observation delayed past the quiet window could otherwise start and extend an episode dated before the
 * sweep and raise a backdated alarm. Dara's sequence (PR #6526 local probe, issue comment 8044391306): the empty sweep at
 * minute 30, then holds at minutes 0, 2, ..., 14, run here against the real clock so the cutoff applies.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { recordCeilingHolds } from './wakeLimitAlarms.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

const MIN = 60_000;
const CEILING = 'alarm.wake-ceiling';

let appId: string;
let liamId: string;
let floorMs: number;
let quietMs: number;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  const holder = await db.user.create({
    data: { id: generateId(), githubId: 6_671_000 + Math.floor(Math.random() * 1000), githubUsername: `cc-${suffix}`, roles: ['READER'] },
    select: { id: true },
  });
  const org = await db.organization.create({ data: { id: generateId(), name: 'cc-org', urn: `cc-org-${suffix}.com` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  const liam = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', heldByUserId: holder.id, heldAt: new Date() },
    select: { id: true },
  });
  await db.app.update({ where: { id: app.id }, data: { wakeCeilingAlarmSeconds: 600 } });
  const a = await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { tickerMinCadenceSeconds: true } });
  appId = app.id;
  liamId = liam.id;
  floorMs = a.tickerMinCadenceSeconds * 1000;
  quietMs = 2 * floorMs;
});

const alarms = () => db.agentTeamEvent.findMany({ where: { appId, type: CEILING } });
const episodes = () => db.wakeCeilingEpisode.findMany({ where: { appId } });

describe('holdOne cutoff against the database clock (#6671)', () => {
  it("Dara's sequence: an empty sweep at the clock, then holds 30..16 minutes old, record nothing and raise no alarm", async () => {
    const now = Date.now();
    const at = (m: number) => new Date(now - 30 * MIN + m * MIN);
    await recordCeilingHolds(db, appId, [], at(30), floorMs);
    for (const m of [0, 2, 4, 6, 8, 10, 12, 14]) await recordCeilingHolds(db, appId, [liamId], at(m), floorMs);
    expect(await alarms()).toHaveLength(0);
    expect(await episodes()).toHaveLength(0);
  });

  it('the cutoff is one quiet window before the database clock: just inside records, just outside records nothing', async () => {
    const inside = new Date(Date.now() - quietMs + 30_000);
    await recordCeilingHolds(db, appId, [liamId], inside, floorMs);
    expect(await episodes()).toHaveLength(1);
    await cleanDbEpisodes();
    const outside = new Date(Date.now() - quietMs - 30_000);
    await recordCeilingHolds(db, appId, [liamId], outside, floorMs);
    expect(await episodes()).toHaveLength(0);
  });

  it('an observation inside the window still holds and raises as before', async () => {
    // Observations at and after the clock (never older than the cutoff) build a sustained run and raise exactly one alarm.
    const now = Date.now();
    for (const m of [0, 2, 4, 6, 8, 10, 12]) await recordCeilingHolds(db, appId, [liamId], new Date(now + m * MIN), floorMs);
    expect(await alarms()).toHaveLength(1);
    expect(await episodes()).toHaveLength(1);
  });

  it('judges the clock AFTER the worker lock is taken, not at transaction start', async () => {
    // A hold waits on the worker lock past its own cutoff: judged at the transaction's start it would pass; judged after
    // the lock it is dropped.
    const obs = new Date(Date.now() - quietMs + 1_500);
    let release!: () => void;
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + liamId}))`;
      locked();
      await gate;
    }, { timeout: 30_000 });
    await lockTaken;
    const hold = recordCeilingHolds(db, appId, [], obs, floorMs).then(() => recordCeilingHolds(db, appId, [liamId], obs, floorMs));
    await new Promise((r) => setTimeout(r, 3_000));
    release();
    await holder;
    await hold;
    expect(await episodes()).toHaveLength(0);
  });
});

async function cleanDbEpisodes() {
  await db.wakeCeilingEpisode.deleteMany({ where: { appId } });
}
