/**
 * #6311 — a task or assignment event code as a ticker reason, WRITE and READ half (delivery is
 * src/modules/team/lib/tickers/eventTickerReasons6311.test.ts). The grammar is `task:<type>` / `assignment:<type>` over
 * TASK_EVENT_TYPES and ASSIGNMENT_EVENT_TYPES; the codes sit in their own `event_reasons` column (the previous image maps
 * every `reasons` value onto the closed TickerReason enum), beside two filters: a task tag and an assignee role.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { teamChatMutations } from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';
import { mcpTickerInput } from '../../../mcp/tickerTools.js';
import { ASSIGNMENT_EVENT_TYPES, PASSIVE_EVENT_TYPES, TASK_EVENT_TYPES } from '../../../../proj/lib/agentTasks/events.js';
import { EVENT_REASONS } from '../../../lib/tickers/eventReasons.js';


const M = resolvers.Mutation as any;
const F = resolvers as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectBadInput(p: Promise<unknown>, text?: RegExp) {
  try {
    await p;
    expect.fail('expected BAD_USER_INPUT');
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    if (text) expect((e as GraphQLError).message).toMatch(text);
  }
}

let org: { id: string; urn: string };
let admin: { id: string };
let teamAgent: { id: string };
let app: { id: string };
let post: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'ev-org', urn: `ev-org-${suffix}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 6_311_000 + Math.floor(Math.random() * 100_000), githubUsername: `ev-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  post = vi.spyOn(teamChatMutations, 'createTeamChatMessage').mockResolvedValue({} as never);
});
afterEach(() => post.mockRestore());

const createTicker = (input: Record<string, unknown> = {}) =>
  M.createTicker({}, { appRef: app.id, input: { name: `T ${generateId().slice(-5)}`, cadenceSeconds: 600, ...input } }, ctx(admin.id));
const updateTicker = (id: string, input: Record<string, unknown>) => M.updateTicker({}, { ref: id, input }, ctx(admin.id));
const row = (id: string) => db.ticker.findUniqueOrThrow({ where: { id } });

describe('the grammar', () => {
  it('names every task and assignment event type, read from those constants, in canonical order', () => {
    expect(EVENT_REASONS).toHaveLength(TASK_EVENT_TYPES.length + ASSIGNMENT_EVENT_TYPES.length);
    expect(EVENT_REASONS).toContain('task:finished');
    expect(EVENT_REASONS).toContain('task:waiting.set');
    expect(EVENT_REASONS).toContain('assignment:matched');
    expect(EVENT_REASONS.indexOf('task:created')).toBeLessThan(EVENT_REASONS.indexOf('assignment:queued'));
  });

  it('refuses team.dark, an alarm kind, a review or question type, a bare type and a wrong case', async () => {
    for (const bad of ['alarm:team.dark', 'task:team.dark', 'alarm:stall.no-progress', 'review:verdict', 'question:answered', 'task.finished', 'Task:finished', 'task:nope', '']) {
      await expectBadInput(createTicker({ eventReasons: [bad] }), /eventReasons/);
    }
    expect(await db.ticker.count()).toBe(0);
  });

  it('accepts a passive task type (task:edited) like any other', async () => {
    expect(PASSIVE_EVENT_TYPES).toContain('task.edited');
    const t = await createTicker({ eventReasons: ['task:edited'] });
    expect((await row(t.id)).eventReasons).toEqual(['task:edited']);
  });
});

describe('create, read and update', () => {
  it('an event-only ticker stores no reasons, reads back its codes, and does not also read the channel', async () => {
    const t = await createTicker({ eventReasons: ['assignment:matched', 'task:finished', 'task:finished'], eventTag: ' x ', eventAssigneeRole: 'Reviewer' });
    const r = await row(t.id);
    expect(r.reasons).toEqual([]);
    expect(r.eventReasons).toEqual(['task:finished', 'assignment:matched']);
    expect(r.eventTag).toBe('x');
    expect(r.eventAssigneeRole).toBe('Reviewer');
    expect(r.eventSince).toBeInstanceOf(Date);
    expect(F.Ticker.eventReasons(r)).toEqual(['task:finished', 'assignment:matched']);
    expect(F.Ticker.reasons(r)).toEqual([]);
    expect(F.Ticker.alarmReasons(r)).toEqual([]);
  });

  it('a ticker with no event reasons is unchanged: the default reason, no codes, no filters, no window', async () => {
    const t = await row((await createTicker()).id);
    expect(t.reasons).toEqual(['read-team-channel']);
    expect(t.eventReasons).toEqual([]);
    expect([t.eventTag, t.eventAssigneeRole, t.eventSince]).toEqual([null, null, null]);
  });

  it('event codes combine with the closed reasons and alarm kinds', async () => {
    const t = await createTicker({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:stall.no-progress'], eventReasons: ['task:started'] });
    const r = await row(t.id);
    expect(r.reasons).toEqual(['every-tick', 'alarm:stall.no-progress']);
    expect(r.eventReasons).toEqual(['task:started']);
  });

  it('a filter without a code is refused, on create and on update', async () => {
    await expectBadInput(createTicker({ eventTag: 'x' }), /at least one event reason/);
    const t = await createTicker({ eventReasons: ['task:finished'], eventTag: 'x' });
    await expectBadInput(updateTicker(t.id, { eventReasons: [] }), /at least one event reason/);
    expect((await row(t.id)).eventReasons).toEqual(['task:finished']);
  });

  it('refuses an empty or over-long filter value', async () => {
    await expectBadInput(createTicker({ eventReasons: ['task:finished'], eventTag: '   ' }), /eventTag/);
    await expectBadInput(createTicker({ eventReasons: ['task:finished'], eventAssigneeRole: 'r'.repeat(65) }), /eventAssigneeRole/);
  });

  it('on update an absent field is unchanged, an empty list removes the codes, and clear* removes a filter', async () => {
    const t = await createTicker({ eventReasons: ['task:finished'], eventTag: 'x', eventAssigneeRole: 'qa' });
    await updateTicker(t.id, { name: 'Renamed' });
    expect(await row(t.id)).toMatchObject({ eventReasons: ['task:finished'], eventTag: 'x', eventAssigneeRole: 'qa' });
    await expectBadInput(updateTicker(t.id, { eventTag: 'y', clearEventTag: true }), /not both/);
    await updateTicker(t.id, { clearEventTag: true, eventAssigneeRole: 'reviewer' });
    expect(await row(t.id)).toMatchObject({ eventTag: null, eventAssigneeRole: 'reviewer' });
    await updateTicker(t.id, { clearEventAssigneeRole: true, eventReasons: [], reasons: ['EVERY_TICK'] });
    expect(await row(t.id)).toMatchObject({ eventReasons: [], eventTag: null, eventAssigneeRole: null, reasons: ['every-tick'] });
  });

  it('dropping only the role filter, or only the tag filter, of two moves the window up', async () => {
    const t = await createTicker({ eventReasons: ['task:finished'], eventTag: 'x', eventAssigneeRole: 'qa' });
    const old = new Date(Date.now() - 3600_000);
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { clearEventAssigneeRole: true });
    expect(await row(t.id)).toMatchObject({ eventTag: 'x', eventAssigneeRole: null });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { clearEventTag: true });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
  });

  it('an update that would leave the ticker with no reason at all is refused and writes nothing', async () => {
    const t = await createTicker({ eventReasons: ['task:finished'] });
    await expectBadInput(updateTicker(t.id, { eventReasons: [] }), /at least one reason/);
    expect((await row(t.id)).eventReasons).toEqual(['task:finished']);
  });

  it('the start of the event window moves up only when the codes or the filters widen', async () => {
    const t = await createTicker({ eventReasons: ['task:finished'], eventTag: 'x' });
    const old = new Date(Date.now() - 3600_000);
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { name: 'Renamed', eventTag: 'x' });
    expect((await row(t.id)).eventSince).toEqual(old);
    // A different value admits events the old one never matched, so it moves the window.
    await updateTicker(t.id, { eventTag: 'y' });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { eventAssigneeRole: 'qa' });
    expect((await row(t.id)).eventSince).toEqual(old); // a filter ADDED narrows
    await updateTicker(t.id, { eventAssigneeRole: 'QA' });
    expect((await row(t.id)).eventSince).toEqual(old); // the same role in another case is no change
    await updateTicker(t.id, { eventAssigneeRole: 'reviewer' });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { eventReasons: [], clearEventTag: true, clearEventAssigneeRole: true, reasons: ['EVERY_TICK'] });
    expect((await row(t.id)).eventSince).toEqual(old);
    await updateTicker(t.id, { eventReasons: ['task:finished', 'task:edited'] });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old, eventTag: 'y' } });
    await updateTicker(t.id, { clearEventTag: true });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
  });
});

/** A READER user with a githubId derived from `n` alone (#6735): users made in one test can never share one. */
const mkTestUser = (n: number) =>
  db.user.create({ data: { id: generateId(), githubId: 6_311_500 + n + Math.floor(Math.random() * 1000), githubUsername: `w-${n}-${generateId().slice(-6)}`, roles: ['READER'] }, select: { id: true, githubId: true } });

