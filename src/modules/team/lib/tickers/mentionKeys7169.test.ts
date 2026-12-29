/**
 * #7169 — the wake engine's mention search reads an index of mention keys instead of walking the team channel from the
 * position of the watcher furthest behind.
 *
 * The keys live in `chat_message_mention_keys`, kept by triggers on `nodes` (prisma/chat-message-mention-key-invariants.sql).
 * These pin: the table stays exact through every write a message goes through; an encrypted channel has no keys; only a
 * chat message's write fires the triggers; the search reads as many rows however long the backlog; and the read fails
 * loudly when the triggers are not live. That the search returns what the walk returns is pinned in
 * src/modules/team/lib/agentTasks/stallPassCost7092.test.ts.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { computeDueWakes, mentionKeyOf } from './dueWakes.js';
import { encryptNodeFields } from '../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { suiteRoleCapabilities } from '../../../../shared/test/roleCapabilities.js';

// #8028: one test counts the write function's calls through track_functions, a superuser-only setting (ROLE_SKIPS).
const caps = await suiteRoleCapabilities();

const now = new Date('2026-12-18T12:00:00Z');
type App = { id: string; organizationId: string | null; ownerUserId: string | null };
let org: { id: string; urn: string };
let agentId: string;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Keys', urn: `keys-${suffix}.test` }, select: { id: true, urn: true } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } })).id;
});

async function makeChannel(name: string) {
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge' } });
  return (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name, createdBy: null as never })).channel;
}
async function post(channel: { id: string; memoryId: string }, data: object, at = now): Promise<{ id: string; seq: number }> {
  const { lastSeq } = await db.channel.update({ where: { id: channel.id }, data: { lastSeq: { increment: 1 } }, select: { lastSeq: true } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `chats:team:messages:${lastSeq}`, name: `${lastSeq}`, nodeType: 'chat-message', messageChannelId: channel.id, seq: lastSeq, data: data as never, createdAt: at } });
  return { id: node.id, seq: lastSeq! };
}

/** What the table holds, one line per row. */
async function table(): Promise<string[]> {
  const rows = await db.$queryRaw<{ channel_id: string; key: string; seq: number; node_id: string }[]>`SELECT channel_id, key, seq, node_id FROM chat_message_mention_keys`;
  return rows.map((r) => `${r.channel_id} ${r.seq} ${r.node_id} ${r.key}`).sort();
}

/**
 * A key as the table stores it: the value itself up to 512 bytes, its md5 beyond that, so that no value a message can carry
 * makes a key too long for the btree (about 2.7 kB) and fails the message's own write (blind seat on #7181).
 */
const key = (kind: 't' | 'w', v: string): string =>
  Buffer.byteLength(v, 'utf8') <= 512 ? `${kind}:${v}` : `${kind}#${createHash('md5').update(v, 'utf8').digest('hex')}`;

/**
 * The keys of a stored envelope, written from the wake engine's predicate (`probeMatches` in dueWakes.ts and
 * `mentionReachSql`), not from the SQL function under test: a string mention; a team tag's worker; a broadcast.
 */
function keysOf(d: Record<string, unknown>): string[] {
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const v1 = d.teamTagsVersion === 1;
  const out = new Set<string>(strings(d.mentions).map((t) => key('t', t)));
  if (v1 && Array.isArray(d.teamBroadcastWorkerIds)) for (const w of strings(d.teamBroadcastWorkerIds)) out.add(key('w', w));
  if (Array.isArray(d.mentions)) {
    const m = strings(d.mentions);
    if (v1) {
      if (d.broadcastWakes === true && m.includes('all')) { out.add('b:immediate'); out.add('b:mention'); }
    } else if (m.includes('all') || m.includes('team')) {
      out.add('b:mention');
      // The search reads the older stamp as text: a boolean true and the string "true" both stamp it.
      if (d.broadcastWakes === true || d.broadcastWakes === 'true') out.add('b:immediate');
    }
  }
  return [...out];
}

