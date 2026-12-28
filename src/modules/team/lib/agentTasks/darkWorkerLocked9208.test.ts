/**
 * #9208 (hrn:node:hadronmemory.com:specs:cor:agt:100:06, Proposed) — the dark-worker alarm's third reason,
 * `terminal-locked`, worked out from the reports a host's sweep sends through `setHostWorkerTerminals`. The clock is
 * faked (Date only): each report is stored at the minute it names, and the evaluator is passed the same clock.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../../test/agentTeamHost.js';
import { countsAsLock, isCurrentReport, TERMINAL_LOCK_CURRENT_MS, TERMINAL_REASONS } from '../workerTerminal.js';
import { evaluateDarkWorkers, eventPayloadFor } from './darkWorker.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
let start: number;
const at = (minute: number) => new Date(start + minute * MIN);

let org: { id: string; urn: string };
let app: { id: string };
let manager: { id: string };
let kit: { id: string };
let key: { id: string };

const userCtx = (userId: string) => ({ db, userId, roles: ['READER'] }) as Context;
const keyCtx = () => ({ db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] }) as unknown as Context;

beforeEach(async () => {
  await cleanDb(db);
  start = Date.now();
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Locked', urn: `lock-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 92_000_000 + n, githubUsername: `lk-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, userCtx(manager.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  kit = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Kit', slug: 'kit', role: 'engineer', heldByUserId: manager.id },
    select: { id: true },
  });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, key.id, 'orca1');
  await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, userCtx(manager.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca One', pollIntervalSeconds: 60, workers: [{ worker: kit.id, family: 'claude' }] } }, keyCtx());
  await db.session.create({
    data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(0), updatedAt: at(0) },
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => vi.useRealTimers());

type Report = { status?: string; prompt?: string; reason?: string | null };
/** The sweep reports Kit at `minute`; by default, locked on the other-account dialog. */
async function report(minute: number, extra: Report = {}) {
  vi.setSystemTime(at(minute));
  const r = await M.setHostWorkerTerminals(
    {},
    { input: { appRef: app.id, reports: [{ worker: kit.id, status: 'locked', prompt: 'unknown', reason: 'account_mismatch', checkedAt: at(minute), ...extra }] } },
    keyCtx(),
  );
  expect(r.refused).toEqual([]);
}
const busy = { status: 'busy', prompt: 'not_empty', reason: null };

/** One evaluator pass at `minute`, with Kit's session alive at that moment. */
async function pass(minute: number) {
  vi.setSystemTime(at(minute));
  await db.session.updateMany({ where: { workerId: kit.id }, data: { updatedAt: at(minute) } });
  return evaluateDarkWorkers(db, at(minute));
}
const alarms = () => db.agentTeamEvent.findMany({ where: { subjectWorkerId: kit.id, type: 'alarm.dark-worker' } });
const since = async () => (await db.worker.findUniqueOrThrow({ where: { id: kit.id }, select: { terminalLockedSince: true } })).terminalLockedSince;

