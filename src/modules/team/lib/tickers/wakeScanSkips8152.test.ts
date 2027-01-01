/**
 * #8152 (#7127 item 5, measured by #8103): the wake scan searches the mention keys only for the workers whose result the
 * per-worker loop uses. Option 1 of the gate (issuecomment-7981476943): a worker that is stopped short-lived, or that is
 * paused (its own pause or a team pause) and NOT dormant, leaves the scan; a dormant worker stays in it (its `dormant`
 * count is read from the scanned messages, a dormant-and-paused one included); a worker on a ticker that is not due stays
 * (a mention can still wake it). A team-paused worker with a stop notice still gets its stop-only wake, which reads no
 * message. Nothing reported changes: the wakes and the `dormant` counts are those of the scan that searched for everyone
 * (Vera's FIT on #8103: cor:agt:080:08 and :14; an encrypted channel is never opened, cor:sec:040:01).
 *
 * The probes a scan sends are read off the search statement's parameters (the probe recordset carries each `workerId`), on a
 * client of the test's own. The rows test repeats #8150's seed (`wakeScanCost8103.measure.test.ts`, case (c)): 20,000
 * messages, `@team` on every tenth past the first page.
 */
import { Client } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { encryptNodeFields } from '../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { declareAllStopLanes } from '../../test/stopLanes.js';
import { computeDueWakes, readsMessages, workerStanding, type WorkerStanding } from './dueWakes.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

// #8382: the rows test seeds 20,000 messages (and their index entries); the NEXT test's `beforeEach` cleanDb then has to remove
// them, and on a loaded shard that outran the 10 s default hook timeout (PR #8371, test-related 7/12: "Hook timed out in
// 10000ms" at the cleanDb line, 3312 of 3313 tests passed). The rows test already allows itself 300 s; its cleanup gets a
// bound of the same order of safety, for this file only (a global number would hide a hung hook in every other file).
vi.setConfig({ hookTimeout: 120_000 });

const M = resolvers.Mutation as any;
const now = new Date();
type App = { id: string; organizationId: string | null; ownerUserId: string | null };
type Scan = { pageRows: number; maxRows: number };

let org: { id: string; urn: string };
let agentId: string;
let managerId: string;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Skips', urn: `skips-${suffix}.test` }, select: { id: true, urn: true } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } })).id;
  managerId = (await db.user.create({ data: { id: generateId(), githubId: 97_000 + Math.floor(Math.random() * 1e6), githubUsername: `skips-${suffix}`, roles: ['READER'] }, select: { id: true } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: managerId, role: 'ADMIN' } });
});

async function newApp(name: string): Promise<App> {
  const created = await db.app.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: created.id, agentId } });
  return created;
}
async function newChannel(name: string) {
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge' } });
  const channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name, createdBy: null as never })).channel;
  return { id: channel.id, memoryId: memory.id };
}
async function newWorkers(appId: string, n: number, prefix: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: `${prefix}${i}`, slug: `${prefix}${i}`.toLowerCase(), ...extra } })).id);
  return ids;
}
const watch = (appId: string, channelId: string, ids: string[]) => db.registerEntry.createMany({ data: ids.map((id) => ({ id: generateId(), appId, channelId, attendeeWorkerId: id, role: 'BOTH' as const })) });
const ticker = (appId: string, over: Record<string, unknown> = {}) => db.ticker.create({
  data: { tickCode: 'tick.fixture', id: generateId(), appId, ownerUserId: managerId, name: `T${generateId().slice(-8)}`, slug: `all-${generateId().slice(-6)}`, cadenceSeconds: 600, anchorAt: new Date(now.getTime() - 3_600_000), relevance: 'ALL', reasons: ['read-team-channel'], ...over } as never,
});
const subscribe = (tickerId: string, ids: string[]) => db.tickerSubscription.createMany({ data: ids.map((workerId) => ({ id: generateId(), tickerId, workerId, createdBy: managerId })) });
const makeDormant = async (appId: string, ids: string[]) => {
  // Past the default 90-day dormancy: a session exactly 90 days old is not dormant yet (isWorkerDormant is strict).
  const longAgo = new Date(now.getTime() - 120 * 86_400_000);
  for (const id of ids) await db.session.create({ data: { id: generateId(), appId, userId: managerId, workerId: id, agentId, type: 'DEVELOPER', startedAt: longAgo, updatedAt: longAgo } });
};
const pause = async (ids: string[]) => {
  for (const id of ids) await db.workerWakeSettings.create({ data: { workerId: id, pausedUntil: new Date(now.getTime() + 86_400_000) } as never });
};

