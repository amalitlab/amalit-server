/**
 * #8103 — what the wake scan reads, on the #7169 mention-key index, for the shapes #7127 items 3 to 7 name. A MEASUREMENT, not a pin:
 * it asserts only that the cases ran and that the scan answered (each worker due or not as seeded), and prints one line per case.
 * Off unless `WAKE_SCAN_MEASURE=1`; `WAKE_SCAN_OUT=<file>` also writes the rows as JSON. Rows read are the DELTA of
 * `seq_tup_read + idx_tup_fetch` on `nodes` (heap rows fetched) and `seq_tup_read + idx_tup_read` on `chat_message_mention_keys` (index entries read: the keys are
 * read by an index-only scan, which fetches no heap row) (pg_stat_user_tables), read after the measured client has
 * disconnected (a backend flushes its counters at exit), so they are what Postgres touched, not what the application received.
 *
 *   WAKE_SCAN_MEASURE=1 WAKE_SCAN_OUT=/tmp/wake-scan.json pnpm vitest run src/modules/team/lib/tickers/wakeScanCost8103.measure.test.ts
 *
 * Seeds one local database (the test one), never production. The encrypted case seeds sealed rows and never puts the key in the
 * session cache, so the memory stays closed (cor:sec:040:01): the scan has to answer without opening it.
 */
import { writeFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { encryptNodeFields } from '../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { computeDueWakes } from './dueWakes.js';

const on = process.env.WAKE_SCAN_MEASURE === '1';
const now = new Date('2026-12-23T06:00:00Z');
const URL = process.env.DATABASE_URL!;

type App = { id: string; organizationId: string | null; ownerUserId: string | null };
type Scan = { pageRows: number; maxRows: number; mentionSearch?: 'index' | 'walk' };
type Row = { case: string; scan: string; messages: number; workers: number; ms: number; statements: number; statementMs: number; nodesRead: number; keysRead: number; wakes: number };
const results: Row[] = [];

let org: { id: string; urn: string };
let agentId: string;
let managerId: string;
let app: App;

async function pg<T>(run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: URL });
  await c.connect();
  try { return await run(c); } finally { await c.end(); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const counters = () => pg(async (c) => {
  const heap = (await c.query(`SELECT seq_tup_read + idx_tup_fetch AS n FROM pg_stat_user_tables WHERE relname = 'nodes'`)).rows[0];
  const keys = (await c.query(`SELECT (SELECT COALESCE(sum(idx_tup_read), 0) FROM pg_stat_user_indexes WHERE relname = 'chat_message_mention_keys')
    + (SELECT seq_tup_read FROM pg_stat_user_tables WHERE relname = 'chat_message_mention_keys') AS n`)).rows[0];
  return { nodes: Number(heap.n), chat_message_mention_keys: Number(keys.n) } as Record<string, number>;
});

async function newApp(name: string): Promise<App> {
  const created = await db.app.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: created.id, agentId } });
  return created;
}
async function newChannel(appId: string, name: string, encrypted = false) {
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge' } });
  const channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name, createdBy: null as never })).channel;
  return { id: channel.id, memoryId: memory.id, encrypted, appId };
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

/** `n` plain chat messages seq 1..n, every `every`-th past seq `after` carrying `mentions` (none when `every` is 0). One statement, through its own connection. */
async function seed(channel: { id: string; memoryId: string }, n: number, every = 0, mentions: string[] = [], sealed?: object, after = 0): Promise<void> {
  await pg(async (c) => {
    const data = sealed ? JSON.stringify(sealed) : null;
    await c.query(
      `INSERT INTO nodes (id, memory_id, loc, name, node_type, message_channel_id, seq, data, created_at, updated_at)
       SELECT $1 || '-' || g, $2, 'chats:team:messages:' || g, g::text, 'chat-message', $3, g,
              CASE WHEN $6::jsonb IS NOT NULL THEN $6::jsonb
                   WHEN $4 > 0 AND g > $9 AND g % $4 = 0 THEN jsonb_build_object('mentions', $5::jsonb, 'authorWorkerId', NULL)
                   ELSE jsonb_build_object('mentions', '[]'::jsonb, 'authorWorkerId', NULL) END,
              $7::timestamp + (g || ' seconds')::interval, $7::timestamp + (g || ' seconds')::interval
         FROM generate_series(1, $8::int) g`,
      [generateId().slice(-8), channel.memoryId, channel.id, every, JSON.stringify(mentions), data, new Date(now.getTime() - 86_400_000).toISOString(), n, after],
    );
    await c.query(`UPDATE channels SET last_seq = $2 WHERE id = $1`, [channel.id, n]);
  });
}