describe('test users never collide on githubId (#6735)', () => {
  it('two users made while Math.random draws one lower the second time still differ', async () => {
    // The old draw was 6_311_500 + n + floor(random * 1000): 0.001 then 0 gave users 1 and 2 the same value.
    const draws = vi.spyOn(Math, 'random').mockReturnValueOnce(0.001).mockReturnValue(0);
    try {
      const [a, b] = [await mkTestUser(1), await mkTestUser(2)];
      expect(a.githubId).not.toBe(b.githubId);
    } finally {
      draws.mockRestore();
    }
  });

  it('no githubId in this file is drawn from Math.random', () => {
    const source = readFileSync(new URL(import.meta.url), 'utf8');
    expect(source.match(/githubId: [^}]*Math\.random/g) ?? []).toEqual([]);
  });
});

describe('adding an event code is a wider edit (cor:agt:080:20)', () => {
  it('a non-manager owner cannot add a code, or drop a filter, on a ticker another holder\'s worker is subscribed to', async () => {
    const [owner, other] = [await mkTestUser(1), await mkTestUser(2)];
    await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'member' } });
    await db.appMember.create({ data: { appId: app.id, userId: other.id, role: 'member' } });
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: teamAgent.id, name: 'Liam', slug: 'liam', heldByUserId: other.id, heldAt: new Date() },
    });
    const t = await M.createTicker({}, { appRef: app.id, input: { name: 'Shared', cadenceSeconds: 600, eventReasons: ['task:finished'], eventTag: 'x' } }, ctx(owner.id));
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: t.id, workerId: worker.id, createdBy: other.id } });
    const asOwner = (input: Record<string, unknown>) => M.updateTicker({}, { ref: t.id, input }, ctx(owner.id));
    await expect(asOwner({ eventReasons: ['task:finished', 'task:edited'] })).rejects.toMatchObject({ extensions: { code: 'TICKER_CADENCE_NEEDS_CONSENT' } });
    await expect(asOwner({ clearEventTag: true })).rejects.toMatchObject({ extensions: { code: 'TICKER_CADENCE_NEEDS_CONSENT' } });
    expect(await row(t.id)).toMatchObject({ eventReasons: ['task:finished'], eventTag: 'x' });
    // Narrowing is not wider, and a manager passes the wider edit.
    await expect(asOwner({ eventTag: 'y' })).rejects.toMatchObject({ extensions: { code: 'TICKER_CADENCE_NEEDS_CONSENT' } });
    await expect(asOwner({ eventAssigneeRole: 'qa' })).resolves.toBeTruthy(); // a filter ADDED is a narrowing
    await expect(asOwner({ eventAssigneeRole: 'QA' })).resolves.toBeTruthy(); // same role, another case: no change
    await expect(asOwner({ eventAssigneeRole: 'reviewer' })).rejects.toMatchObject({ extensions: { code: 'TICKER_CADENCE_NEEDS_CONSENT' } });
    expect(await row(t.id)).toMatchObject({ eventTag: 'x', eventAssigneeRole: 'QA' });
    await expect(updateTicker(t.id, { eventReasons: ['task:edited'] })).resolves.toBeTruthy();
  });
});