async function pg<T>(run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL! });
  await c.connect();
  try { return await run(c); } finally { await c.end(); }
}
/** `n` plain chat messages seq 1..n, every `every`-th past seq `after` carrying `mentions` (#8150's seed). Or every row `sealed`. */
async function seed(channel: { id: string; memoryId: string }, n: number, every: number, mentions: string[], after: number, sealed?: object): Promise<void> {
  await pg(async (c) => {
    await c.query(
      `INSERT INTO nodes (id, memory_id, loc, name, node_type, message_channel_id, seq, data, created_at, updated_at)
       SELECT $1 || '-' || g, $2, 'chats:team:messages:' || g, g::text, 'chat-message', $3, g,
              CASE WHEN $8::jsonb IS NOT NULL THEN $8::jsonb
                   WHEN $4 > 0 AND g > $7 AND g % $4 = 0 THEN jsonb_build_object('mentions', $5::jsonb, 'authorWorkerId', NULL)
                   ELSE jsonb_build_object('mentions', '[]'::jsonb, 'authorWorkerId', NULL) END,
              $6::timestamp + (g || ' seconds')::interval, $6::timestamp + (g || ' seconds')::interval
         FROM generate_series(1, $9::int) g`,
      [generateId().slice(-8), channel.memoryId, channel.id, every, JSON.stringify(mentions), new Date(now.getTime() - 86_400_000).toISOString(), after, sealed ? JSON.stringify(sealed) : null, n],
    );
    await c.query(`UPDATE channels SET last_seq = $2 WHERE id = $1`, [channel.id, n]);
  });
}

/**
 * One due-wakes read on a client of its own: what it returns, and the workers the mention search was sent for (read off
 * the parameters of every statement that carries the probe recordset).
 */
async function read(a: App, ids: string[], scan: Scan, opts: { preview?: boolean; acceptsStop?: boolean } = {}) {
  const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL!, log: [{ emit: 'event', level: 'query' }] });
  const searched = new Set<string>();
  let searches = 0;
  let messageReads = 0;
  (client as any).$on('query', (e: { query: string; params: string }) => {
    if (e.query.includes('message_channel_id')) messageReads++;
    if (!e.query.includes('jsonb_to_recordset')) return;
    searches++;
    for (const id of ids) if (e.params.includes(id)) searched.add(id);
  });
  try {
    const page = await computeDueWakes({
      // The manager reads as itself (an org admin): a read that is not a preview is held to the caller's own reading right.
      ctx: { db: client, userId: managerId, roles: ['READER'] } as unknown as Context, app: a, reader: { manager: true, userId: managerId }, requester: { userId: managerId },
      workerIds: ids, first: 200, now, scan, preview: opts.preview ?? false, acceptsStop: opts.acceptsStop ?? false,
    });
    return { page, searched, searches, messageReads };
  } finally {
    await client.$disconnect();
  }
}
const wakeIds = (page: { wakes: Array<{ workerId: string }> }) => page.wakes.map((w) => w.workerId).sort();
const dormantOf = (page: { dormant: Array<{ workerId: string; mentions: number }> }) => [...page.dormant].sort((x, y) => x.workerId.localeCompare(y.workerId));
const sorted = (ids: string[]) => [...ids].sort();