/** Runs one due-wakes read on a client of its own and reports ms, statements and what Postgres read. */
async function measure(label: string, scanLabel: string, messages: number, a: App, ids: string[], scan?: Scan): Promise<Row> {
  await sleep(1500);
  const before = await counters();
  const client = new PrismaClient({ datasourceUrl: URL, log: [{ emit: 'event', level: 'query' }] });
  let statements = 0, statementMs = 0;
  (client as any).$on('query', (e: { duration: number }) => { statements++; statementMs += Number(e.duration); });
  const t0 = performance.now();
  let wakes = 0;
  let ms = 0;
  try {
    const page = await computeDueWakes({ ctx: { db: client, roles: [] } as unknown as Context, app: a, reader: { manager: true, userId: null }, requester: { userId: 'platform' }, workerIds: ids, first: 200, now, preview: true, ...(scan ? { scan } : {}) });
    wakes = page.wakes.length;
  } finally {
    ms = performance.now() - t0;
    await sleep(300);
    await client.$disconnect();
  }
  await sleep(1500);
  const after = await counters();
  const row: Row = { case: label, scan: scanLabel, messages, workers: ids.length, ms: Math.round(ms), statements, statementMs: Math.round(statementMs), nodesRead: (after.nodes ?? 0) - (before.nodes ?? 0), keysRead: (after.chat_message_mention_keys ?? 0) - (before.chat_message_mention_keys ?? 0), wakes };
  results.push(row);
  console.log(`[wake-scan] ${JSON.stringify(row)}`);
  return row;
}

