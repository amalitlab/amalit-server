/**
 * #7106 — the host poller's reads, per page and per acknowledgement rather than per worker and per batch.
 *
 * `deliveryBatches` used to read, for every worker of the page, its register, its channels, its read positions and its
 * delivered marks (seven statements each), and every acknowledged batch read the caller's and the holder's whole reading
 * right again. These pin that a page costs the same statements whatever its number of workers, that an acknowledgement
 * reads the reading right once however many batches it carries, and that the answer is the one the per-worker read gave
 * (`oneByOne` below is that read, as it stood on main at 6e7e6ddf30), for several callers and holders. Rows and timings
 * are measured on a production-shaped copy (the pull request), not here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { Prisma, PrismaClient } from '../../../../../generated/prisma/index.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../../platform/lib/chatRoot.js';
import { collectRegisterRows } from '../../../../platform/lib/resolveRegister.js';
import { mentionTokenOf } from '../../../../platform/lib/mentionToken.js';
import { mentionReachSql } from '../../../../platform/lib/mentionReach.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import * as accessHelpers from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { deliveryReadersMemo, loadDeliveryEligibility, type EligibleDeliveryWorker } from '../../../lib/tickers/deliveryBatch.js';
import { holderAccess, mayRead, type AppLike } from '../../../lib/tickers/dueWakes.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { expandRulesToMembers } from '../../../../platform/test/expandRules.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let app: AppLike & { urn: string };
let otherApp: { id: string };
let agentId: string;
let manager: { id: string };
let hostKey: { id: string };
let n = 0;

const userCtx = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as Context;
const keyCtx = (client: Context['db'] = db): Context =>
  ({ workerCredential: null, db: client, appId: app.id, appKeyId: hostKey.id, organizationId: org.id, roles: [] }) as Context;

async function user(roles: string[] = ['READER'], orgRole?: 'ADMIN' | 'READER') {
  const u = await db.user.create({ data: { githubId: 82_000_000 + (++n) + Math.floor(Math.random() * 100_000) * 100, githubUsername: `hp-${generateId().slice(-8)}`, roles: roles as never }, select: { id: true } });
  if (orgRole) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: orgRole } });
  return u;
}

type Ch = { id: string; memoryId: string; loc: string; chatRootNodeId: string };
async function channelIn(memory: { id: string }, loc: string): Promise<Ch> {
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc, name: loc, createdBy: manager.id });
  return { id: made.channel.id, memoryId: memory.id, loc, chatRootNodeId: made.rootId };
}
async function say(ch: Ch, body: string, mentions: string[] = []) {
  const enc = await getMemoryEncryptionInfo(db, ch.memoryId);
  return appendChatMessage(db, { id: ch.chatRootNodeId, memoryId: ch.memoryId, loc: ch.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: ch.memoryId, loc: `${ch.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: ch.id, content: body, createdAt: new Date(Date.now() - 3600_000), data: { authorName: 'Ada', mentions } } }),
    { asChannel: true });
}
async function worker(name: string, heldByUserId: string | null = null) {
  const made = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: `${name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'x'}-${generateId().slice(-6)}`, heldByUserId }, select: { id: true, name: true } });
  await expandRulesToMembers(db); // #8887: a rule written before the Worker exists names it only once the member rows are made again
  return made;
}
async function register(workers: Array<{ id: string }>) {
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 60, workers: workers.map((w) => ({ worker: w.id, family: 'claude', worktrees: [] })) } }, keyCtx());
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Poller', urn: `poller-${s}.example` }, select: { id: true, urn: true } });
  manager = await user(['READER'], 'ADMIN');
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, userCtx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } }); // #3628: a worker reads the App's register through an INSTALLED Agent
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  hostKey = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'attention:deliver' }, userCtx(manager.id));
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, userCtx(manager.id));
});

/** The App's shared channel: every worker of the App watches it. */
async function teamChannel(): Promise<Ch> {
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const ch = await channelIn(memory, 'chats:team');
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: ch.id, role: 'BOTH' } });
  return ch;
}

/** How many statements `run` sends to the database through the client it is given. */
async function statements(run: (client: PrismaClient) => Promise<unknown>): Promise<number> {
  const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  let count = 0;
  (client as any).$on('query', () => { count++; });
  try {
    await run(client);
    for (let seen = -1; seen !== count;) { seen = count; await new Promise((r) => setTimeout(r, 250)); }
    return count;
  } finally {
    await client.$disconnect();
  }
}