describe('#8152: the wake scan searches only for the workers whose result the loop uses', () => {
  /**
   * 3 live (on a due ALL ticker), 3 dormant, 3 paused, 3 stopped short-lived, 1 dormant-and-paused, 1 stopped-and-dormant (the
   * others on a ticker not due). The stopped check comes before the dormant one: a stopped-and-dormant worker is neither searched
   * for nor counted (#8159 LOCAL F1).
   */
  async function mix(n: number, after: number) {
    const a = await newApp(`m${generateId().slice(-6)}`);
    const ch = await newChannel(`m${generateId().slice(-6)}`);
    const live = await newWorkers(a.id, 3, 'live');
    const dormant = await newWorkers(a.id, 3, 'dorm');
    const paused = await newWorkers(a.id, 3, 'paus');
    const stopped = await newWorkers(a.id, 3, 'stop', { lifecycleOverride: 'SHORT_LIVED' });
    const [dormantPaused] = await newWorkers(a.id, 1, 'dpau');
    const [stoppedDormant] = await newWorkers(a.id, 1, 'sdor', { lifecycleOverride: 'SHORT_LIVED' });
    const everyone = [...live, ...dormant, ...paused, ...stopped, dormantPaused!, stoppedDormant!];
    await watch(a.id, ch.id, everyone);
    await makeDormant(a.id, [...dormant, dormantPaused!]);
    await pause([...paused, dormantPaused!]);
    // Its one session ended long ago: no open session (stopped) and past the dormancy (dormant).
    const longAgo = new Date(now.getTime() - 120 * 86_400_000);
    await db.session.create({ data: { id: generateId(), appId: a.id, userId: managerId, workerId: stoppedDormant!, agentId, type: 'DEVELOPER', startedAt: longAgo, updatedAt: longAgo, endedAt: longAgo } });
    await subscribe((await ticker(a.id)).id, live);
    // A ticker anchored in the future is never due: its subscribers are still watchers (a mention can wake them).
    const notDue = await ticker(a.id, { slug: `later-${generateId().slice(-6)}`, anchorAt: new Date(now.getTime() + 30 * 86_400_000), cadenceSeconds: 86_400 });
    await subscribe(notDue.id, [...dormant, ...paused, ...stopped, dormantPaused!, stoppedDormant!]);
    await seed(ch, n, 10, ['team'], after);
    return { a, ch, live, dormant, paused, stopped, dormantPaused: dormantPaused!, stoppedDormant: stoppedDormant!, everyone };
  }

  it('stopped short-lived (dormant or not) and paused (not dormant) workers are not searched for; live, dormant and dormant-and-paused ones are', async () => {
    const m = await mix(200, 10);
    const { page, searched, searches } = await read(m.a, m.everyone, { pageRows: 10, maxRows: 1_000 });
    expect(searches).toBeGreaterThan(0);
    expect(sorted([...searched])).toEqual(sorted([...m.live, ...m.dormant, m.dormantPaused]));
    // The same wakes and the same dormant counts as asking for the scanned workers alone, and every @team past the page counts:
    // 19 (seq 20 to 200), the dormant-and-paused worker included.
    expect(wakeIds(page)).toEqual(sorted(m.live));
    expect(dormantOf(page)).toEqual(sorted([...m.dormant, m.dormantPaused]).map((workerId) => ({ workerId, mentions: 19 })));
    await db.appWakeReservation.deleteMany();
    const alone = await read(m.a, [...m.live, ...m.dormant, m.dormantPaused], { pageRows: 10, maxRows: 1_000 });
    expect(wakeIds(alone.page)).toEqual(wakeIds(page));
    expect(dormantOf(alone.page)).toEqual(dormantOf(page));
  });

  it('a channel only skipped workers are behind in is not read at all', async () => {
    const a = await newApp(`s${generateId().slice(-6)}`);
    const ch = await newChannel(`s${generateId().slice(-6)}`);
    const paused = await newWorkers(a.id, 2, 'paus');
    const stopped = await newWorkers(a.id, 2, 'stop', { lifecycleOverride: 'SHORT_LIVED' });
    await watch(a.id, ch.id, [...paused, ...stopped]);
    await pause(paused);
    await seed(ch, 200, 10, ['team'], 10);
    const { page, searches, messageReads } = await read(a, [...paused, ...stopped], { pageRows: 10, maxRows: 1_000 });
    expect(searches).toBe(0);
    expect(messageReads).toBe(0); // not even the first page
    expect(page.wakes).toEqual([]);
    expect(page.dormant).toEqual([]);
  });

  it('under a team pause: a worker with a stop notice still gets its stop-only wake, unsearched; a dormant one is still counted', async () => {
    const a = await newApp(`t${generateId().slice(-6)}`);
    const ch = await newChannel(`t${generateId().slice(-6)}`);
    const [stopping, quiet, sleeper] = await newWorkers(a.id, 3, 'team');
    await watch(a.id, ch.id, [stopping!, quiet!, sleeper!]);
    await makeDormant(a.id, [sleeper!]);
    // On a ticker that is not due, so an @team reaches each of them (the `mention` way), as in the mix above.
    await subscribe((await ticker(a.id, { anchorAt: new Date(now.getTime() + 30 * 86_400_000), cadenceSeconds: 86_400 })).id, [stopping!, quiet!, sleeper!]);
    await seed(ch, 200, 10, ['team'], 10);
    await db.app.update({ where: { id: a.id }, data: { teamPausedAt: now } });
    await declareAllStopLanes(db, a.id);
    await M.setTeamStopSignal({}, { input: { appRef: a.id, level: 'HALT', scope: 'WORKER', worker: stopping } }, { db, userId: managerId, roles: ['READER'] } as Context);
    const { page, searched } = await read(a, [stopping!, quiet!, sleeper!], { pageRows: 10, maxRows: 1_000 }, { acceptsStop: true });
    expect(sorted([...searched])).toEqual([sleeper]);
    expect(page.wakes.map((w) => [w.workerId, w.wake.reasons.map((r) => r.kind)])).toEqual([[stopping, ['STOP']]]);
    expect(page.wakes[0]!.wake.channels).toEqual([]);
    expect(page.dormant).toEqual([{ workerId: sleeper, mentions: 19 }]);
  });

  it('cor:sec:040:01: an encrypted channel is still never opened, and still answers for the scanned workers', async () => {
    const a = await newApp(`e${generateId().slice(-6)}`);
    const ch = await newChannel(`e${generateId().slice(-6)}`);
    const live = await newWorkers(a.id, 2, 'live');
    const stopped = await newWorkers(a.id, 2, 'stop', { lifecycleOverride: 'SHORT_LIVED' });
    await watch(a.id, ch.id, [...live, ...stopped]);
    await subscribe((await ticker(a.id)).id, [...live, ...stopped]);
    sessionKeyCache.set(generateId(), ch.memoryId, generateDataKey(), { memoryClass: 'private' });
    const sealed = encryptNodeFields({ data: { mentions: ['zed'], authorWorkerId: null } as never }, { id: ch.memoryId, isEncrypted: true }).data as object;
    sessionKeyCache.clear();
    await db.memory.update({ where: { id: ch.memoryId }, data: { isEncrypted: true } });
    await seed(ch, 60, 0, [], 0, sealed);
    const { page, searches } = await read(a, [...live, ...stopped], { pageRows: 10, maxRows: 100 }, { preview: true });
    expect(sessionKeyCache.hasMemory(ch.memoryId)).toBe(false);
    expect(searches).toBe(0); // an encrypted channel is read page by page, never searched in SQL
    expect(wakeIds(page)).toEqual(sorted(live));
  });

  /** What Postgres read: heap rows of `nodes` and mention-key index entries, read after the client is gone (#8150's method). */
  const counters = () => pg(async (c) => {
    const heap = (await c.query(`SELECT seq_tup_read + idx_tup_fetch AS n FROM pg_stat_user_tables WHERE relname = 'nodes'`)).rows[0];
    const keys = (await c.query(`SELECT (SELECT COALESCE(sum(idx_tup_read), 0) FROM pg_stat_user_indexes WHERE relname = 'chat_message_mention_keys')
      + (SELECT seq_tup_read FROM pg_stat_user_tables WHERE relname = 'chat_message_mention_keys') AS n`)).rows[0];
    return { nodes: Number(heap.n), keys: Number(keys.n) };
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** The counters once they stop moving: three equal readings 500 ms apart (a backend flushes its statistics late on a loaded host), at most 20 s. */
  async function settled() {
    let last = await counters();
    let same = 0;
    for (let i = 0; i < 40 && same < 2; i++) {
      await sleep(500);
      const next = await counters();
      same = next.nodes === last.nodes && next.keys === last.keys ? same + 1 : 0;
      last = next;
    }
    return last;
  }
  async function rowsOf(a: App, ids: string[]) {
    const before = await settled();
    const { page } = await read(a, ids, { pageRows: 5_000, maxRows: 50_000 }, { preview: true });
    const after = await settled();
    const row = { workers: ids.length, nodes: after.nodes - before.nodes, keys: after.keys - before.keys, wakes: page.wakes.length };
    console.log(`[wake-scan 8152] ${JSON.stringify(row)}`);
    return row;
  }

  it('on #8150\'s seed, twelve workers (3 live, 3 dormant, 3 paused, 3 stopped) read the rows of the six scanned asked alone', async () => {
    const m = await mix(20_000, 5_000);
    const twelve = [...m.live, ...m.dormant, ...m.paused, ...m.stopped];
    const six = await rowsOf(m.a, [...m.live, ...m.dormant]);
    const all = await rowsOf(m.a, twelve);
    // 4,500 key entries per three workers searched (1,500 @team past the first page, three keys a probe); today twelve read 18,000.
    // The counters are database-wide, so other sessions on the same database move them on a loaded host (9,038 key entries and a
    // 974-row heap difference were seen; #8159 LOCAL F2, QA F1, LOCAL delta F2). So the pin bounds the EXCESS of twelve over six at
    // half of what it is today: twelve read about 9,000 more key entries and 9,000 more heap rows than six on main (18,000 / 23,000
    // against 9,000 / 14,000); with the fix the excess is 0 plus noise.
    expect(six.keys).toBeGreaterThanOrEqual(9_000);
    expect(all.keys - six.keys).toBeLessThan(4_500);
    expect(all.nodes - six.nodes).toBeLessThan(4_500);
    expect(all.wakes).toBe(3);
    expect(six.wakes).toBe(3);
  }, 300_000);
});

describe('#8152: a worker\'s standing, in the order the loop applies its checks (#8159 BLIND F2)', () => {
  const flags = [false, true];
  const cases = flags.flatMap((stopped) => flags.flatMap((dormant) => flags.flatMap((ownPaused) => flags.map((teamPaused) => ({ stopped, dormant, ownPaused, teamPaused })))));
  const expected = (s: (typeof cases)[number]): WorkerStanding =>
    s.stopped ? 'stopped' : s.dormant ? 'dormant' : s.ownPaused ? 'paused' : s.teamPaused ? 'team-paused' : 'due';

  it.each(cases)('stopped=$stopped dormant=$dormant ownPaused=$ownPaused teamPaused=$teamPaused', (s) => {
    expect(workerStanding(s)).toBe(expected(s));
  });

  it('only a dormant and a due worker read the scanned messages', () => {
    expect((['stopped', 'dormant', 'paused', 'team-paused', 'due'] as const).filter(readsMessages)).toEqual(['dormant', 'due']);
  });
});
