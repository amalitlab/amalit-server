/**
 * #7107 — `teamHealth` serves the stall evaluator's last pass (Logan, team chat #189401): the portal's banner polled the read
 * every 15 s per tab, and each call ran the whole wake engine again (about 1.1 s and 128 statements on a 130-worker App).
 *
 * - SAME ANSWER: a read inside two cadences of a pass returns that pass's workers with each age advanced to the read, which
 *   is what a live derivation at the read returns while nothing changed; `asOf` is the pass, `live` false.
 * - SERVED, NOT DERIVED: a wake that appears after the pass is not in the answer until the next pass (the ruling's bound).
 * - FALLBACK: no pass, or one older than two cadences, derives the state for the read, `live` true, logged; never silent.
 * - The episode and the window are read at the read; the access gate is unchanged (the outsider is refused as before).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { evaluateTeamDark, forgetTeamHealthPasses, teamDarkOf, teamHealthView, TEAM_HEALTH_PASS_MAX_AGE_MS } from './teamDark.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MIN = 60_000;
const T0 = new Date();
const after = (minutes: number) => new Date(T0.getTime() + minutes * MIN);
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let app: { id: string };
let user: { id: string };
let outsider: { id: string };
let agent: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
const w: Record<string, { id: string }> = {};
const ctx = (userId = user.id): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

const darkEvents = () => db.agentTeamEvent.findMany({ where: { appId: app.id, type: 'team.dark' }, orderBy: { createdAt: 'asc' } });
const recoveredEvents = () => db.agentTeamEvent.findMany({ where: { appId: app.id, type: 'team.recovered' }, orderBy: { createdAt: 'asc' } });
type Episode = { id: string; eventId: string; recoveredEventId: string | null; openedAt: Date; endedAt: Date | null };
const episodes = () => db.$queryRaw<Episode[]>`
  SELECT id, event_id AS "eventId", recovered_event_id AS "recoveredEventId", opened_at AS "openedAt", ended_at AS "endedAt"
  FROM team_dark_episodes WHERE app_id = ${app.id} ORDER BY opened_at, id`;
const health = (c = ctx()) => Q.teamHealth({}, { appRef: app.id }, c);

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'td-org', urn: `td-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 97_700 + Math.floor(Math.random() * 1000), githubUsername: `td-${suffix}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { id: generateId(), githubId: 96_700 + Math.floor(Math.random() * 1000), githubUsername: `tdo-${suffix}`, roles: ['READER'] } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const [name, role] of [['Cora', 'coordinator'], ['Liam', 'engineer'], ['Tove', 'engineer']] as const) {
    w[name] = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), role, heldByUserId: user.id, heldAt: new Date() },
      select: { id: true },
    });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w[name].id, role: 'BOTH' } });
  }
  // #6738: a worker counts on its own account when it is a LEAD (someone reports to it), never by its role name. Cora is the
  // lead of this team; Liam and Tove report to her and lead no one.
  await db.worker.updateMany({ where: { id: { in: [w.Liam.id, w.Tove.id] } }, data: { reportsToWorkerId: w.Cora.id } });
});

async function say(body: string, mentions: string[]) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { mentions } } }),
    { asChannel: true });
}
/** A live session started `startedMinAgo` minutes before T0 and last driven at `touched` (default: never since the start). */
const bind = (name: string, o: { startedMinAgo?: number; touched?: Date } = {}) => {
  const startedAt = new Date(T0.getTime() - (o.startedMinAgo ?? 120) * MIN);
  return db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: w[name].id, agentId: agent.id, type: 'DEVELOPER', startedAt, updatedAt: o.touched ?? startedAt } });
};
/** The worker checks the team channel past every message: the wake is acknowledged (a check moves the marks that make it due). */
const ackWake = async (name: string, at: Date) => {
  const where = { workerId: w[name].id, channelId: channel.id };
  const n = await db.channelReadState.updateMany({ where, data: { lastSeenSeq: 1_000_000, lastCheckedAt: at } });
  if (n.count === 0) await db.channelReadState.create({ data: { ...where, appId: app.id, lastSeenSeq: 1_000_000, lastCheckedAt: at } });
};