/** The per-worker read as it stood on main at 6e7e6ddf30 (loadDeliveryEligibility + loadDeliveryChannelPolicy), the oracle. */
async function oneByOne(ctx: Context, hostId: string): Promise<EligibleDeliveryWorker[]> {
  const registration = await db.hostRegistration.findFirst({ where: { appId: app.id, hostId, lostAt: null }, select: { id: true } });
  if (!registration) return [];
  const workers = await db.worker.findMany({
    where: { appId: app.id, retiredAt: null, launchableVia: { some: { registrationId: registration.id } } },
    orderBy: { id: 'asc' }, take: 21, select: { id: true, name: true, heldByUserId: true },
  });
  const callerIds = await accessHelpers.getAccessibleMemoryIds(ctx);
  const holderCache = new Map<string, Set<string> | 'all' | null>();
  const out: EligibleDeliveryWorker[] = [];
  for (const w of workers.slice(0, 20)) {
    const token = mentionTokenOf(w.name);
    if (!token) continue;
    const rows = (await collectRegisterRows(db, { workerId: w.id }))?.rows ?? [];
    const channelIds = [...new Set(rows.filter((r) => r.role !== 'POST').map((r) => r.channelId))];
    if (channelIds.length === 0) continue;
    const holder = w.heldByUserId ? await holderAccess(ctx, app, w.heldByUserId, holderCache) : 'all';
    const channels = (await db.channel.findMany({
      where: { id: { in: channelIds }, deletedAt: null },
      select: { id: true, memoryId: true, lastSeq: true, incarnation: true, memory: { select: { isEncrypted: true } } },
    })).filter((c) => !c.memory.isEncrypted && callerIds.includes(c.memoryId) && mayRead(holder, c.memoryId));
    const [seen, delivered] = await Promise.all([
      db.channelReadState.findMany({ where: { workerId: w.id, channelId: { in: channelIds } }, select: { channelId: true, lastSeenSeq: true } }),
      db.workerDeliveryChannel.findMany({ where: { workerId: w.id, channelId: { in: channelIds } } }),
    ]);
    const list: EligibleDeliveryWorker['channels'] = [];
    for (const ch of channels) {
      const d = delivered.find((x) => x.channelId === ch.id);
      const mark = d && d.channelIncarnation === ch.incarnation ? d.deliveredThroughSeq : 0;
      const lo = Math.max(seen.find((x) => x.channelId === ch.id)?.lastSeenSeq ?? 0, mark);
      if (ch.lastSeq <= lo) continue;
      list.push({ channelId: ch.id, incarnation: ch.incarnation, mark, lo,
        predicate: Prisma.sql`n.message_channel_id = ${ch.id}
          AND n.node_type = 'chat-message' AND n.deleted_at IS NULL AND n.seq > ${lo}
          AND (n.data -> 'authorWorkerId') IS DISTINCT FROM ${JSON.stringify(w.id)}::jsonb
          AND ${mentionReachSql(Prisma.sql`n.data`, Prisma.sql`${[token]}::text[]`)}` });
    }
    out.push({ workerId: w.id, workerName: w.name!, token, channels: list });
  }
  return out;
}

/** Comparable form: channels in id order (the renderer orders by channel and seq, so their order decides nothing). */
const plain = (ws: EligibleDeliveryWorker[]) => ws.map((w) => ({
  workerId: w.workerId, workerName: w.workerName, token: w.token,
  channels: [...w.channels].sort((a, b) => a.channelId.localeCompare(b.channelId))
    .map((c) => ({ channelId: c.channelId, incarnation: c.incarnation, mark: c.mark, lo: c.lo, sql: c.predicate.sql, values: c.predicate.values })),
}));

