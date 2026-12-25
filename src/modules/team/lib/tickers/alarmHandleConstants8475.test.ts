/**
 * #8475: the saturation, stale-sweep and host-delivery alarm handles are named constants in `taskWakes.ts`, next to
 * `WAKE_BUDGET_ALARM_HANDLE` (#6571), with their values unchanged. A handle is what a woken worker's ALARM reason
 * carries, so a renamed value would change what clients read; these pins hold each value, and hold that the
 * subscribed-alarm path still emits it. The saturation chain wake's handle is pinned in
 * resolvers.saturationWakeRoles4777.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';
import * as taskWakes from '../../../proj/lib/agentTasks/taskWakes.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

/** Read through the namespace so the red run (on main, before the constants exist) fails on the value, not the import. */
const handles = taskWakes as unknown as Record<string, unknown>;

describe('#8475: the alarm handles are exported constants with their values unchanged', () => {
  it.each([
    ['SATURATION_ALARM_HANDLE', 'SATURATION'],
    ['SWEEP_ALARM_HANDLE', 'SWEEP'],
    ['HOST_DELIVERY_ALARM_HANDLE', 'HOSTDELIVERY'],
    ['WAKE_BUDGET_ALARM_HANDLE', 'WAKEBUDGET'],
  ])('%s is %s', (name, value) => {
    expect(handles[name]).toBe(value);
  });
});

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let manager: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let liam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'ah-org', urn: `ah-org-${suffix}.com` } });
  const mkUser = (n: number) => db.user.create({
    data: { id: generateId(), githubId: 8_475_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `ah-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
    select: { id: true },
  });
  manager = await mkUser(1);
  const holder = await mkUser(2);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  liam = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', heldByUserId: holder.id, heldAt: new Date() },
    select: { id: true },
  });
});

/** Liam subscribed to a ticker whose only reason is the given alarm kind, past its first tick. */
async function subscribe(eventType: string) {
  const ticker = await db.ticker.create({
    data: {
      id: generateId(), tickCode: 'tick.fixture', appId: app.id, ownerUserId: manager.id, name: `Alarms ${generateId().slice(-4)}`, slug: `alarms-${generateId().slice(-5)}`,
      cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3600_000), reasons: [`alarm:${eventType}`], enabled: true,
    },
  });
  await db.tickerSubscription.create({ data: { id: generateId(), tickerId: ticker.id, workerId: liam.id, createdBy: manager.id } });
}

describe('#8475: a subscribed worker\'s ALARM reason carries the same handle', () => {
  it.each([
    ['alarm.saturation', 'SATURATION'],
    ['alarm.stale-sweep', 'SWEEP'],
    ['alarm.host-delivery', 'HOSTDELIVERY'],
  ])('%s wakes the subscriber with handle %s', async (eventType, value) => {
    await subscribe(eventType);
    const alarm = await db.agentTeamEvent.create({
      data: { appId: app.id, type: eventType, severity: 'alarm', chain: [], payload: { hostId: 'orca1' } },
      select: { id: true },
    });
    // A saturation or host-delivery alarm wakes a subscriber only while its episode is open (taskWakes.ts, the
    // subscribed scan). The saturation alarm's chain is empty, so its chain wake (pendingTaskWakes) wakes nobody here.
    if (eventType === 'alarm.saturation') {
      await db.saturationEpisode.create({ data: { appId: app.id, family: 'claude', tier: 'mid', role: 'server-engineer', eventId: alarm.id, openedAt: new Date() } });
    }
    if (eventType === 'alarm.host-delivery') {
      await db.hostDeliveryEpisode.create({ data: { appId: app.id, hostId: 'orca1', eventId: alarm.id, openedAt: new Date() } });
    }
    const page = await computeDueWakes({ ctx: ctx(manager.id), app, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, now: new Date() });
    const reasons = (page.wakes.find((w) => w.workerId === liam.id)?.wake.reasons ?? []) as Array<{ kind: string; event?: string; eventId?: string; handle?: string }>;
    expect(reasons.filter((r) => r.kind === 'TASK' && r.event === 'ALARM')).toEqual([
      expect.objectContaining({ eventId: alarm.id, handle: value }),
    ]);
  });
});
