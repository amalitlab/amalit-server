/**
 * #7092 — what a stall-evaluator pass asks of the server for wakes and check status, per worker and per App.
 *
 * Every pass derives the due wakes of every App's workers twice (dark workers, dark team). These pin the parts of that
 * cost that grew with the wrong thing: a statement per worker, a full set of check-status reads for an App nobody is
 * working in, and a message scan that one reader far behind made read everyone's old mentions. The answers are the ones
 * given before, except in the last case, where the scan used to stop before it reached the waiting message. Rows read and
 * timings are measured on a production-sized seed (the pull request), not here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { collectRegisterRows, collectWorkersRegisterRows } from '../../../platform/lib/resolveRegister.js';
import { computeDueWakes, WAKE_SCAN_MAX_ROWS_PER_CHANNEL, WAKE_SCAN_ROWS_PER_CHANNEL } from '../tickers/dueWakes.js';
import { evaluateDarkWorkers } from './darkWorker.js';
import { evaluateTeamDark } from './teamDark.js';

const now = new Date('2026-12-17T06:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

type App = { id: string; organizationId: string | null; ownerUserId: string | null };
let org: { id: string; urn: string };
let agentId: string;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Cost', urn: `cost-${suffix}.test` }, select: { id: true, urn: true } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } })).id;
});

async function makeApp(name: string, workers: number): Promise<{ app: App; ids: string[] }> {
  const app = await db.app.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  return { app, ids: await addWorkers(app.id, workers) };
}
async function addWorkers(appId: string, n: number, from = 0): Promise<string[]> {
  const ids: string[] = [];
  for (let i = from; i < from + n; i++) {
    ids.push((await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: `W${i}`, slug: `w${i}` } })).id);
  }
  return ids;
}
async function makeChannel(appId: string, name: string) {
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge' } });
  return (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name, createdBy: null as never })).channel;
}
const preview = (client: PrismaClient, app: App, workerIds: string[], scan?: { pageRows: number; maxRows: number; mentionSearch?: 'index' | 'walk' }) =>
  computeDueWakes({ ctx: { db: client, roles: [] } as unknown as Context, app, reader: { manager: true, userId: null }, requester: { userId: 'platform' }, workerIds, first: 200, now, preview: true, ...(scan ? { scan } : {}) });

const MARKER_SQL = `SELECT 'statements-marker' AS tag`;
/**
 * How many statements `run` sends to the database. The engine reports a statement just after it answers, in the order the
 * statements answered, so a marker statement sent once `run` is done is reported after every statement of `run`: the count
 * is complete when the marker's report arrives (a signal, not a quiet wait of some length), and the marker is not counted
 * (#8102 item 3). The marker is told apart by its text.
 */
async function statements(run: (client: PrismaClient) => Promise<unknown>): Promise<number> {
  const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  let n = 0;
  let reported!: () => void;
  const markerReported = new Promise<void>((resolve) => { reported = resolve; });
  (client as any).$on('query', (e: { query: string }) => {
    if (e.query.includes(MARKER_SQL)) reported();
    else n++;
  });
  try {
    await run(client);
    await client.$queryRawUnsafe(MARKER_SQL);
    await markerReported;
    return n;
  } finally {
    await client.$disconnect();
  }
}

describe('#8156 — the engine reports statements in the order they answered (what `statements` waits on)', () => {
  it('reports slow statements sent together in answer order, not in send order', async () => {
    // A pool wider than the statements, so all of them are in flight at once and the slowest is sent first.
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('connection_limit', '6');
    const client = new PrismaClient({ datasourceUrl: url.toString(), log: [{ emit: 'event', level: 'query' }] });
    const reported: string[] = [];
    (client as any).$on('query', (e: { query: string }) => {
      const tag = /order-probe-(\w+)/.exec(e.query)?.[1];
      if (tag) reported.push(tag);
    });
    try {
      const sent = [['slow', 0.6], ['middle', 0.3], ['fast', 0.05]] as const;
      await Promise.all(sent.map(([tag, secs]) => client.$queryRawUnsafe(`SELECT pg_sleep(${secs})::text, 'order-probe-${tag}'`)));
      await client.$queryRawUnsafe(MARKER_SQL);
      expect(reported).toEqual(['fast', 'middle', 'slow']);
    } finally {
      await client.$disconnect();
    }
  });
});