describe('#7106 — a page of workers costs the same statements however many workers it holds', () => {
  it('the eligibility of twelve workers takes as many statements as that of two, with the same two holders', async () => {
    await teamChannel();
    // Held workers take the holder path (a reading right per distinct holder, per page): the same two holders in both pages.
    const holders = [await user(['READER'], 'READER'), await user(['READER'], 'READER')];
    for (const h of holders) await db.appMember.create({ data: { appId: app.id, userId: h.id, role: 'member' } });
    const held = (i: number) => (i % 3 === 2 ? null : holders[i % 3]!.id);
    const ws = [await worker('W0', held(0)), await worker('W1', held(1))];
    await register(ws);
    const two = await statements((c) => loadDeliveryEligibility({ ctx: keyCtx(c), app, hostId: 'orca1' }));
    for (let i = 2; i < 12; i++) ws.push(await worker(`W${i}`, held(i)));
    await register(ws);
    const twelve = await statements((c) => loadDeliveryEligibility({ ctx: keyCtx(c), app, hostId: 'orca1' }));
    // Counted through the client the read was given (loadDeliveryEligibility reads ctx.db), so never 0 = 0.
    expect(two).toBeGreaterThan(0);
    expect(twelve).toBe(two);
    const page = await loadDeliveryEligibility({ ctx: keyCtx(), app, hostId: 'orca1' });
    expect(page.workers).toHaveLength(12);
  });
});

// #9449: a matrix of callers by holders, seeded and read through the real gates: five callers and four kinds of holder. Measured on an idle host
// the test takes 1.0 to 1.4 s alone; with eight copies of this file running at once beside 24 busy loops on 32 cores it takes 2.4 to 2.7 s;
// in CI shard 12 of #9399 it ran past 5 s, which could not be reproduced here. Its time is setup and database round trips (not told apart),
// which a saturated shard stretches, so it gets its own limit (about 10 times the idle time, far below a hang), not a change to the global one.
const SETUP_MATRIX_TIMEOUT_MS = 15_000;
describe('#7106 — the page read gives every worker the channels and marks the per-worker read gave it', () => {
  it('for a host key, an org admin, a member, an outsider and a platform admin as caller; members, outsiders, admins and nobody as holders', async () => {
    const team = await teamChannel();
    const member = await user(['READER'], 'READER');
    const outsider = await user(['READER']);
    const platformAdmin = await user(['ADMIN']);
    // The member and the platform admin take part in the App (they may drive its workers); the outsider does not.
    for (const u of [member, platformAdmin]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
    const knowledge = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:know`, name: 'know', class: 'knowledge' } });
    const know = await channelIn(knowledge, 'chats:know');
    const otherMemory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:other-shared`, name: 'other', class: 'app', appId: otherApp.id, sharedMemoryOfAgentId: agentId } });
    const other = await channelIn(otherMemory, 'chats:other');
    const side = await channelIn({ id: team.memoryId }, 'chats:side');
    const gone = await channelIn({ id: team.memoryId }, 'chats:gone');
    for (const ch of [team, know, other, side, gone]) for (let i = 0; i < 3; i++) await say(ch, `m${i}`, ['kit', 'mo', 'ox', 'ad', 'nob']);
    await db.channel.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });

    const kit = await worker('Kit');
    const mo = await worker('Mo', member.id);
    const mo2 = await worker('Mo2', member.id);
    const ox = await worker('Ox', outsider.id);
    const ad = await worker('Ad', platformAdmin.id);
    const nob = await worker('!!!');
    const quiet = await worker('Quiet');
    // Watched beyond the App's channel: the knowledge channel (caller-dependent), another App's, a side channel, a gone one.
    const row = (ch: Ch, w: { id: string }, role = 'BOTH') => db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: ch.id, attendeeWorkerId: w.id, role: role as never } });
    for (const w of [kit, mo, ox, ad, nob]) await row(know, w);
    await row(other, ad); await row(side, mo); await row(side, kit); await row(gone, mo2);
    await row(know, mo2, 'POST');
    // Marks: Kit has read the team channel to 2; Mo was delivered through 2 in an older incarnation (starts over); Mo2 through 1 now;
    // Ad has read all of the side channel it does not watch and of the team channel.
    await db.channelReadState.create({ data: { id: generateId(), workerId: kit.id, channelId: team.id, lastSeenSeq: 2 } });
    await db.workerDeliveryChannel.create({ data: { workerId: mo.id, channelId: team.id, channelIncarnation: 99, deliveredThroughSeq: 2, deliveredAt: new Date() } });
    await db.workerDeliveryChannel.create({ data: { workerId: mo2.id, channelId: team.id, channelIncarnation: 1, deliveredThroughSeq: 1, deliveredAt: new Date() } });
    await db.channelReadState.create({ data: { id: generateId(), workerId: ad.id, channelId: team.id, lastSeenSeq: 3 } });
    await register([kit, mo, mo2, ox, ad, nob, quiet]);
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: side.id, attendeeWorkerId: quiet.id, role: 'POST' } });

    const callers: Array<[string, Context]> = [
      ['host key', keyCtx()],
      ['org admin', userCtx(manager.id)],
      ['member', userCtx(member.id)],
      ['outsider', userCtx(outsider.id)],
      ['platform admin', userCtx(platformAdmin.id, ['ADMIN'])],
    ];
    let channelsSeen = 0;
    for (const [label, ctx] of callers) {
      const page = await loadDeliveryEligibility({ ctx: { ...ctx }, app, hostId: 'orca1' });
      const oracle = await oneByOne({ ...ctx }, 'orca1');
      expect(plain(page.workers), label).toEqual(plain(oracle));
      channelsSeen += page.workers.reduce((k, w) => k + w.channels.length, 0);
    }
    // Not an empty comparison: workers with channels, workers left without, and a worker ('!!!') with no token left out.
    const asKey = await loadDeliveryEligibility({ ctx: keyCtx(), app, hostId: 'orca1' });
    expect(asKey.workers.map((w) => w.workerName)).not.toContain('!!!');
    expect(asKey.workers.find((w) => w.workerId === kit.id)!.channels.length).toBeGreaterThan(0);
    expect(asKey.workers.find((w) => w.workerId === ox.id)!.channels).toEqual([]);
    expect(channelsSeen).toBeGreaterThan(5);
    // Mo2's mark is kept, Mo's (older incarnation) is not.
    expect(asKey.workers.find((w) => w.workerId === mo2.id)!.channels.find((c) => c.channelId === team.id)!.mark).toBe(1);
    expect(asKey.workers.find((w) => w.workerId === mo.id)!.channels.find((c) => c.channelId === team.id)!.mark).toBe(0);
  }, SETUP_MATRIX_TIMEOUT_MS);
});

