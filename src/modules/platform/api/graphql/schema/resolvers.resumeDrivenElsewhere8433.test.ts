/**
 * #8433 — resuming an OPEN worker session from a host other than the one that last drove it is refused while the
 * session is live (SESSION_DRIVEN_ELSEWHERE), unless `force` (cor:agt:020:03's informed takeover). Server half of
 * amalit-relay#12; the refusal is a stop-gap until the per-session credential is in effect, not fencing.
 *
 * Pinned per Xavier's CHECKED gate and Victor's FIT:
 *  - a live session last driven from host A: a resume from host B refuses and changes nothing; from A it passes;
 *    with `force` it passes and records host B;
 *  - the comparison is against `lastDrivenFromHost`, falling back to `host`; `Session.host` and `transcriptPath` are
 *    never overwritten (cor:dmo:070:05);
 *  - an idle-past-its-window session, a session with no recorded host and a caller that sends no host all pass;
 *  - a claim redeemed from another host on a live session is refused without `force`, leaves the claim unspent, and
 *    the retry with `force` redeems the same claim;
 *  - the race: one caller on the recorded host or no recorded host, two concurrent resumes, exactly one passes; two
 *    other hosts against a session driven elsewhere are both refused, before any write;
 *  - ownership is judged first: a non-owner and a caller whose hold moved get today's answers, never the new code;
 *  - the rotation (the claimed stint ended) is unchanged.
 *
 * `last_driven_from_host` is read with raw SQL so this file compiles on a tree that has no such field yet.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string, appId?: string): Context => ({ db, userId, appId, roles: ['READER'] }) as Context;

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return e as GraphQLError;
  }
  throw new Error('expected a refusal');
}

let app: { id: string; urn: string };
let holder: string;
let other: string;
let ada: string;

const start = (userId: string, workerRef: string, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef, plan: 'work', ...extra } }, ctx(userId));
const claim = (userId: string, sessionId: string) => M.createResumeClaim({}, { sessionId }, ctx(userId));
const resume = (c: Context, input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, c);
const row = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const claimRow = (sessionId: string) => db.resumeClaim.findFirstOrThrow({ where: { sessionId }, orderBy: { issuedAt: 'desc' } });
const lastDriven = async (id: string): Promise<string | null> =>
  (await db.$queryRaw<Array<{ h: string | null }>>`SELECT last_driven_from_host AS h FROM sessions WHERE id = ${id}`)[0]!.h;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r8433-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(91, 'admin');
  holder = await u(92, 'holder');
  other = await u(93, 'other');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r8433-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: other, role: 'member' } });
  ada = await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

describe('a live session driven from host A', () => {
  it('refuses a resume from host B with SESSION_DRIVEN_ELSEWHERE, naming the driver, and changes nothing', async () => {
    const s = await start(holder, ada, { host: 'host-a', transcriptPath: '/a/transcript.jsonl' });
    const before = await row(s.id);
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(e.extensions.drivenFrom).toBe('host-a');
    expect(typeof e.extensions.lastSeenAt).toBe('string');
    expect(await row(s.id)).toEqual(before);
    expect(await lastDriven(s.id)).toBeNull();
  });

  it('passes from host A and records it; Session.host and transcriptPath stay as started', async () => {
    const s = await start(holder, ada, { host: 'host-a', transcriptPath: '/a/transcript.jsonl' });
    const r = await resume(ctx(holder), { host: 'host-a' });
    expect(r.outcome).toBe('RESUMED');
    expect(r.session.id).toBe(s.id);
    expect(await lastDriven(s.id)).toBe('host-a');
    expect(await row(s.id)).toMatchObject({ host: 'host-a', transcriptPath: '/a/transcript.jsonl' });
  });

  it('passes from host B with force, records host B beside host A, and never overwrites host or transcriptPath', async () => {
    const s = await start(holder, ada, { host: 'host-a', transcriptPath: '/a/transcript.jsonl' });
    const r = await resume(ctx(holder), { host: 'host-b', force: true });
    expect(r.outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
    const after = await row(s.id);
    expect(after).toMatchObject({ host: 'host-a', transcriptPath: '/a/transcript.jsonl', updatedBy: holder });
  });

  it('after a takeover the comparison is against the new driver: host A is now refused naming host B, host B passes', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await resume(ctx(holder), { host: 'host-b', force: true });
    const e = await refusal(resume(ctx(holder), { host: 'host-a' }));
    expect(e.extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: 'host-b' });
    expect((await resume(ctx(holder), { host: 'host-b' })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
  });

  it('passes unprompted when no host is recorded, when the caller sends no host, and when it sends a blank one', async () => {
    const bare = await start(holder, ada);
    expect((await resume(ctx(holder), { host: 'host-b' })).outcome).toBe('RESUMED');
    expect(await lastDriven(bare.id)).toBe('host-b');
    const s = await row(bare.id);
    expect(s.host).toBeNull();
    await M.endSession({}, { id: bare.id }, ctx(holder));

    const recorded = await start(holder, ada, { host: 'host-a' });
    expect((await resume(ctx(holder))).outcome).toBe('RESUMED');
    expect((await resume(ctx(holder), { host: '   ' })).outcome).toBe('RESUMED');
    expect(await lastDriven(recorded.id)).toBeNull();
  });

  it('refuses a caller that is not the session\'s owner exactly as before, never with the new code', async () => {
    await start(holder, ada, { host: 'host-a' });
    const e = await refusal(resume(ctx(other), { host: 'host-b' }));
    expect(e.extensions.code).toBe('NOTHING_TO_RESUME');
    const key = await refusal(resume(ctx(undefined, app.id), { host: 'host-b' }));
    expect(key.extensions.code).toBe('NOTHING_TO_RESUME');
    const imp = await refusal(resume({ ...ctx(holder), impersonation: { sessionId: 'i', actorUserId: other, orgId: 'o', expiresAt: new Date(Date.now() + DAY) } } as Context, { host: 'host-b' }));
    expect(imp.extensions.code).toBe('NOTHING_TO_RESUME');
  });

  it('judges the name first: a caller whose hold moved gets RESUME_REFUSED, not SESSION_DRIVEN_ELSEWHERE', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await db.worker.update({ where: { id: ada }, data: { heldByUserId: other } });
    const picked = await refusal(resume(ctx(holder), { host: 'host-b', session: s.id }));
    expect(picked.extensions.code).toBe('RESUME_REFUSED');
    await db.worker.update({ where: { id: ada }, data: { heldByUserId: holder } });
    await claim(holder, s.id);
    await db.worker.update({ where: { id: ada }, data: { heldByUserId: other } });
    const claimed = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(claimed.extensions.code).toBe('RESUME_REFUSED');
  });
});

describe('the host the caller sends', () => {
  it('is refused BAD_USER_INPUT before anything is read or spent when it cannot be stored or is oversized (SECURITY P3-1)', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await claim(holder, s.id);
    for (const host of ['host\u0000-b', 'h'.repeat(256), 'h\ud800']) {
      expect((await refusal(resume(ctx(holder), { host, force: true }))).extensions.code).toBe('BAD_USER_INPUT');
    }
    expect((await claimRow(s.id)).consumedAt).toBeNull();
    expect(await lastDriven(s.id)).toBeNull();
  });
});

describe('a session idle past its window', () => {
  it('resumes from host B with its claim, unprompted', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await claim(holder, s.id);
    const old = new Date(Date.now() - 3 * DAY);
    await db.session.update({ where: { id: s.id }, data: { startedAt: old, updatedAt: old } });
    const r = await resume(ctx(holder), { host: 'host-b' });
    expect(r.outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
    expect((await row(s.id)).host).toBe('host-a');
  });
});

describe('resume claims', () => {
  it('refuses a claim redeemed from another host on a live session, leaves it unspent, and the force retry redeems it', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await claim(holder, s.id);
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    const unspent = await claimRow(s.id);
    expect(unspent.consumedAt).toBeNull();
    expect(unspent.resumedSessionId).toBeNull();
    const r = await resume(ctx(holder), { host: 'host-b', force: true });
    expect(r.outcome).toBe('RESUMED');
    const spent = await claimRow(s.id);
    expect(spent.id).toBe(unspent.id);
    expect(spent.consumedAt).not.toBeNull();
    expect(spent.resumedSessionId).toBe(s.id);
  });

  it('a claim redeemed from the recorded host still passes and is spent', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await claim(holder, s.id);
    expect((await resume(ctx(holder), { host: 'host-a' })).outcome).toBe('RESUMED');
    expect((await claimRow(s.id)).consumedAt).not.toBeNull();
  });

  it('the rotation is unchanged: an ended stint with its claim starts the next one whatever host redeems it', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await M.endSession({}, { id: s.id, handoff: 'next', resumeClaim: true }, ctx(holder));
    const r = await resume(ctx(holder), { host: 'host-b' });
    expect(r.outcome).toBe('STARTED');
    expect(r.session.id).not.toBe(s.id);
    expect(r.session.host).toBe('host-b');
  });
});

describe('the clock', () => {
  afterEach(() => vi.useRealTimers());

  it('judges liveness on the DATABASE clock: an app clock two hours behind does not make an idle session live (LOCAL P3)', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    await claim(holder, s.id);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000); // idle 25 h on the DB clock, past the 24 h window
    await db.session.update({ where: { id: s.id }, data: { startedAt: old, updatedAt: old } });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 2 * 60 * 60 * 1000 }); // the app clock reads it as 23 h: live
    const r = await resume(ctx(holder), { host: 'host-b' });
    vi.useRealTimers();
    expect(r.outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
  });
});

describe('the race', () => {
  it('two concurrent resumes of a session with no recorded host from two hosts: exactly one passes', async () => {
    const s = await start(holder, ada);
    const results = await Promise.allSettled([resume(ctx(holder), { host: 'host-b' }), resume(ctx(holder), { host: 'host-c' })]);
    const passed = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(passed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0]!.reason as GraphQLError).extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(['host-b', 'host-c']).toContain(await lastDriven(s.id));
  });

  it('two concurrent resumes where one caller is on the recorded host: that one passes, the other is refused', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    const results = await Promise.allSettled([resume(ctx(holder), { host: 'host-b' }), resume(ctx(holder), { host: 'host-a' })]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await lastDriven(s.id)).toBe('host-a');
  });

  it('two other hosts against a live session driven elsewhere are both refused, and no row changes', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    const before = await row(s.id);
    const results = await Promise.allSettled([resume(ctx(holder), { host: 'host-b' }), resume(ctx(holder), { host: 'host-c' })]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    for (const r of results as PromiseRejectedResult[]) expect((r.reason as GraphQLError).extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(await row(s.id)).toEqual(before);
    expect(await lastDriven(s.id)).toBeNull();
  });
});