describe('#3628 — the wake read judges installations in a few statements however many Agents there are', () => {
  it('the registers of workers of five Agents take as many statements as those of one', async () => {
    const app = (await db.app.create({ data: { organizationId: org.id, name: 'multi', urn: `${org.urn}:multi` }, select: { id: true } })).id;
    const mk = async (n: number) => {
      const agent = await db.agent.create({ data: { organizationId: org.id, name: `M${n}`, urn: `${org.urn}:m${n}`, visibility: 'ORGANIZATION' } });
      await db.appAgent.create({ data: { appId: app, agentId: agent.id } });
      return (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app, agentId: agent.id, name: `M${n}`, slug: `m${n}` } })).id;
    };
    const one = [await mk(0)];
    const five = [...one, await mk(1), await mk(2), await mk(3), await mk(4)];
    const few = await statements((c) => collectWorkersRegisterRows(c as never, one));
    const many = await statements((c) => collectWorkersRegisterRows(c as never, five));
    expect(many).toBe(few);
  });

  it('the same for Agents installed only by derivation (the roles an installed Agent imports)', async () => {
    const app = (await db.app.create({ data: { organizationId: org.id, name: 'derived', urn: `${org.urn}:derived` }, select: { id: true } })).id;
    const parent = await db.agent.create({ data: { organizationId: org.id, name: 'Parent', urn: `${org.urn}:parent`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app, agentId: parent.id } });
    const mk = async (n: number) => {
      const agent = await db.agent.create({ data: { organizationId: org.id, name: `D${n}`, urn: `${org.urn}:d${n}`, visibility: 'ORGANIZATION' } });
      await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: agent.id, activatedAt: new Date(), revokedAt: null } });
      await db.agentImport.create({ data: { parentAgentId: parent.id, importedAgentId: agent.id, position: 100 + n, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: agent.id } });
      return (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app, agentId: agent.id, name: `D${n}`, slug: `d${n}` } })).id;
    };
    const one = [await mk(0)];
    const five = [...one, await mk(1), await mk(2), await mk(3), await mk(4)];
    expect((await collectWorkersRegisterRows(db, five)).size).toBe(5);
    const few = await statements((c) => collectWorkersRegisterRows(c as never, one));
    const many = await statements((c) => collectWorkersRegisterRows(c as never, five));
    expect(many).toBe(few);
  });
});

describe('#7092 — statements do not follow the number of workers, nor the Apps nobody works in', () => {
  it('the due wakes of twelve workers take as many statements as those of two', async () => {
    const { app, ids } = await makeApp('team', 2);
    const two = await statements((c) => preview(c, app, ids));
    ids.push(...(await addWorkers(app.id, 10, 2)));
    expect(await statements((c) => preview(c, app, ids))).toBe(two);
  });

  it('an App with no open session costs the dark-worker step at most 8 statements', async () => {
    await makeApp('a0', 2);
    const one = await statements((c) => evaluateDarkWorkers(c, now));
    for (let i = 1; i <= 4; i++) await makeApp(`a${i}`, 2);
    const five = await statements((c) => evaluateDarkWorkers(c, now));
    expect((five - one) / 4).toBeLessThanOrEqual(8);
  });

  it('and the dark-team step reads the check status only of an App with an open session', async () => {
    const { ids } = await makeApp('a', 2);
    const idle = await statements((c) => evaluateTeamDark(c, now));
    await db.session.create({ data: { id: generateId(), workerId: ids[0]!, startedAt: ago(5), updatedAt: ago(1) } });
    expect(await statements((c) => evaluateTeamDark(c, now))).toBeGreaterThan(idle);
  });

  it('whose lead\'s unacknowledged wake it still finds without one', async () => {
    const { app, ids } = await makeApp('idle', 2);
    const [lead, report] = ids as [string, string];
    await db.worker.update({ where: { id: report }, data: { reportsToWorkerId: lead } });
    const channel = await makeChannel(app.id, 'idle');
    await db.registerEntry.create({ data: { appId: app.id, channelId: channel.id, attendeeWorkerId: lead, role: 'BOTH' } });
    await say(channel, ['w0'], ago(90));
    const raised = await evaluateTeamDark(db, now);
    expect(raised).toHaveLength(1);
    expect((await db.agentTeamEvent.findUniqueOrThrow({ where: { id: raised[0]! } })).payload).toMatchObject({ reason: 'wake-unacked', oldestWakeAgeSeconds: 90 * 60 });
  });
});