describe('#7106 — an acknowledgement reads the reading right once, however many batches it carries', () => {
  it('acknowledging two batches asks the shared gate as often as acknowledging one, and both move', async () => {
    const team = await teamChannel();
    const ws = [await worker('Kit'), await worker('Mo'), await worker('Ox')];
    await register(ws);
    await say(team, 'hello all', ['kit', 'mo', 'ox']);
    const batches = (await Q.deliveryBatches({}, { appRef: app.id }, keyCtx())).batches as Array<{ id: string }>;
    expect(batches).toHaveLength(3);
    const gate = vi.spyOn(accessHelpers, 'getAccessibleMemoryIds');
    try {
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [batches[0]!.id] }, keyCtx())).toEqual({ acknowledged: 1, unchanged: 0 });
      const one = gate.mock.calls.length;
      gate.mockClear();
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [batches[1]!.id, batches[2]!.id] }, keyCtx())).toEqual({ acknowledged: 2, unchanged: 0 });
      expect(one).toBeGreaterThan(0);
      expect(gate.mock.calls.length).toBe(one);
    } finally {
      gate.mockRestore();
    }
    expect(await db.workerDeliveryChannel.count({ where: { channelId: team.id } })).toBe(3);
  });
});

describe('#7106 — the session arm reads the reading right once per acknowledgement too', () => {
  it('a worker acknowledging its own two batches asks the shared gate as often as for one, holder included', async () => {
    const team = await teamChannel();
    await db.appMember.create({ data: { appId: app.id, userId: manager.id, role: 'member' } });
    // The holder is not the caller, so the caller's set standing in for the holder's would show as a missing holder read.
    const holder = await user(['READER'], 'READER');
    await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
    const kit = await worker('Kit', holder.id);
    await register([kit]);
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId } as never, select: { id: true } });
    const selfCtx = (): Context => ({ ...userCtx(manager.id), appId: app.id, sessionId: session.id }) as Context;
    const selfBatch = async () => {
      const page = await Q.deliveryBatches({}, { appRef: app.id }, selfCtx());
      expect(page.batches).toHaveLength(1);
      return page.batches[0].id as string;
    };
    await say(team, 'one', ['kit']);
    const first = await selfBatch();
    const gate = vi.spyOn(accessHelpers, 'getAccessibleMemoryIds');
    try {
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [first] }, selfCtx())).toEqual({ acknowledged: 1, unchanged: 0 });
      const one = gate.mock.calls.length;
      // The caller's right and the holder's, each read exactly once.
      expect(gate.mock.calls.map(([c]) => (c as Context).userId).sort()).toEqual([manager.id, holder.id].sort());
      gate.mockClear();
      await say(team, 'two', ['kit']);
      const second = await selfBatch();
      await say(team, 'three', ['kit']);
      const third = await selfBatch();
      gate.mockClear();
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [second, third] }, selfCtx())).toEqual({ acknowledged: 2, unchanged: 0 });
      expect(gate.mock.calls.length).toBe(one);
    } finally {
      gate.mockRestore();
    }
    expect((await db.workerDeliveryChannel.findUniqueOrThrow({ where: { workerId_channelId: { workerId: kit.id, channelId: team.id } } })).deliveredThroughSeq).toBe(3);
  });
});