describe('the opt-out read (cor:agt:080:20, Built line)', () => {
  it('WorkerWakeSettings.optOuts lists the worker\'s live opt-outs and nothing ended', async () => {
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: teamAgent.id, name: 'Liam', slug: 'liam' },
    });
    const a = await createTicker({ name: 'A' });
    const b = await createTicker({ name: 'B' });
    const gone = await createTicker({ name: 'C' });
    const mk = (tickerId: string, extra: Record<string, unknown> = {}) =>
      db.workerTickerExclusion.create({ data: { id: generateId(), tickerId, workerId: worker.id, createdBy: admin.id, ...extra } });
    const ea = await mk(a.id);
    await mk(b.id, { endedAt: new Date(), endedReason: 'RESUBSCRIBED' });
    await mk(gone.id);
    await db.ticker.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const settings = await (resolvers.Query as any).workerWakeSettings({}, { workerRef: worker.id }, ctx(admin.id));
    const outs = await F.WorkerWakeSettings.optOuts(settings, {}, ctx(admin.id));
    expect(outs.map((e: { id: string }) => e.id)).toEqual([ea.id]);
  });
});

describe('MCP parity', () => {
  it('the handlers hand eventReasons and the filters to the same resolvers (only channelIds is renamed)', () => {
    expect(mcpTickerInput({ name: 'T', eventReasons: ['task:finished'], eventTag: 'x', eventAssigneeRole: 'qa', channelIds: ['c1'] }))
      .toEqual({ name: 'T', eventReasons: ['task:finished'], eventTag: 'x', eventAssigneeRole: 'qa', channelRefs: ['c1'] });
  });

  it('hadron_ticker_create and _update declare the fields', () => {
    const src = readFileSync(new URL('../../../mcp/tickerTools.ts', import.meta.url), 'utf8');
    for (const shape of ['SHAPE_HADRON_TICKER_CREATE', 'SHAPE_HADRON_TICKER_UPDATE']) {
      const body = src.slice(src.indexOf(`const ${shape} = {`));
      const shapeText = body.slice(0, body.indexOf('\n};'));
      for (const f of ['eventReasons', 'eventTag', 'eventAssigneeRole']) expect(shapeText).toContain(f);
    }
  });
});