const appRow = () => db.app.findUniqueOrThrow({ where: { id: app.id }, select: { id: true, organizationId: true, ownerUserId: true, teamDarkWindowSeconds: true } });
const SEC = 1000;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  forgetTeamHealthPasses();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());
const fallbackLogged = () => warn.mock.calls.some((c: unknown[]) => String(c[0]).startsWith('[team-health] no evaluator pass for App ' + app.id));

describe('#7107 teamHealth serves the evaluator\'s last pass', () => {
  it('same answer as a live derivation at the read, ages advanced; asOf is the pass, live false, nothing logged', async () => {
    await bind('Cora', { touched: after(-5) });
    await bind('Liam', { touched: after(-5) });
    await say('hello @cora', ['cora']);
    await say('and @tove', ['tove']);
    const pass = after(40);
    await evaluateTeamDark(db, pass);
    for (const later of [0, 1, 59, 60, 119, 120]) {
      const at = new Date(pass.getTime() + later * SEC);
      const served = await teamHealthView(db, await appRow(), at);
      const live = await teamDarkOf(db, await appRow(), at);
      expect(served.live, `+${later} s`).toBe(false);
      expect(served.asOf.getTime(), `+${later} s`).toBe(pass.getTime());
      expect(served.workers, `+${later} s`).toEqual(live.workers);
      expect(served.workers.filter((x) => x.oldestWakeAgeSeconds !== null).length, 'some ages to advance').toBeGreaterThan(0);
      expect(served.windowSeconds).toBe(live.windowSeconds);
    }
    expect(fallbackLogged()).toBe(false);
  });

  it('a wake that appears after the pass shows at the next pass, not before (the read derives nothing)', async () => {
    await bind('Cora', { touched: after(-5) });
    const pass = after(40);
    await evaluateTeamDark(db, pass);
    await say('late @liam', ['liam']);
    const at = new Date(pass.getTime() + 30 * SEC);
    const liam = (h: { workers: Array<{ workerId: string; oldestWakeAgeSeconds: number | null }> }) => h.workers.find((x) => x.workerId === w.Liam.id)!.oldestWakeAgeSeconds;
    expect(liam(await teamDarkOf(db, await appRow(), at)), 'live sees the new wake').not.toBeNull();
    expect(liam(await teamHealthView(db, await appRow(), at)), 'the served pass does not').toBeNull();
    await evaluateTeamDark(db, at);
    expect(liam(await teamHealthView(db, await appRow(), at)), 'the next pass does').not.toBeNull();
  });

  it('the episode and the window are read at the read, not from the pass', async () => {
    await bind('Cora', { touched: after(-5) });
    await say('hello @cora', ['cora']);
    await evaluateTeamDark(db, after(40));
    await db.app.update({ where: { id: app.id }, data: { teamDarkWindowSeconds: 3600 } });
    await db.$executeRaw`UPDATE team_dark_episodes SET ended_at = opened_at WHERE app_id = ${app.id}`;
    const h = await teamHealthView(db, await appRow(), new Date(after(40).getTime() + 10 * SEC));
    expect(h.live).toBe(false);
    expect(h.windowSeconds).toBe(3600);
    expect(h.dark).toBe(false);
    expect(h.episodeStart).toBeNull();
  });
});