describe('#7106 — reading rights read in one transaction are never used in another', () => {
  it('the memo reads again for a new context and returns the same rights within one', async () => {
    await teamChannel();
    const readersFor = deliveryReadersMemo();
    const first = keyCtx();
    const held = await readersFor(first);
    expect(held.callerIds.length).toBeGreaterThan(0);
    expect(await readersFor(first)).toBe(held);
    const next = keyCtx();
    const again = await readersFor(next);
    expect(again).not.toBe(held);
    expect(again.ctx).toBe(next);
    expect(again.holderCache).not.toBe(held.holderCache);
  });

  it('an acknowledgement asks the gate with its transaction context, a new one for every transaction, never the request context', async () => {
    const team = await teamChannel();
    const ws = [await worker('Kit'), await worker('Mo')];
    await register(ws);
    await say(team, 'hello', ['kit', 'mo']);
    const batches = (await Q.deliveryBatches({}, { appRef: app.id }, keyCtx())).batches as Array<{ id: string }>;
    const gate = vi.spyOn(accessHelpers, 'getAccessibleMemoryIds');
    const request = keyCtx();
    try {
      await M.acknowledgeDeliveryBatches({}, { batchIds: [batches[0]!.id] }, request);
      await M.acknowledgeDeliveryBatches({}, { batchIds: [batches[1]!.id] }, request);
      const asked = gate.mock.calls.map(([c]) => c as Context);
      expect(asked).toHaveLength(2);
      for (const c of asked) { expect(c === request).toBe(false); expect(c.db === db).toBe(false); }
      expect(asked[0] === asked[1]).toBe(false);
    } finally {
      gate.mockRestore();
    }
  });
  it('a transaction run twice in one acknowledgement reads the rights again in its second attempt', async () => {
    const team = await teamChannel();
    await register([await worker('Kit')]);
    await say(team, 'hello', ['kit']);
    const [batch] = (await Q.deliveryBatches({}, { appRef: app.id }, keyCtx())).batches as Array<{ id: string }>;
    // A client whose $transaction runs the body twice: the first attempt runs it in full and is then rolled back (as a
    // serialization failure would), the second commits. The acknowledgement path has no retry of its own; this is the
    // retry a wrapper would make, and the memo must not carry the first attempt's rights into the second.
    let attempts = 0;
    const retrying = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, opts?: object) => {
            await db.$transaction(async (tx) => { attempts++; await fn(tx); throw new Error('rolled back'); }, opts).catch(() => undefined);
            return db.$transaction(async (tx) => { attempts++; return fn(tx); }, opts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Context['db'];
    const request = keyCtx(retrying);
    const gate = vi.spyOn(accessHelpers, 'getAccessibleMemoryIds');
    try {
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [batch!.id] }, request)).toEqual({ acknowledged: 1, unchanged: 0 });
      expect(attempts).toBe(2);
      const asked = gate.mock.calls.map(([c]) => c as Context);
      expect(asked).toHaveLength(2);
      expect(asked[0] === asked[1]).toBe(false);
      for (const c of asked) expect(c === request).toBe(false);
    } finally {
      gate.mockRestore();
    }
  });
});