describe('#9208: a terminal locked past the window', () => {
  it('raises one alarm with the coded reason, and none on the next pass', async () => {
    await report(0);
    await report(20);
    expect(await pass(21)).toEqual([]); // the window (30 minutes) is not passed yet
    await report(31);
    expect(await pass(32)).toHaveLength(1);
    expect(await pass(33)).toEqual([]);
    const [alarm] = await alarms();
    expect(alarm.payload).toMatchObject({ reason: 'terminal-locked', terminalReason: 'account_mismatch', lockedSince: at(0).toISOString(), windowMinutes: 30 });
  });

  it('the evidence, coded reason included, is withheld from a reader who may not see the worker\'s internals', async () => {
    await report(0);
    await report(20);
    await report(31);
    await pass(32);
    const [alarm] = await alarms();
    expect(await eventPayloadFor(alarm, userCtx(manager.id))).toEqual(alarm.payload);
    const outsider = await db.user.create({ data: { id: generateId(), githubUsername: `lk-out-${start}`, roles: ['READER'] }, select: { id: true } });
    expect(await eventPayloadFor(alarm, userCtx(outsider.id))).toEqual({ reason: 'terminal-locked', windowMinutes: 30 });
  });

  it('a change from one counted lock to another keeps the time running: still one alarm', async () => {
    await report(0);
    await report(20, { reason: 'login_required' });
    await report(31, { reason: 'trust_folder' });
    expect(await since()).toEqual(at(0));
    expect(await pass(32)).toHaveLength(1);
    await report(46, { reason: 'permission_prompt' });
    expect(await pass(47)).toEqual([]);
    expect(await alarms()).toHaveLength(1);
  });

  it.each<[string, Report]>([
    ['a busy report', busy],
    ['a draft', { reason: 'unrecognized', prompt: 'not_empty' }],
  ])('%s in between restarts the time', async (_name, between) => {
    await report(0);
    await report(15, between);
    expect(await since()).toBeNull();
    await report(20);
    await report(40);
    expect(await pass(41)).toEqual([]);
    await report(51);
    expect(await pass(52)).toHaveLength(1);
  });

  it('a lock that cleared and came back is a new episode', async () => {
    await report(0);
    await report(20);
    await report(31);
    expect(await pass(32)).toHaveLength(1);
    await report(40, busy);
    expect(await pass(41)).toEqual([]);
    await report(45);
    await report(65);
    await report(76);
    expect(await pass(77)).toHaveLength(1);
  });

  it('a stale report raises none', async () => {
    await report(0);
    await report(20);
    await report(31);
    expect(await pass(62)).toEqual([]); // the last report is 31 minutes old
  });

  it('a sweep that stops cannot age one report past a short window', async () => {
    await db.app.update({ where: { id: app.id }, data: { deliveryDarkAlarmWindowSeconds: 300 } });
    await report(0);
    expect(await pass(20)).toEqual([]);
    await report(21); // and the same lock reported again, more than the window later, raises it
    expect(await pass(22)).toHaveLength(1);
  });

  it('a gap longer than a current report\'s age restarts the time', async () => {
    await report(0);
    await report(45);
    expect(await since()).toEqual(at(45));
    expect(await pass(46)).toEqual([]);
  });

  it('time before a pause ended is exempt, and a paused worker raises none', async () => {
    await db.workerWakeSettings.create({ data: { workerId: kit.id, pausedUntil: at(120) } });
    await report(0);
    await report(20);
    await report(31);
    expect(await pass(32)).toEqual([]);
  });

  it('a lock that began during a pause is measured from the pause\'s end', async () => {
    await db.workerWakeSettings.create({ data: { workerId: kit.id, pausedUntil: at(30) } });
    await report(0);
    await report(20);
    await report(35);
    expect(await pass(36)).toEqual([]);
    await report(55);
    await report(61);
    expect(await pass(62)).toHaveLength(1);
    expect((await alarms())[0].payload).toMatchObject({ lockedSince: at(30).toISOString() });
  });

  it('a worker already dark for another reason gets no second episode', async () => {
    await db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: manager.id, assigneeWorkerId: kit.id, assignedAt: at(-100) } });
    await db.session.updateMany({ where: { workerId: kit.id }, data: { startedAt: at(-100) } });
    expect(await pass(0)).toHaveLength(1);
    expect((await alarms())[0].payload).toMatchObject({ reason: 'overdue' });
    await report(1);
    await report(20);
    await report(32);
    expect(await pass(33)).toEqual([]);
    expect(await alarms()).toHaveLength(1);
  });

  it.each<[string, Report, number]>([
    ['unrecognized with prompt unknown', { reason: 'unrecognized', prompt: 'unknown' }, 1],
    ['unrecognized with prompt not_empty', { reason: 'unrecognized', prompt: 'not_empty' }, 0],
    ['unrecognized with prompt empty', { reason: 'unrecognized', prompt: 'empty' }, 0],
    ['menu_or_question', { reason: 'menu_or_question', prompt: 'menu' }, 1],
    ['a reason that does not count', { reason: 'rate_limited' }, 0],
    ['a counted reason sent with status dark', { status: 'dark', reason: 'account_mismatch' }, 0],
  ])('%s, past the window', async (_name, extra, raised) => {
    await report(0, extra);
    await report(20, extra);
    await report(31, extra);
    expect(await pass(32)).toHaveLength(raised);
  });
});

describe('#9208: a current report', () => {
  it('is one no older than the limit, the limit itself included', () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const aged = (ms: number) => ({ reportedAt: new Date(now.getTime() - ms).toISOString() });
    expect(TERMINAL_LOCK_CURRENT_MS).toBe(30 * MIN);
    expect(isCurrentReport(aged(TERMINAL_LOCK_CURRENT_MS), now)).toBe(true);
    expect(isCurrentReport(aged(TERMINAL_LOCK_CURRENT_MS + 1), now)).toBe(false);
  });
});

describe('#9208: the counted set', () => {
  it('is decided for every reason: a new one fails here until it is, and does not count until listed', () => {
    const counted = new Set(['account_mismatch', 'login_required', 'permission_prompt', 'trust_folder', 'menu_or_question', 'unrecognized']);
    const notCounted = new Set([
      'draft_held', 'plan_mode', 'rate_limited', 'model_at_capacity', 'token_budget_exhausted', 'guardrail_triggered', 'no_screen',
      'multiple_terminals', 'shed_staged_not_relaunched', 'no_turn_for_due_ticker', 'no_terminal', 'bare_shell', 'no_agent',
    ]);
    expect(TERMINAL_REASONS.filter((r) => !counted.has(r) && !notCounted.has(r))).toEqual([]);
    for (const reason of TERMINAL_REASONS) expect([reason, countsAsLock({ status: 'locked', prompt: 'unknown', reason })]).toEqual([reason, counted.has(reason)]);
    expect(countsAsLock({ status: 'locked', prompt: 'unknown', reason: 'a_reason_added_later' })).toBe(false);
  });
});
