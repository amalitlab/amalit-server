/**
 * #7063 — a host's terminal reports are stored in a fixed number of statements, so a slow server still stores a whole
 * host's batch (cor:agt:070:01). Before, the store ran six statements per worker under Prisma's 5 s transaction default.
 */

import { afterEach, beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { Prisma, PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveTaskWorkerId, resolveTaskWorkerIds } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { storeWorkerTerminals } from '../../../../platform/lib/storeWorkerTerminals.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let other: { id: string; urn: string };
let key: { id: string };
let mine: { id: string; name: string; slug: string }[];
let foreign: { id: string; name: string; slug: string };
let registrationId: string;

/** Every SQL statement a client sends, for the count. */
const counting = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
counting.$on('query', (e) => { statements.push(e.query); });
afterAll(() => counting.$disconnect());
/**
 * Prisma reports a statement's event apart from its answer, so an event can arrive after the call has returned: wait for
 * the event of a statement sent last. Events arrive in the order of the statements (as in appUserMemoryClassesCost5267).
 */
let marks = 0;
const allReported = async () => {
  const mark = `SELECT ${++marks} AS "all_reported"`;
  await counting.$queryRawUnsafe(mark);
  await vi.waitFor(() => { if (!statements.includes(mark)) throw new Error('the last statement was not reported'); }, { timeout: 30_000, interval: 5 });
};
/** The statements `run` sends through `counting`, without Prisma's own check of an idle connection (a bare `SELECT 1`). */
const sentBy = async (run: () => Promise<unknown>): Promise<string[]> => {
  await allReported();
  statements = [];
  await run();
  await allReported();
  return statements.filter((s) => s !== 'SELECT 1' && !s.endsWith('AS "all_reported"'));
};

/** The shared client with `ms` added before every database call. */
const slowed = (ms: number) =>
  db.$extends({ query: { $allOperations: async ({ args, query }) => { await new Promise((r) => setTimeout(r, ms)); return query(args); } } });

const keyCtx = (client: unknown = db): Context =>
  ({ db: client, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] }) as unknown as Context;