describe('#8102 — the statement counter counts every statement of the run and nothing else', () => {
  it('counts exactly the statements sent, one by one and at once, and not its own marker', async () => {
    expect(await statements(async () => undefined)).toBe(0);
    expect(await statements((c) => c.$queryRaw`SELECT 1`)).toBe(1);
    expect(await statements(async (c) => { for (let i = 0; i < 5; i++) await c.$queryRaw`SELECT ${i}::int`; })).toBe(5);
    expect(await statements((c) => Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => c.$queryRaw`SELECT ${i}::int`)))).toBe(8);
  });
});

describe('#7092 — the registers of many workers, read at once, are the ones read one by one', () => {
  it('by worker, agent and everyone, App over organization, with other owners\' and deleted rows left out', async () => {
    const a = await makeApp('a', 3);
    const b = await makeApp('b', 2);
    const other = await db.agent.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: a.app.id, agentId: other.id } }); // #3628: a worker reads the App's register through an INSTALLED Agent
    const own = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: a.app.id, agentId: other.id, name: 'O', slug: 'o' } });
    const ch = await Promise.all(['c1', 'c2', 'c3', 'c4'].map((n) => makeChannel(a.app.id, n)));
    const row = (i: number, data: Record<string, unknown>) => db.registerEntry.create({ data: { channelId: ch[i]!.id, role: 'BOTH', ...data } as never });
    const A = { appId: a.app.id }, B = { appId: b.app.id }, O = { organizationId: org.id };
    // c1: every level at once; the strongest wins. c2: the App's and another App's. c3: org-wide. c4: only excluded rows.
    await row(0, { ...O }); await row(0, { ...O, attendeeAgentId: agentId }); await row(0, { ...A }); await row(0, { ...A, attendeeAgentId: agentId }); await row(0, { ...A, attendeeWorkerId: a.ids[0] });
    await row(1, { ...A, role: 'POST' }); await row(1, { ...B, attendeeAgentId: agentId });
    await row(2, { ...O }); await row(2, { ...O, attendeeAgentId: other.id }); await row(2, { ...B, mentionOnly: true });
    await row(3, { ...A, deletedAt: now }); await row(3, { ...A, attendeeWorkerId: a.ids[1], deletedAt: now });

    const ids = [...a.ids, own.id, ...b.ids];
    const many = await collectWorkersRegisterRows(db, [...ids, 'no-such-worker']);
    expect([...many.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) expect(many.get(id)).toEqual((await collectRegisterRows(db, { workerId: id }))!.rows);
    expect(many.get(a.ids[0]!)!.length).toBe(3); // not an empty comparison
  });
});

async function say(channel: { id: string; memoryId: string }, mentions: string[], at: Date): Promise<void> {
  const { lastSeq } = await db.channel.update({ where: { id: channel.id }, data: { lastSeq: { increment: 1 } }, select: { lastSeq: true } });
  await db.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `chats:team:messages:${lastSeq}`, name: `${lastSeq}`, nodeType: 'chat-message', messageChannelId: channel.id, seq: lastSeq, data: { mentions }, createdAt: at } });
}