/** What the table must hold: the keys of every live chat message that has a channel and a seq. */
async function expected(): Promise<string[]> {
  const nodes = await db.node.findMany({
    where: { nodeType: 'chat-message', deletedAt: null, messageChannelId: { not: null }, seq: { not: null } },
    select: { id: true, seq: true, messageChannelId: true, data: true },
  });
  return nodes.flatMap((n) => keysOf((n.data ?? {}) as Record<string, unknown>).map((k) => `${n.messageChannelId} ${n.seq} ${n.id} ${k}`)).sort();
}

describe('#7169 — the mention keys stay exact', () => {
  it('through a post, an edit of its mentions, a delete and an undelete, a move to another channel and a hard delete', async () => {
    const a = await makeChannel('a');
    const b = await makeChannel('b');
    const m = await post(a, { mentions: ['w0', 'all'], broadcastWakes: true });
    await post(a, { mentions: [] });
    expect(await table()).toEqual([`${a.id} ${m.seq} ${m.id} b:immediate`, `${a.id} ${m.seq} ${m.id} b:mention`, `${a.id} ${m.seq} ${m.id} t:all`, `${a.id} ${m.seq} ${m.id} t:w0`]);
    expect(await table()).toEqual(await expected());

    await db.node.update({ where: { id: m.id }, data: { data: { mentions: ['w1'] } } });
    expect(await table()).toEqual([`${a.id} ${m.seq} ${m.id} t:w1`]);

    await db.node.update({ where: { id: m.id }, data: { deletedAt: now } });
    expect(await table()).toEqual([]);
    await db.node.update({ where: { id: m.id }, data: { deletedAt: null } });
    expect(await table()).toEqual([`${a.id} ${m.seq} ${m.id} t:w1`]);

    await db.node.update({ where: { id: m.id }, data: { messageChannelId: b.id, seq: 7 } });
    expect(await table()).toEqual([`${b.id} 7 ${m.id} t:w1`]);
    await db.node.update({ where: { id: m.id }, data: { messageChannelId: null } });
    expect(await table()).toEqual([]);
    await db.node.update({ where: { id: m.id }, data: { messageChannelId: a.id } });
    expect(await table()).toEqual([`${a.id} 7 ${m.id} t:w1`]);

    await db.node.update({ where: { id: m.id }, data: { nodeType: 'record' } });
    expect(await table()).toEqual([]);
    await db.node.update({ where: { id: m.id }, data: { nodeType: 'chat-message' } });
    expect(await table()).toEqual(await expected());

    await db.node.delete({ where: { id: m.id } });
    expect(await table()).toEqual([]);
    expect(await expected()).toEqual([]);
  });

  it('for every envelope the wake engine reads, old and new, stamped or not, and malformed', async () => {
    const a = await makeChannel('a');
    const envelopes: object[] = [
      { mentions: ['w0', 'w1', 'w0'] },
      { mentions: ['team'] }, { mentions: ['all'], broadcastWakes: true }, { mentions: ['team'], broadcastWakes: 'true' }, { mentions: ['all'], broadcastWakes: false },
      { mentions: ['all'], teamTagsVersion: 1, teamBroadcastWorkerIds: [] }, { mentions: ['all'], teamTagsVersion: 1, broadcastWakes: true },
      { mentions: ['team'], teamTagsVersion: 1, broadcastWakes: true }, { mentions: ['all'], teamTagsVersion: 1, broadcastWakes: 'true' },
      { mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: ['wa', 'wb'] }, { teamTagsVersion: 1, teamBroadcastWorkerIds: ['wc'] },
      { mentions: ['w3'], teamBroadcastWorkerIds: ['wd'] }, { teamTagsVersion: 2, teamBroadcastWorkerIds: ['we'] },
      {}, { mentions: null }, { mentions: 'w4' }, { mentions: { w4: 1 } }, { mentions: [4, null, ['w5'], 'w6'] }, { mentions: [], teamBroadcastWorkerIds: 'x' },
    ];
    for (const d of envelopes) await post(a, d);
    const rows = await table();
    expect(rows).toEqual(await expected());
    // Not an empty comparison: each kind of key is there.
    for (const k of ['t:w0', 't:w6', 'w:wa', 'w:wc', 'b:immediate', 'b:mention']) expect(rows.some((r) => r.endsWith(` ${k}`))).toBe(true);
    for (const k of ['w:wd', 'w:we', 't:w4', 't:w5', 't:4']) expect(rows.some((r) => r.endsWith(` ${k}`))).toBe(false);
  });

  it('for a mention and a team-tag worker of any length: a long one is keyed by its md5, and the write goes through', async () => {
    const a = await makeChannel('a');
    // Incompressible, as a real token can be: a btree compresses a long repeated string under its limit.
    const long = Array.from({ length: 94 }, (_, i) => createHash('md5').update(String(i)).digest('hex')).join('');
    const wide = 'é'.repeat(300); // 600 bytes in 300 characters: the bound is in bytes
    const edge = 'y'.repeat(512);
    await post(a, { mentions: [long, wide, edge, 'w0'] });
    await post(a, { mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [long, 'wa'] });
    const rows = await table();
    expect(rows).toEqual(await expected());
    for (const k of [key('t', long), key('t', wide), `t:${edge}`, 't:w0', key('w', long), 'w:wa']) expect(rows.some((r) => r.endsWith(` ${k}`))).toBe(true);
    expect(key('t', long)).toMatch(/^t#[0-9a-f]{32}$/);
    expect(key('t', wide)).toMatch(/^t#[0-9a-f]{32}$/);
  });

  it('an encrypted channel has no keys', async () => {
    const e = await makeChannel('e');
    const info = { id: e.memoryId, isEncrypted: true };
    sessionKeyCache.set(generateId(), e.memoryId, generateDataKey(), { memoryClass: 'private' });
    await db.memory.update({ where: { id: e.memoryId }, data: { isEncrypted: true } });
    const sealed = (d: object) => encryptNodeFields({ data: d as never }, info).data as object;
    // A token with a '-', which the standard base64 alphabet (A-Z a-z 0-9 + / =) that encryptNodeFields writes never holds
    // (base64url does hold it, and is not what is written here): the ciphertext check below cannot match by chance.
    await post(e, sealed({ mentions: ['sealed-w0', 'all'], broadcastWakes: true }));
    await post(e, sealed({ mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: ['wa'] }));
    expect(JSON.stringify(await db.node.findMany({ where: { messageChannelId: e.id }, select: { data: true } }))).not.toContain('sealed-w0');
    expect(await db.node.count({ where: { messageChannelId: e.id } })).toBeGreaterThan(1);
    // The control: the same envelope in a plaintext channel has its keys, so an empty table above is not triggers that never ran.
    const plain = await makeChannel('plain');
    const twin = await post(plain, { mentions: ['sealed-w0', 'all'], broadcastWakes: true });
    expect(await table()).toEqual(['b:immediate', 'b:mention', 't:all', 't:sealed-w0'].map((k) => `${plain.id} ${twin.seq} ${twin.id} ${k}`));
  });

  /**
   * The other writes of a node, in one transaction that is rolled back: a `record` with the channel, the seq and the
   * envelope of a message (insert, update, soft-delete, restore, delete), then a real chat message as the control. Calls
   * `check` after the others and after the control; the counter of the function's calls is `calls()`.
   */
  const otherWrites = async (check: (stage: 'others' | 'control', calls: () => Promise<number>, client: Client) => Promise<void>, track: boolean) => {
    const defs = await db.$queryRaw<{ tgname: string }[]>`
      SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.nodes'::regclass AND tgname LIKE 'chat_message_mention_keys_%' ORDER BY tgname`;
    expect(defs.map((d) => d.tgname)).toEqual(['chat_message_mention_keys_delete', 'chat_message_mention_keys_insert', 'chat_message_mention_keys_update']);
    const channel = await makeChannel('a');
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    // The calls of the function so far in this transaction (the transaction's own counter needs no stats flush).
    const calls = async () => Number((await client.query<{ n: string | null }>(
      `SELECT pg_stat_get_xact_function_calls('public.hadron_chat_message_mention_keys_write'::regproc) AS n`)).rows[0]!.n ?? 0);
    const insert = (id: string, type: string, seq: number) => client.query(
      `INSERT INTO nodes (id, memory_id, loc, name, node_type, message_channel_id, seq, data, created_at, updated_at)
       VALUES ($1, $2, $3, $3, $4, $5, $6, '{"mentions":["w0","all"],"broadcastWakes":true}', now(), now())`,
      [id, channel.memoryId, `chats:team:other:${id}`, type, channel.id, seq]);
    try {
      await client.query('BEGIN');
      // Only the count of calls needs track_functions, which only a superuser may set (PGC_SUSET).
      if (track) await client.query("SET LOCAL track_functions = 'pl'");
      // Not a chat message, though it has the channel, the seq and the envelope of one.
      const other = generateId();
      await insert(other, 'record', 1);
      await client.query(`UPDATE nodes SET data = '{"mentions":["w1"]}', seq = 2, deleted_at = now() WHERE id = $1`, [other]);
      await client.query(`UPDATE nodes SET deleted_at = NULL, message_channel_id = NULL WHERE id = $1`, [other]);
      await client.query(`DELETE FROM nodes WHERE id = $1`, [other]);
      await check('others', calls, client);
      // The control: a chat message's write does leave keys, so the zeros above are not a table that cannot move.
      await insert(generateId(), 'chat-message', 3);
      await check('control', calls, client);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  };
  const keyCount = async (client: Client) => (await client.query('SELECT count(*)::int AS n FROM chat_message_mention_keys')).rows[0]!.n;

  // #8238 item 8.F3: the table assertions need no superuser, so they run under the merge train's role too.
  it('only a chat message fires the triggers: a write of any other node leaves the table alone', async () => {
    await otherWrites(async (stage, _calls, client) => { expect(await keyCount(client)).toBe(stage === 'others' ? 0 : 4); }, false);
  });

  it.skipIf(!caps.superuser)('only a chat message fires the triggers: a write of any other node never calls the write function', async () => {
    await otherWrites(async (stage, calls) => { expect(await calls()).toBe(stage === 'others' ? 0 : 1); }, true);
  });

  it('a key over 512 bytes is judged in bytes, not characters: 300 two-byte characters are keyed by md5, in the search as in the table', async () => {
    const wide = '\u00e9'.repeat(300); // 600 bytes, 300 characters: `v.length <= 512` would keep it whole
    expect(wide.length).toBeLessThan(512);
    const md5 = createHash('md5').update(wide, 'utf8').digest('hex');
    expect(mentionKeyOf('t', wide)).toBe(`t#${md5}`);
    expect(mentionKeyOf('w', wide)).toBe(`w#${md5}`);
    // The search probes with what the table stores: the SQL function the triggers use gives the same key, either side of the bound.
    const edge = '\u00e9'.repeat(256); // 512 bytes: kept whole
    const over = `${edge}a`; // 513 bytes
    for (const v of [wide, edge, over, 'w0']) {
      for (const kind of ['t', 'w'] as const) {
        const [{ k }] = await db.$queryRaw<{ k: string }[]>`SELECT hadron_chat_message_mention_key(${kind}, ${v}) AS k`;
        expect(mentionKeyOf(kind, v)).toBe(k);
      }
    }
    expect(mentionKeyOf('t', edge)).toBe(`t:${edge}`);
    expect(mentionKeyOf('t', over)).toMatch(/^t#[0-9a-f]{32}$/);
  });

  it('the migration carries the invariants verbatim, after the lock and before the one-statement fill; post-push applies them', () => {
    const sql = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
    const migration = sql('migrations/20261218130000_chat_message_mention_keys/migration.sql');
    const invariants = sql('chat-message-mention-key-invariants.sql');
    expect(migration).toContain(invariants);
    const lock = migration.indexOf('LOCK TABLE nodes IN SHARE ROW EXCLUSIVE MODE;');
    const fill = migration.indexOf('INSERT INTO chat_message_mention_keys');
    expect(lock).toBeGreaterThan(0);
    expect(migration.indexOf(invariants)).toBeGreaterThan(lock);
    expect(fill).toBeGreaterThan(migration.indexOf(invariants) + invariants.length - 1);
    expect(migration.match(/INSERT INTO chat_message_mention_keys/g)).toHaveLength(1);
    expect(migration).not.toMatch(/[│─╭╮╰╯]/);
    // A busy nodes table defers the migration to the next boot (HDPRF, #3770), as #6254's migration does, instead of
    // queueing every node write behind a lock that waits.
    const timeout = migration.indexOf("SET LOCAL lock_timeout = '10s';");
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(lock);
    expect(migration.slice(lock)).toMatch(/^LOCK TABLE nodes IN SHARE ROW EXCLUSIVE MODE;\s*EXCEPTION\s+WHEN lock_not_available OR deadlock_detected THEN\s+RAISE EXCEPTION [^;]*USING ERRCODE = 'HDPRF'/);
    expect(sql('post-push.sql')).toContain('\\ir chat-message-mention-key-invariants.sql');
  });

  it('takes no lock on nodes stronger than the SHARE ROW EXCLUSIVE its fill holds: readers of nodes never wait for it', async () => {
    // DROP TRIGGER takes ACCESS EXCLUSIVE, which would block every read of nodes until the fill commits (blind seat on #7181).
    const invariants = readFileSync(new URL('../../../../../prisma/chat-message-mention-key-invariants.sql', import.meta.url), 'utf8');
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(invariants);
      const { rows } = await client.query<{ mode: string }>(
        `SELECT mode FROM pg_locks WHERE locktype = 'relation' AND relation = 'public.nodes'::regclass AND pid = pg_backend_pid() ORDER BY mode`);
      expect(rows.map((r) => r.mode)).toEqual(['ShareRowExclusiveLock']);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});

describe('#7169 — the mention search', () => {
  async function chat(workers: number) {
    const app = await db.app.create({ data: { organizationId: org.id, name: 'chat', urn: `${org.urn}:chat` }, select: { id: true, organizationId: true, ownerUserId: true } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    const ids: string[] = [];
    for (let i = 0; i < workers; i++) ids.push((await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: `W${i}`, slug: `w${i}` } })).id);
    const channel = await makeChannel('chat');
    await db.registerEntry.create({ data: { appId: app.id, channelId: channel.id, role: 'BOTH' } });
    return { app, ids, channel };
  }
  const scan = { pageRows: 5, maxRows: 20 };
  const preview = (client: unknown, app: App, workerIds: string[]) =>
    computeDueWakes({ ctx: { db: client, roles: [] } as unknown as Context, app, reader: { manager: true, userId: null }, requester: { userId: 'platform' }, workerIds, first: 200, now, preview: true, scan });

  /**
   * The rows the mention search reads: the read is run on a client that logs its statements, and the search statement
   * (the one that unpacks the probes) is run again under EXPLAIN ANALYZE. Its rows read are, for every scan of `nodes` or
   * of the key table, the rows it returned plus the rows its filter removed, times its loops.
   */
  async function rowsRead(app: App, ids: string[]): Promise<{ rows: number; wakes: string[] }> {
    const base = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    const sent: { text: string; values: unknown[] }[] = [];
    const client = base.$extends({ query: { $queryRaw: ({ args, query }) => { sent.push(args as never); return query(args); } } });
    try {
      const r = await preview(client, app, ids);
      const search = sent.filter((q) => q.text.includes('jsonb_to_recordset') && q.text.includes('nodes n'));
      expect(search).toHaveLength(1);
      const [plan] = await base.$queryRawUnsafe<{ 'QUERY PLAN': unknown }[]>(`EXPLAIN (ANALYZE, FORMAT JSON) ${search[0]!.text}`, ...search[0]!.values);
      let rows = 0;
      const walk = (node: Record<string, any>) => {
        if (node['Relation Name'] === 'nodes' || node['Relation Name'] === 'chat_message_mention_keys') rows += ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1);
        for (const c of node.Plans ?? []) walk(c);
      };
      walk((plan!['QUERY PLAN'] as any[])[0].Plan);
      return { rows, wakes: r.wakes.map((w) => w.workerId).sort() };
    } finally {
      await base.$disconnect();
    }
  }

  it.each([
    ['the watcher furthest behind is never mentioned', 'someone-else'],
    // Its own mentions behind its position are not read either: the key lookup starts at its position (LOCAL seat on #7181).
    ['the watcher that is mentioned has been mentioned throughout the backlog it has read', 'w1'],
  ])('reads as many rows behind a backlog of 400 messages as behind one of 100, when %s', async (_case, odd) => {
    const run = async (backlog: number) => {
      await cleanDb(db);
      org = await db.organization.create({ data: { name: 'Keys', urn: `keys-${generateId().slice(-8)}.test` }, select: { id: true, urn: true } });
      agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } })).id;
      const { app, ids, channel } = await chat(2);
      // W0 has read nothing and nobody mentions it; W1 has read the backlog and is mentioned after it. Neither has a ticker.
      await db.$executeRaw`INSERT INTO nodes (id, memory_id, loc, name, node_type, message_channel_id, seq, data, created_at, updated_at)
        SELECT md5(random()::text || g), ${channel.memoryId}, 'chats:team:messages:' || g, g::text, 'chat-message', ${channel.id}, g,
               -- every other message an unstamped broadcast: it reaches a ticker subscriber, never a mention that wakes at once
               jsonb_build_object('mentions', jsonb_build_array(CASE WHEN g % 2 = 0 THEN 'team' ELSE ${odd} END)), ${now}, ${now}
        FROM generate_series(1, ${backlog}) g`;
      await db.channel.update({ where: { id: channel.id }, data: { lastSeq: backlog } });
      await db.channelReadState.create({ data: { workerId: ids[1]!, channelId: channel.id, lastSeenSeq: backlog } });
      for (let i = 0; i < 3; i++) await post(channel, { mentions: ['w1'] }, new Date(now.getTime() - 60_000));
      // The plans counted are the ones tables of a real size get, with statistics, as in production: a key table of a few
      // hundred rows is rightly read whole, in one run and not the other, and the count would measure that instead of the
      // search. So another channel holds 2,000 mentions in both runs, and both tables are analyzed.
      const other = await makeChannel('other');
      await db.$executeRaw`INSERT INTO nodes (id, memory_id, loc, name, node_type, message_channel_id, seq, data, created_at, updated_at)
        SELECT md5('o' || random()::text || g), ${other.memoryId}, 'chats:team:messages:' || g, g::text, 'chat-message', ${other.id}, g,
               jsonb_build_object('mentions', jsonb_build_array('w0', 'w1', 'team')), ${now}, ${now}
        FROM generate_series(1, 2000) g`;
      await db.$executeRawUnsafe('ANALYZE nodes, chat_message_mention_keys');
      return { ...(await rowsRead(app, ids)), w1: ids[1]! };
    };
    const small = await run(100);
    const large = await run(400);
    expect(small.wakes).toEqual([small.w1]);
    expect(large.wakes).toEqual([large.w1]);
    expect(large.rows).toBe(small.rows);
    expect(large.rows).toBeGreaterThan(0);
    expect(large.rows).toBeLessThan(50);
  }, 60_000);

  it('#8827: a nameless worker is never woken by a name mention; a named one beside it still is', async () => {
    const { app, ids, channel } = await chat(2);
    const nameless = ids[0]!;
    await db.worker.update({ where: { id: nameless }, data: { name: null } });
    // A Worker that never had a name (W3's install-made one): no name history either. #8884: a name it gave up would
    // still reach it until another took it, which the next test pins.
    await db.workerName.deleteMany({ where: { workerId: nameless } });
    const slug = (await db.worker.findUniqueOrThrow({ where: { id: nameless }, select: { slug: true } })).slug;
    await post(channel, { mentions: ['w0', slug, nameless.toLowerCase(), 'w1'] });
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[1]]);
  });

  it('#8884: a name a worker gave up still wakes it until another worker takes the name', async () => {
    const { app, ids, channel } = await chat(2);
    await db.worker.update({ where: { id: ids[0]! }, data: { name: 'Renamed' } });
    await post(channel, { mentions: ['w0'] });
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[0]]);
    await db.worker.update({ where: { id: ids[1]! }, data: { name: 'W0' } });
    await post(channel, { mentions: ['w0'] });
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[1]]);
  });

  it('finds the mention of a worker whose token is longer than a key holds, through the keys', async () => {
    const { app, ids, channel } = await chat(1);
    // Over the 512 bytes a key holds as it is, under the btree limit that keeps a worker's name (workers_app_name_uniq).
    const name = `W${Array.from({ length: 22 }, (_, i) => createHash('md5').update(String(i)).digest('hex')).join('')}`;
    await db.worker.update({ where: { id: ids[0]! }, data: { name } });
    for (let i = 0; i < 8; i++) await post(channel, { mentions: ['someone-else'] });
    await post(channel, { mentions: [name.toLowerCase()] });
    expect(await table()).toContainEqual(expect.stringMatching(/ t#[0-9a-f]{32}$/));
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[0]]);
  });

  it('wakes no one for a key row whose message is elsewhere, or behind the watcher: each row found is judged on its live message', async () => {
    // The triggers keep the table exact, so these rows are forged by hand: what a stale key would look like (security seat on #7181).
    const { app, ids, channel } = await chat(2);
    const elsewhere = await makeChannel('elsewhere');
    const old = await post(channel, { mentions: ['w1'] });
    for (let i = 0; i < 8; i++) await post(channel, { mentions: ['someone-else'] });
    await db.channelReadState.create({ data: { workerId: ids[1]!, channelId: channel.id, lastSeenSeq: 9 } });
    for (let i = 0; i < 8; i++) await post(channel, { mentions: ['someone-else'] });
    // A message of another channel, at a seq past the watcher's position here: only the lookup's channel check turns it away.
    for (let i = 0; i < 12; i++) await post(elsewhere, { mentions: ['someone-else'] });
    const away = await post(elsewhere, { mentions: ['w1'] });
    expect(away.seq).toBeGreaterThan(9);
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([]);
    await db.$executeRaw`INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id)
      VALUES (${channel.id}, 't:w1', 12, ${old.id}), (${channel.id}, 't:w1', ${away.seq}, ${away.id})`;
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([]);
  });

  it('fails loudly, and never walks instead, when the triggers that keep the keys are not live', async () => {
    const { app, ids, channel } = await chat(2);
    for (let i = 0; i < 8; i++) await post(channel, { mentions: ['someone-else'] });
    await post(channel, { mentions: ['w1'] });
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[1]]);
    await db.$executeRawUnsafe('ALTER TABLE nodes DISABLE TRIGGER chat_message_mention_keys_update');
    try {
      await expect(preview(db, app, ids)).rejects.toThrow(/MENTION_KEYS_NOT_LIVE/);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE nodes ENABLE TRIGGER chat_message_mention_keys_update');
    }
    // A trigger enabled for replicas only does not fire in an ordinary session: it is not live either.
    await db.$executeRawUnsafe('ALTER TABLE nodes ENABLE REPLICA TRIGGER chat_message_mention_keys_insert');
    try {
      await expect(preview(db, app, ids)).rejects.toThrow(/MENTION_KEYS_NOT_LIVE: .*chat_message_mention_keys_insert/);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE nodes ENABLE TRIGGER chat_message_mention_keys_insert');
    }
    await db.$executeRawUnsafe('ALTER TABLE chat_message_mention_keys RENAME TO chat_message_mention_keys_gone');
    try {
      await expect(preview(db, app, ids)).rejects.toThrow(/chat_message_mention_keys/);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE chat_message_mention_keys_gone RENAME TO chat_message_mention_keys');
    }
    expect((await preview(db, app, ids)).wakes.map((w) => w.workerId)).toEqual([ids[1]]);
  });
});