const now = () => new Date();
const ago = (min: number) => new Date(Date.now() - min * 60_000);
const rep = (worker: string, extra: Record<string, unknown> = {}) => ({
  worker, status: 'idle', prompt: 'empty', reason: null, lastTurnAt: null, checkedAt: now(), ...extra,
});
const refusedRelaunch = { status: 'dark', reason: 'no_agent', repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE', attempt: 1 };
const send = (reports: unknown[], client: unknown = db) =>
  M.setHostWorkerTerminals({}, { input: { appRef: app.id, reports } }, keyCtx(client));
const row = (id: string) => db.worker.findUniqueOrThrow({ where: { id }, select: { terminal: true, updatedAt: true } });
const terminal = async (id: string) => (await row(id)).terminal as Record<string, unknown> | null;
const storedCount = () => db.worker.count({ where: { appId: app.id, terminal: { not: Prisma.DbNull } } });
const urnOf = (w: { slug: string }, a: { urn: string } = app) => `ama:worker:${a.urn}:${w.slug}`;
const openEpisode = (workerId: string) =>
  db.relaunchStuckEpisode.create({ data: { appId: app.id, workerId, repair: 'NO_SNAPSHOT', openedAt: ago(30) }, select: { id: true } });
const openEpisodes = () => db.relaunchStuckEpisode.count({ where: { endedAt: null } });

async function seed(workers: number) {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Batch', urn: `batch-${n}.example` }, select: { id: true, urn: true } });
  const manager = await db.user.create({ data: { githubId: 70_000_000 + n, githubUsername: `batch-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const ctx = { db, userId: manager.id, roles: ['READER'] } as Context;
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx);
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  const make = (appId: string, name: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name, slug: name.toLowerCase() }, select: { id: true, name: true, slug: true } }).then((w) => ({ ...w, name: w.name! }));
  mine = [];
  for (let i = 0; i < workers; i++) mine.push(await make(app.id, `W${i}`));
  foreign = await make(other.id, 'Zed');
  await db.session.createMany({ data: mine.map((w) => ({ id: generateId(), workerId: w.id, agentId: agent.id, appId: app.id, userId: manager.id })) as any });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, key.id, 'orca1');
  await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, ctx);
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca One', pollIntervalSeconds: 60, workers: mine.map((w) => ({ worker: w.id, family: 'claude' })) } }, keyCtx());
  registrationId = (await db.hostRegistration.findFirstOrThrow({ where: { appId: app.id, hostId: 'orca1' }, select: { id: true } })).id;
}

describe('a whole host\'s batch', () => {
  beforeAll(() => seed(200), 120_000); // 200 workers, each with a session: not the 10 s default
  beforeEach(async () => {
    await db.worker.updateMany({ where: { appId: app.id }, data: { terminal: Prisma.DbNull } });
    await db.relaunchStuckEpisode.deleteMany({});
  });

  const statementsFor = async (reports: unknown[]) => {
    const sent = await sentBy(async () => expect((await send(reports, counting)).stored).toHaveLength(reports.length));
    expect(sent).not.toEqual([]);
    return sent.length;
  };

  it.each([
    ['ids', (w: { id: string }) => w.id],
    ['names', (w: { name: string }) => w.name],
    ['URNs', (w: { slug: string }) => urnOf(w)],
  ])('sends as many statements for 200 busy or idle workers as for 10, named by %s', async (_label, ref) => {
    const batch = (n: number) => mine.slice(0, n).map((w, i) => rep((ref as (x: typeof w) => string)(w), i % 2 ? { status: 'busy', prompt: 'not_empty' } : {}));
    const ten = await statementsFor(batch(10));
    expect(await statementsFor(batch(200))).toBe(ten);
  });

  it('sends as many statements for 200 dark workers with no repair outcome as for 10', async () => {
    const batch = (n: number) => mine.slice(0, n).map((w) => rep(w.id, { status: 'dark', reason: 'no_agent' }));
    const ten = await statementsFor(batch(10));
    expect(await statementsFor(batch(200))).toBe(ten);
  });

  it('sends as many statements for 200 dark workers with a repair outcome as for 10, opening their episodes or updating them', async () => {
    const batch = (n: number) => mine.slice(0, n).map((w) => rep(w.id, refusedRelaunch));
    const ten = await statementsFor(batch(10));
    await db.relaunchStuckEpisode.deleteMany({});
    expect(await statementsFor(batch(200))).toBe(ten);
    expect(await openEpisodes()).toBe(200);
    const again = await statementsFor(batch(200));
    expect(again).toBeLessThanOrEqual(ten);
    expect(await openEpisodes()).toBe(200);
  });

  it('stores 130 reports with 30 ms added to every database call', async () => {
    const r = await send(mine.slice(0, 130).map((w) => rep(w.id)), slowed(30));
    expect(r.stored).toHaveLength(130);
    expect(r.refused).toEqual([]);
    expect(await storedCount()).toBe(130);
  }, 60_000);

  it('stores 130 dark reports with a repair outcome with 30 ms added to every database call, and opens their episodes', async () => {
    const r = await send(mine.slice(0, 130).map((w) => rep(w.id, refusedRelaunch)), slowed(30));
    expect(r.stored).toHaveLength(130);
    expect(await openEpisodes()).toBe(130);
  }, 60_000);
});

describe('the answer and the stored rows stay what they were', () => {
  beforeEach(() => seed(8));

  it('a mixed batch: each refusal is its own worker\'s, in the sender\'s order, and the rest is stored', async () => {
    const [a, b, stale, retired, unlisted, wrongRepair, c] = mine;
    await send([rep(stale.id, { status: 'busy', prompt: 'not_empty' })]);
    await db.worker.update({ where: { id: retired.id }, data: { retiredAt: now() } });
    await db.hostRegistrationWorker.deleteMany({ where: { registrationId, workerId: unlisted.id } });
    // Sent in an order that is not the ids' (the lock takes the workers by id).
    const r = await send([
      rep(c.name, { status: 'dark', reason: 'no_agent' }), rep(foreign.id), rep(stale.id, { checkedAt: ago(10) }), rep(urnOf(b), { status: 'locked', reason: 'rate_limited' }),
      rep(retired.id), rep(unlisted.name), rep(wrongRepair.id, { status: 'dark', reason: 'no_agent', repair: 'RELAUNCHED' }), rep('nobody'), rep(a.id),
    ]);
    expect(r.stored).toEqual([c, b, a].map((w) => ({ id: w.id, urn: urnOf(w) })));
    expect(r.refused).toEqual([
      { worker: foreign.id, code: 'WORKER_NOT_FOUND' },
      { worker: stale.id, code: 'TERMINAL_REPORT_STALE' },
      { worker: retired.id, code: 'WORKER_NOT_FOUND' },
      { worker: unlisted.name, code: 'WORKER_NOT_FOUND' },
      { worker: wrongRepair.id, code: 'REPAIR_ATTEMPT_INVALID' },
      { worker: 'nobody', code: 'WORKER_NOT_FOUND' },
    ]);
    // Each worker got its OWN report, whatever order the one write took them in.
    expect(await terminal(a.id)).toMatchObject({ status: 'idle', reason: null });
    expect(await terminal(b.id)).toMatchObject({ status: 'locked', reason: 'rate_limited' });
    expect(await terminal(c.id)).toMatchObject({ status: 'dark', reason: 'no_agent' });
    expect(await terminal(stale.id)).toMatchObject({ status: 'busy' });
    for (const id of [retired.id, unlisted.id, wrongRepair.id, foreign.id]) expect(await terminal(id)).toBeNull();
    expect(await db.hostKeyUse.count({ where: { action: 'terminal', appKeyId: key.id, refusedCode: null, count: 3 } })).toBe(1);
  });

  it('one worker named twice, as an id and a name, refuses the whole batch and names both references as sent', async () => {
    const [a, b] = mine;
    const name = ` ${b.name.toUpperCase()} `;
    const e = await send([rep(a.id), rep(b.id), rep(name)]).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions.code).toBe('BAD_USER_INPUT');
    expect((e as GraphQLError).message).toBe(`Worker "${b.id}" and "${name}" is reported at most once per call.`);
    expect(await storedCount()).toBe(0);
  });

  it('another App\'s worker named twice is refused per entry, like one that does not exist', async () => {
    const r = await send([rep(foreign.id), rep(urnOf(foreign, other)), rep(mine[0].id)]);
    expect(r.refused).toEqual([{ worker: foreign.id, code: 'WORKER_NOT_FOUND' }, { worker: urnOf(foreign, other), code: 'WORKER_NOT_FOUND' }]);
    expect(r.stored.map((s: { id: string }) => s.id)).toEqual([mine[0].id]);
  });

  it('the bulk lookup answers each form of reference as the single one does, and an App\'s former URN too', async () => {
    await db.app.update({ where: { id: app.id }, data: { legacyUrn: `${org.urn}:former` } });
    const [a, b, c, d] = mine;
    const refs = [
      a.id, b.name, ` ${c.name.toLowerCase()} `, urnOf(d), `ama:worker:${org.urn}:former:${mine[4].slug}`,
      generateId(), 'nobody', '  ', 'nul\u0000', 'lone\ud800', urnOf({ slug: 'nobody' }), `ama:worker:${org.urn}:no-app:w0`, 'ama:worker:broken', `ama:app:${app.urn}`, foreign.name,
    ];
    const bulk = await resolveTaskWorkerIds({ db } as Context, app.id, refs);
    expect([...bulk.keys()]).toEqual(refs);
    for (const ref of refs) expect([ref, bulk.get(ref)]).toEqual([ref, await resolveTaskWorkerId({ db } as Context, app.id, ref)]);
    expect([...bulk.values()].filter((id) => id !== null)).toEqual([a.id, b.id, c.id, d.id, mine[4].id]);
    // Another App's worker is found by the single lookup (its callers judge the App); the bulk one answers for this App only.
    // The last one carries the slug of a worker of OURS under the other App's URN: it must not reach our worker.
    const theirs = [foreign.id, urnOf(foreign, other), urnOf(a, other)];
    expect([...(await resolveTaskWorkerIds({ db } as Context, app.id, theirs)).values()]).toEqual([null, null, null]);
  });

  it('resolves no reference for a key the host gate refuses', async () => {
    await db.appKeyScope.deleteMany({ where: { appKeyId: key.id } });
    const sent = await sentBy(() =>
      expect(send([rep(mine[0].name), rep(mine[0].id)], counting)).rejects.toMatchObject({ extensions: { code: 'APP_KEY_SCOPE_REQUIRED' } }));
    expect(sent.filter((s) => /\bworkers\b/.test(s))).toEqual([]);
  });

  it('resolves the references before the transaction opens, so a store needs one connection', async () => {
    const sent = await sentBy(() => send(mine.map((w) => rep(w.name)), counting));
    const begin = sent.findIndex((s) => /^BEGIN/.test(s));
    const lookup = sent.findIndex((s) => /lower\(/.test(s));
    expect(begin).toBeGreaterThan(-1);
    expect(lookup).toBeGreaterThan(-1);
    expect(lookup).toBeLessThan(begin);
  });

  it('locks the workers in id order, then the registration', async () => {
    const sent = await sentBy(() => send([...mine].reverse().map((w) => rep(w.id)), counting));
    const workers = sent.findIndex((s) => /ORDER BY id\s+FOR UPDATE/.test(s));
    const registration = sent.findIndex((s) => /host_registrations[\s\S]*FOR SHARE/.test(s));
    expect(workers).toBeGreaterThan(-1);
    expect(registration).toBeGreaterThan(workers);
  });

  // #7073 item 2 (LOCAL F2, BLIND F8): the store's own time limit, not Prisma's 5 s default.
  it('opens its transaction with the terminal store\'s 15 s limit', async () => {
    const seen: unknown[] = [];
    const spied = new Proxy(db, {
      get: (target, prop, receiver) => (prop === '$transaction'
        ? (fn: unknown, options?: unknown) => { seen.push(options); return (target as any).$transaction(fn, options); }
        : Reflect.get(target, prop, receiver)),
    });
    await send([rep(mine[0].id)], spied);
    expect(seen).toEqual([{ timeout: 15_000 }]);
  });

  // #7073 item 5 (SECURITY F1): the key is judged again inside the transaction, on the live scope.
  it('refuses a key whose host:operate scope is revoked between the gate and the transaction, and stores nothing', async () => {
    const revokedAtOpen = new Proxy(db, {
      get: (target, prop, receiver) => (prop === '$transaction'
        ? async (fn: unknown, options?: unknown) => {
          await db.appKeyScope.deleteMany({ where: { appKeyId: key.id } }); // the gate has passed and the references are resolved
          return (target as any).$transaction(fn, options);
        }
        : Reflect.get(target, prop, receiver)),
    });
    await expect(send([rep(mine[0].id), rep(mine[1].id)], revokedAtOpen)).rejects.toMatchObject({ extensions: { code: 'APP_KEY_SCOPE_REQUIRED' } });
    expect(await storedCount()).toBe(0);
  });

  // #7073 item 6 (BLIND F5): the caller's `now` stamps the rows, so one batch has one time.
  it('stamps updated_at with the time its caller gives', async () => {
    await send([rep(mine[0].id)]);
    const stored = (await terminal(mine[0].id))!;
    const at = new Date('2026-03-04T05:06:07.000Z');
    await db.$transaction(async (tx) => { await storeWorkerTerminals(tx, [{ id: mine[0].id, terminal: stored, lockedSince: null }], at); });
    expect((await row(mine[0].id)).updatedAt).toEqual(at);
  });

  // #7073 item 7 (BLIND F9): URNs that name several Apps in one batch.
  it('a batch whose URNs name several Apps stores this App\'s workers and refuses the other App\'s, each for its own', async () => {
    const r = await send([rep(urnOf(mine[0])), rep(urnOf(foreign, other)), rep(urnOf(mine[1])), rep(urnOf(mine[2], other))]);
    expect(r.stored.map((s: { id: string }) => s.id)).toEqual([mine[0].id, mine[1].id]);
    expect(r.refused).toEqual([
      { worker: urnOf(foreign, other), code: 'WORKER_NOT_FOUND' },
      { worker: urnOf(mine[2], other), code: 'WORKER_NOT_FOUND' },
    ]);
    expect(await storedCount()).toBe(2);
  });

  it('moves updated_at of each worker it stored and of no other', async () => {
    const past = new Date('2026-01-01T00:00:00.000Z');
    await db.$executeRaw`UPDATE workers SET updated_at = '2026-01-01 00:00:00' WHERE app_id = ${app.id}`;
    const before = Date.now();
    await send([rep(mine[0].id), rep('nobody')]);
    const moved = (await row(mine[0].id)).updatedAt!.getTime();
    expect(moved).toBeGreaterThanOrEqual(before);
    expect(moved).toBeLessThanOrEqual(Date.now());
    expect((await row(mine[1].id)).updatedAt).toEqual(past);
  });
});

describe('the episodes: one end for the batch, and one bad row costs only its own', () => {
  beforeEach(() => seed(4));
  const FN = `zz_terminal_batch_${randomBytes(4).toString('hex')}`;
  const failTheEndOf = async (workerId: string, sqlstate?: string, on: 'UPDATE' | 'INSERT' = 'UPDATE') => {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.worker_id = '${workerId}' THEN RAISE EXCEPTION 'forced'${sqlstate ? ` USING ERRCODE = '${sqlstate}'` : ''}; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER ${FN} BEFORE ${on} ON relaunch_stuck_episodes FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
  };
  const restore = async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${FN} ON relaunch_stuck_episodes`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FN}()`);
  };
  afterEach(restore); // a test that fails before its own `finally` still leaves no trigger behind
  const openWorkers = async () =>
    (await db.relaunchStuckEpisode.findMany({ where: { endedAt: null }, select: { workerId: true } })).map((e) => e.workerId).sort();

  it('a report that shows an agent, or a relaunch, ends the episode; a dark one with no outcome leaves it open', async () => {
    const [busy, idle, relaunched, dark] = mine;
    for (const w of mine) await openEpisode(w.id);
    await send([
      rep(busy.id, { status: 'busy', prompt: 'not_empty' }), rep(idle.id), rep(relaunched.id, { status: 'dark', reason: 'no_agent', repair: 'RELAUNCHED', attempt: 1 }),
      rep(dark.id, { status: 'dark', reason: 'no_agent' }),
    ]);
    expect(await openWorkers()).toEqual([dark.id]);
  });

  it('one batch opens, updates and ends: each stay-down worker keeps its own outcome, and a continuing clock never moves', async () => {
    const [opens, continues, ends, unbound] = mine;
    const since = (await db.relaunchStuckEpisode.findUniqueOrThrow({ where: { id: (await openEpisode(continues.id)).id } })).openedAt;
    await openEpisode(ends.id);
    await db.session.updateMany({ where: { workerId: unbound.id }, data: { endedAt: now() } });
    const r = await send([
      rep(opens.id, refusedRelaunch), rep(continues.id, { ...refusedRelaunch, repair: 'RELAUNCH_FAILED', repairReason: 'TIMEOUT' }), rep(ends.id), rep(unbound.id, refusedRelaunch),
    ]);
    expect(r.refused).toEqual([]);
    const open = await db.relaunchStuckEpisode.findMany({ where: { endedAt: null }, select: { workerId: true, repair: true, repairReason: true, openedAt: true } });
    expect(open).toHaveLength(2);
    expect(open.find((e) => e.workerId === opens.id)).toMatchObject({ repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE' });
    expect(open.find((e) => e.workerId === continues.id)).toMatchObject({ repair: 'RELAUNCH_FAILED', repairReason: 'TIMEOUT', openedAt: since });
  });

  it('a refused or stale report ends no episode', async () => {
    const [stale, unlisted] = mine;
    await send([rep(stale.id, { status: 'dark', reason: 'no_agent' })]);
    await db.hostRegistrationWorker.deleteMany({ where: { registrationId, workerId: unlisted.id } });
    await openEpisode(stale.id);
    await openEpisode(unlisted.id);
    await send([rep(stale.id, { checkedAt: ago(10) }), rep(unlisted.id)]);
    expect(await openWorkers()).toEqual([stale.id, unlisted.id].sort());
  });

  it('one episode that cannot be ended: every report is stored, every other episode ends, and one line names that worker', async () => {
    for (const w of mine) await openEpisode(w.id);
    const bad = mine[1];
    await failTheEndOf(bad.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await send(mine.map((w) => rep(w.id)));
      expect(r.stored).toHaveLength(mine.length);
      expect(await storedCount()).toBe(mine.length);
      expect(await openWorkers()).toEqual([bad.id]);
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck.note_failed')).map((l) => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ appId: app.id, workerId: bad.id });
    } finally {
      warn.mockRestore();
      await restore();
    }
  });

  // #7073 item 1 (LOCAL F1, BLIND F6): the fallback says it ran.
  it('a batch write that fails for a row of its own falls back to one worker at a time and says so in one line: App, how many reports, error name and code, never its text', async () => {
    for (const w of mine) await openEpisode(w.id);
    await failTheEndOf(mine[1].id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await send(mine.map((w) => rep(w.id)));
      const raw = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck.batch_failed'));
      expect(raw).toHaveLength(1);
      expect(JSON.parse(raw[0]!)).toMatchObject({ event: 'relaunch_stuck.batch_failed', appId: app.id, reports: mine.length, error: expect.any(String), code: expect.any(String) });
      expect(raw[0]).not.toMatch(/forced/);
    } finally {
      warn.mockRestore();
    }
  });

  it('a batch that succeeds says nothing of a fallback', async () => {
    for (const w of mine) await openEpisode(w.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await send(mine.map((w) => rep(w.id)));
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('relaunch_stuck'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  // #7073 item 3 (LOCAL F3, first part): a refusal someone chose is not a stay-down nobody chose.
  it.each([['PAUSED'], ['HALTED'], ['LEAVE_ALONE']])('a stay-down report whose reason is the chosen state %s neither opens an episode nor updates the open one', async (reason) => {
    const [fresh, continuing] = mine;
    const opened = await openEpisode(continuing.id);
    // The table's own CHECK refuses such an episode too, and the savepoint would hide that refusal: the rows alone could not
    // tell "never attempted" from "attempted and undone", so the line a failed episode write leaves must be absent too.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await send([
        rep(fresh.id, { ...refusedRelaunch, repairReason: reason }),
        rep(continuing.id, { ...refusedRelaunch, repairReason: reason }),
      ]);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(await db.relaunchStuckEpisode.count({ where: { workerId: fresh.id } })).toBe(0);
    expect(await db.relaunchStuckEpisode.findUniqueOrThrow({ where: { id: opened.id }, select: { repair: true, repairReason: true, endedAt: true } }))
      .toEqual({ repair: 'NO_SNAPSHOT', repairReason: null, endedAt: null });
  });

  // #7073 item 4 (LOCAL F3, second part): ending touches the open episode only.
  it('a report that ends the open episode leaves the worker\'s earlier, closed episodes as they were', async () => {
    const [w] = mine;
    const closedAt = new Date(Date.now() - 3 * 3_600_000);
    const earlier = await db.relaunchStuckEpisode.create({
      data: { appId: app.id, workerId: w.id, repair: 'NO_SNAPSHOT', openedAt: new Date(closedAt.getTime() - 3_600_000), endedAt: closedAt }, select: { id: true },
    });
    const open = await openEpisode(w.id);
    await send([rep(w.id)]);
    expect((await db.relaunchStuckEpisode.findUniqueOrThrow({ where: { id: earlier.id } })).endedAt).toEqual(closedAt);
    expect((await db.relaunchStuckEpisode.findUniqueOrThrow({ where: { id: open.id } })).endedAt).not.toBeNull();
  });

  // #7073 item 7 (BLIND F9): the insert side of the episode write fails too.
  it('one episode that cannot be opened: every report is stored, every other episode opens, and one line names that worker', async () => {
    const bad = mine[1];
    await failTheEndOf(bad.id, undefined, 'INSERT');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await send(mine.map((w) => rep(w.id, refusedRelaunch)));
      expect(r.stored).toHaveLength(mine.length);
      expect(await storedCount()).toBe(mine.length);
      expect(await openWorkers()).toEqual(mine.filter((w) => w.id !== bad.id).map((w) => w.id).sort());
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck.note_failed')).map((l) => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ appId: app.id, workerId: bad.id });
    } finally {
      warn.mockRestore();
    }
  });

  it.each([['40001'], ['40P01'], ['55P03'], ['57014']])('a transient failure (SQLSTATE %s) aborts the whole batch', async (sqlstate) => {
    for (const w of mine) await openEpisode(w.id);
    await failTheEndOf(mine[1].id, sqlstate);
    try {
      await expect(send(mine.map((w) => rep(w.id)))).rejects.toMatchObject({ message: expect.stringMatching(/forced/) });
      expect(await storedCount()).toBe(0);
      expect(await openEpisodes()).toBe(mine.length);
    } finally {
      await restore();
    }
  });
});