describe('#7092 — readers far behind do not hide the others\' mentions', () => {
  const scan = { pageRows: 5, maxRows: 20 };
  const due = async (app: App, ids: string[]) => new Map((await preview(db as never, app, ids, scan)).wakes.map((w) => [w.workerId, w]));
  async function chat(workers: number) {
    const { app, ids } = await makeApp('chat', workers);
    const channel = await makeChannel(app.id, 'chat');
    await db.registerEntry.create({ data: { appId: app.id, channelId: channel.id, role: 'BOTH' } });
    return { app, ids, channel };
  }
  const readTo = (workerId: string, channelId: string, seq: number) => db.channelReadState.create({ data: { workerId, channelId, lastSeenSeq: seq } });
  const allTicker = async (app: App, workerIds: string[]) => {
    const t = await db.ticker.create({ data: { appId: app.id, name: 'all', slug: 'all', tickCode: 'tick.all', cadenceSeconds: 3600, anchorAt: ago(60 * 24), relevance: 'ALL', ownerWorkerId: workerIds[0]! } });
    for (const workerId of workerIds) await db.tickerSubscription.create({ data: { tickerId: t.id, workerId, createdAt: ago(60 * 24) } });
  };

  it('old mentions of a worker who has read them do not use up the scan before its new one is reached', async () => {
    const { app, ids, channel } = await chat(2);
    for (let i = 0; i < 40; i++) await say(channel, ['w0'], ago(600 - i));
    await readTo(ids[0]!, channel.id, 40);
    expect((await due(app, ids)).size).toBe(0); // control: neither has anything due
    await say(channel, ['w0'], ago(45));
    const wakes = await due(app, ids);
    expect([...wakes.keys()]).toEqual([ids[0]]);
    expect(wakes.get(ids[0]!)).toMatchObject({ wake: { unreadMentions: 1 }, timing: { anchorAt: ago(45) } });
  });

  it('nor do the ordinary messages that readers with an ALL ticker, spread over the backlog, are due for', async () => {
    const { app, ids, channel } = await chat(6);
    const current = ids[0]!;
    await allTicker(app, ids.slice(1));
    for (let i = 0; i < 60; i++) await say(channel, [], ago(600 - i));
    for (const [i, id] of ids.slice(1).entries()) await readTo(id, channel.id, i * 10);
    await readTo(current, channel.id, 60);
    await say(channel, ['w0'], ago(45));
    expect((await due(app, ids)).get(current)?.timing.anchorAt).toEqual(ago(45));
  });

  it('nor does the ordinary message that makes a reader\'s own ticker due hide that reader\'s later mention', async () => {
    const { app, ids, channel } = await chat(1);
    await allTicker(app, ids);
    for (let i = 0; i < 40; i++) await say(channel, [], ago(600 - i));
    await say(channel, ['w0'], ago(45));
    expect((await due(app, ids)).get(ids[0]!)?.wake.reasons.map((r) => r.kind)).toEqual(['MENTION', 'TICK']);
  });

  // #7169: the search reads the index of mention keys; the walk per worker is the reference it must equal.
  it('and the search of the mention keys finds what a walk per worker finds, for one worker, a few and many', async () => {
    const { app, ids, channel } = await chat(10);
    await allTicker(app, ids.slice(0, 4));
    const post = async (data: object) => {
      await say(channel, [], ago(300));
      await db.node.updateMany({ where: { messageChannelId: channel.id, seq: (await db.channel.findUniqueOrThrow({ where: { id: channel.id } })).lastSeq! }, data: { data } });
    };
    for (let i = 0; i < 6; i++) await post({ mentions: [] });
    for (let round = 0; round < 3; round++) {
      for (const [i, id] of ids.entries()) {
        await post({ mentions: [`w${i}`], authorWorkerId: id }); // its own
        if (i % 3 !== 2) await post({ mentions: [`w${i}`, `w${(i + 1) % ids.length}`], authorWorkerId: ids[(i + 2) % ids.length] });
      }
      for (const stamp of [{}, { broadcastWakes: true }, { broadcastWakes: true, managerPost: true }, { broadcastWakes: 'true' }]) {
        for (const tag of ['all', 'team']) {
          await post({ mentions: [tag], ...stamp });
          await post({ mentions: [tag], teamTagsVersion: 1, teamBroadcastWorkerIds: [], ...stamp });
        }
      }
      await post({ mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [ids[1], ids[5]] });
      await post({ teamTagsVersion: 1, teamBroadcastWorkerIds: [ids[6]] });
      await post({ mentions: ['w3'], teamTagsVersion: 1 });
      for (const odd of [{}, { mentions: null }, { mentions: 'w4' }, { mentions: { w4: 1 } }, { mentions: [], teamBroadcastWorkerIds: 'x' }]) await post(odd);
    }
    for (const [i, id] of ids.entries()) if (i % 2) await readTo(id, channel.id, i * 7);
    for (const workerIds of [ids.slice(0, 1), ids.slice(4, 4 + 3), ids]) {
      for (const maxRows of [1, 20, 60, 10_000]) {
        const read = async (mentionSearch?: 'walk') => (await preview(db as never, app, workerIds, { pageRows: 5, maxRows, ...(mentionSearch ? { mentionSearch } : {}) })).wakes;
        const each = await read('walk');
        expect(each.length).toBeGreaterThan(0);
        expect(await read()).toEqual(each);
      }
    }
  }, 30_000); // #7235: about 300 sequential writes and 24 preview reads ran 5079 ms under train 141's load (the 5 s default)

  // #8102 item 1: the two `DISTINCT ON`s of the mention search (dueWakes.ts `searchMessages`).
  // A message can reach one worker through two keys (its token and its id, both named) and can reach two workers; without the
  // inner `DISTINCT ON (p.i, f.id)` the same message takes two of a worker's `perProbe` slots and pushes the next one out, and
  // without the outer `DISTINCT ON (q.seq, q.id)` a message that reaches two workers is returned twice.
  const named = (workerId: string, ...tokens: string[]) => ({ mentions: tokens, teamTagsVersion: 1, teamBroadcastWorkerIds: [workerId] });
  async function post(channel: { id: string; memoryId: string }, data: object) {
    await say(channel, [], ago(300));
    await db.node.updateMany({ where: { messageChannelId: channel.id, seq: (await db.channel.findUniqueOrThrow({ where: { id: channel.id } })).lastSeq! }, data: { data } });
  }

  it('a message that names a worker by token and by id is one message of its search, not two (inner DISTINCT ON)', async () => {
    const { app, ids, channel } = await chat(1);
    for (let i = 0; i < 4; i++) await say(channel, [], ago(400 - i)); // a first page of chatter, full at pageRows 2
    for (let i = 0; i < 3; i++) await post(channel, named(ids[0]!, 'w0', 'w0'));
    // One watcher, so `perProbe` is maxRows: two slots. Each of the three messages is found through two keys.
    const wakes = (await preview(db as never, app, ids, { pageRows: 2, maxRows: 2 })).wakes;
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ workerId: ids[0], wake: { unreadMentions: 2 } });
  });

  it('a message that names two workers is one message for each, not two (outer DISTINCT ON)', async () => {
    const { app, ids, channel } = await chat(2);
    for (let i = 0; i < 4; i++) await say(channel, [], ago(400 - i));
    await post(channel, { mentions: ['w0', 'w1'] });
    await post(channel, { mentions: ['w0', 'w1'] });
    const wakes = (await preview(db as never, app, ids, { pageRows: 2, maxRows: 20 })).wakes;
    expect(wakes.map((w) => w.workerId).sort()).toEqual([...ids].sort());
    for (const w of wakes) expect(w.wake.unreadMentions, w.workerId).toBe(2);
  });

  // #8102 item 2: the limits a request really runs at, not only the small ones the other cases use.
  it('the scan limits are 5,000 rows a page and 50,000 a channel', () => {
    expect([WAKE_SCAN_ROWS_PER_CHANNEL, WAKE_SCAN_MAX_ROWS_PER_CHANNEL]).toEqual([5_000, 50_000]);
  });

  it('at 5,000 rows a page and 50,000 a channel, a mention behind a full first page is found, and the answer is the small limits\'', async () => {
    const { app, ids, channel } = await chat(2);
    const filler = Array.from({ length: WAKE_SCAN_ROWS_PER_CHANNEL + 100 }, (_, i) => ({ id: generateId(), memoryId: channel.memoryId, loc: `chats:team:messages:${i + 1}`, name: `${i + 1}`, nodeType: 'chat-message', messageChannelId: channel.id, seq: i + 1, data: { mentions: [] }, createdAt: ago(1_000 - i / 10) }));
    await db.node.createMany({ data: filler as never });
    await db.channel.update({ where: { id: channel.id }, data: { lastSeq: filler.length } });
    await say(channel, ['w0'], ago(45)); // behind more than a full page of chatter at 5,000
    const real = { pageRows: WAKE_SCAN_ROWS_PER_CHANNEL, maxRows: WAKE_SCAN_MAX_ROWS_PER_CHANNEL };
    const atReal = (await preview(db as never, app, ids, real)).wakes;
    expect(atReal.map((w) => w.workerId)).toEqual([ids[0]]);
    expect(atReal[0]).toMatchObject({ wake: { unreadMentions: 1 }, timing: { anchorAt: ago(45) } });
    expect(await preview(db as never, app, ids)).toEqual(await preview(db as never, app, ids, real)); // the default is the real limits
    const walked = (await preview(db as never, app, ids, { ...real, mentionSearch: 'walk' })).wakes;
    expect(walked).toEqual(atReal);
  }, 60_000);

  it('a read for a few workers and a read for many both search the mention keys, in one statement', async () => {
    const { app, ids, channel } = await chat(8);
    for (let i = 0; i < 6; i++) await say(channel, [], ago(300));
    const walks = async (workerIds: string[]) => {
      const sent: string[] = [];
      await statements((client) => { (client as any).$on('query', (e: { query: string }) => sent.push(e.query)); return preview(client, app, workerIds, scan); });
      return { search: sent.filter((q) => q.includes('jsonb_to_recordset') && q.includes('nodes n')).length, keys: sent.filter((q) => q.includes('chat_message_mention_keys x')).length };
    };
    expect(await walks(ids.slice(1))).toEqual({ search: 1, keys: 1 });
    expect(await walks(ids)).toEqual({ search: 1, keys: 1 });
  });
});