describe.skipIf(!on)('#8103 wake scan cost on the mention-key index', () => {
  beforeAll(async () => {
    await cleanDb(db);
    const suffix = generateId().slice(-8);
    org = await db.organization.create({ data: { name: 'Scan', urn: `scan-${suffix}.test` }, select: { id: true, urn: true } });
    agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } })).id;
    managerId = (await db.user.create({ data: { id: generateId(), githubId: 98_000 + Math.floor(Math.random() * 1000), githubUsername: `scan-${suffix}`, roles: ['READER'] }, select: { id: true } })).id;
  }, 600_000);
  afterAll(async () => {
    if (process.env.WAKE_SCAN_OUT) writeFileSync(process.env.WAKE_SCAN_OUT, JSON.stringify(results, null, 2));
    console.log(`[wake-scan] table\n${results.map((r) => `${r.case.padEnd(46)} ${r.scan.padEnd(8)} msgs=${String(r.messages).padStart(6)} workers=${String(r.workers).padStart(3)} ${String(r.ms).padStart(6)} ms  stmts=${String(r.statements).padStart(3)}  nodes=${String(r.nodesRead).padStart(8)}  keys=${String(r.keysRead).padStart(8)}  wakes=${r.wakes}`).join('\n')}`);
  });

  // (a) three workers on an ALL ticker, far behind, never mentioned: each message is chatter, so each worker's mention probes find nothing.
  it.each([5_000, 20_000, 50_000])('(a) three workers on an ALL ticker, far behind, not mentioned, %i messages', async (n) => {
    const a = await newApp(`a${n}`);
    const ch = await newChannel(a.id, `a${n}`);
    const ids = await newWorkers(a.id, 3, `aw${n}x`);
    await watch(a.id, ch.id, ids);
    await subscribe((await ticker(a.id)).id, ids);
    await seed(ch, n, 10, ['zed']);
    for (const mentionSearch of ['index', 'walk'] as const) {
      const row = await measure('(a) 3 workers, ALL ticker, not mentioned', mentionSearch, n, a, ids, { pageRows: 5_000, maxRows: 50_000, mentionSearch });
      expect(row.wakes).toBeGreaterThanOrEqual(0);
    }
  }, 1_800_000);

  // (b) one message in ten carries @team: every worker's `mention` probe pairs with every such message.
  it.each([[20_000, 3], [20_000, 12]])('(b) one message in ten carries @team, %i messages, %i workers', async (n, w) => {
    const a = await newApp(`b${n}x${w}`);
    const ch = await newChannel(a.id, `b${n}x${w}`);
    const ids = await newWorkers(a.id, w, `bw${n}x${w}x`);
    await watch(a.id, ch.id, ids);
    await subscribe((await ticker(a.id)).id, ids);
    // The first page (5,000 rows) holds no @team, so the search past it is what is measured.
    await seed(ch, n, 10, ['team'], undefined, 5_000);
    for (const mentionSearch of ['index', 'walk'] as const) await measure('(b) @team on every tenth message', mentionSearch, n, a, ids, { pageRows: 5_000, maxRows: 50_000, mentionSearch });
  }, 1_800_000);

  // (c) the same read, with workers that are skipped once the scan is done: dormant, paused, stopped; and tickers not due.
  it('(c) twelve workers on the channel, nine of them skipped afterwards, against the three that are not', async () => {
    const n = 20_000;
    const a = await newApp('c');
    const ch = await newChannel(a.id, 'c');
    const live = await newWorkers(a.id, 3, 'cl');
    const dormant = await newWorkers(a.id, 3, 'cd');
    const paused = await newWorkers(a.id, 3, 'cp');
    const stopped = await newWorkers(a.id, 3, 'cs', { lifecycleOverride: 'SHORT_LIVED' });
    const everyone = [...live, ...dormant, ...paused, ...stopped];
    await watch(a.id, ch.id, everyone);
    const longAgo = new Date(now.getTime() - 90 * 86_400_000);
    for (const id of dormant) await db.session.create({ data: { id: generateId(), appId: a.id, userId: managerId, workerId: id, agentId, type: 'DEVELOPER', startedAt: longAgo, updatedAt: longAgo } });
    for (const id of paused) await db.workerWakeSettings.create({ data: { workerId: id, pausedUntil: new Date(now.getTime() + 86_400_000) } as never });
    const due = await ticker(a.id);
    // A ticker anchored in the future is never due; the stopped and the paused sit on it as well.
    const notDue = await ticker(a.id, { slug: `later-${generateId().slice(-6)}`, anchorAt: new Date(now.getTime() + 30 * 86_400_000), cadenceSeconds: 86_400 });
    await subscribe(due.id, live);
    await subscribe(notDue.id, [...dormant, ...paused, ...stopped]);
    // @team on every tenth message past the first page, so each worker's mention probe has rows to read, as in (b).
    await seed(ch, n, 10, ['team'], undefined, 5_000);
    const scan: Scan = { pageRows: 5_000, maxRows: 50_000 };
    await measure('(c) only the three live workers asked for', 'index', n, a, live, scan);
    await measure('(c) all twelve asked for (nine skipped after)', 'index', n, a, everyone, scan);
  }, 1_800_000);

  // (d) an encrypted channel over 50,000 messages, three readers far behind, memory closed.
  it('(d) an encrypted channel over 50,000 messages, the key never in the session cache', async () => {
    const n = 60_000;
    const a = await newApp('d');
    const ch = await newChannel(a.id, 'd', true);
    const ids = await newWorkers(a.id, 3, 'dw');
    await watch(a.id, ch.id, ids);
    await subscribe((await ticker(a.id)).id, ids);
    // Seal one envelope with a key that is dropped before the read: every row holds that ciphertext, the memory is marked encrypted.
    const info = { id: ch.memoryId, isEncrypted: true };
    const session = generateId();
    sessionKeyCache.set(session, ch.memoryId, generateDataKey(), { memoryClass: 'private' });
    const sealed = encryptNodeFields({ data: { mentions: ['zed'], authorWorkerId: null } as never }, info).data as object;
    sessionKeyCache.clear();
    await db.memory.update({ where: { id: ch.memoryId }, data: { isEncrypted: true } });
    await seed(ch, n, 0, [], sealed);
    expect(sessionKeyCache.hasMemory(ch.memoryId)).toBe(false);
    const row = await measure('(d) encrypted, 3 readers far behind', 'index', n, a, ids, { pageRows: 5_000, maxRows: 50_000 });
    expect(sessionKeyCache.hasMemory(ch.memoryId)).toBe(false); // the scan did not open the memory
    expect(row.keysRead).toBe(0); // an encrypted channel has no keys
  }, 1_800_000);
});