describe('#7107 one App\'s pass never answers another', () => {
  it('two Apps, one pass: each read answers exactly its own App\'s workers, from the pass', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await db.appAgent.create({ data: { appId: other.id, agentId: agent.id } });
    const solo = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: other.id, agentId: agent.id, name: 'Solo', slug: 'solo', role: 'engineer' },
      select: { id: true },
    });
    const at = after(40);
    await evaluateTeamDark(db, at);
    const row = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true, teamDarkWindowSeconds: true } });
    const mine = await teamHealthView(db, await row(app.id), at);
    const theirs = await teamHealthView(db, await row(other.id), at);
    expect([mine.live, theirs.live]).toEqual([false, false]);
    expect(mine.workers.map((x) => x.workerId).sort()).toEqual([w.Cora.id, w.Liam.id, w.Tove.id].sort());
    expect(theirs.workers.map((x) => x.workerId)).toEqual([solo.id]);
    expect([mine.appId, theirs.appId]).toEqual([app.id, other.id]);
  });
});

describe('#7107 the live fallback is marked and logged', () => {
  it('with no pass: derived for the read, live true, asOf the read, logged', async () => {
    await bind('Cora', { touched: after(-5) });
    await say('hello @cora', ['cora']);
    const at = after(40);
    const h = await teamHealthView(db, await appRow(), at);
    expect(h.live).toBe(true);
    expect(h.asOf.getTime()).toBe(at.getTime());
    expect(h.workers).toEqual((await teamDarkOf(db, await appRow(), at)).workers);
    expect(fallbackLogged()).toBe(true);
  });

  it('a pass older than two cadences is not served; one exactly two cadences old is', async () => {
    await bind('Cora', { touched: after(-5) });
    await say('hello @cora', ['cora']);
    const pass = after(40);
    await evaluateTeamDark(db, pass);
    const edge = await teamHealthView(db, await appRow(), new Date(pass.getTime() + TEAM_HEALTH_PASS_MAX_AGE_MS));
    expect(edge.live).toBe(false);
    expect(fallbackLogged()).toBe(false);
    const stale = await teamHealthView(db, await appRow(), new Date(pass.getTime() + TEAM_HEALTH_PASS_MAX_AGE_MS + 1));
    expect(stale.live).toBe(true);
    expect(fallbackLogged()).toBe(true);
  });

  it('the fallback is logged once per App per cadence, not on every poll', async () => {
    const at = after(40);
    const logged = () => warn.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('[team-health] no evaluator pass for App ' + app.id)).length;
    for (const s of [0, 15, 30, 59]) await teamHealthView(db, await appRow(), new Date(at.getTime() + s * SEC));
    expect(logged()).toBe(1);
    const h = await teamHealthView(db, await appRow(), new Date(at.getTime() + 60 * SEC));
    expect(h.live, 'still marked on every read').toBe(true);
    expect(logged()).toBe(2);
  });

  it('a read before the pass (a clock behind it) is not served from it', async () => {
    await evaluateTeamDark(db, after(40));
    expect((await teamHealthView(db, await appRow(), after(39))).live).toBe(true);
  });

  it('a pass that no longer evaluates the App drops its answer (no workers left)', async () => {
    await bind('Cora', { touched: after(-5) });
    await evaluateTeamDark(db, after(40));
    expect((await teamHealthView(db, await appRow(), after(40))).live).toBe(false);
    await db.worker.updateMany({ where: { appId: app.id }, data: { retiredAt: after(40) } });
    await evaluateTeamDark(db, after(41));
    expect((await teamHealthView(db, await appRow(), after(41))).live).toBe(true);
  });
});

describe('#7107 through Query.teamHealth', () => {
  it('a member reads asOf and live; the outsider is refused exactly as before', async () => {
    await bind('Cora', { touched: after(-5) });
    await evaluateTeamDark(db, new Date());
    const h = await health();
    expect(h.live).toBe(false);
    expect(h.asOf).toBeInstanceOf(Date);
    const stranger = await Q.teamHealth({}, { appRef: app.id }, ctx(outsider.id)).then(() => null, (e: Error) => e.message);
    const missing = await Q.teamHealth({}, { appRef: generateId() }, ctx(outsider.id)).then(() => null, (e: Error) => e.message);
    expect(stranger).not.toBeNull();
    expect(stranger).toBe(missing);
  });
});
