/**
 * #8673 (cor:agt:020:03, "Takeover is informed and deliberate") — `ResumeSessionInput.expectedDrivenFrom`: the driver the
 * caller was shown, carried by the retry that takes a session over. #8433 refuses a resume from another host and names the
 * driver; a `force` retry then passed whoever the driver had become in between.
 *
 * Pinned per the CHECKED gate and the FIT:
 *  - a driver that changed since it was shown refuses SESSION_DRIVEN_ELSEWHERE again, naming the current one, writing
 *    nothing and leaving a claim unspent; a match passes; an omitted field behaves as before;
 *  - no readable driver fails closed;
 *  - the holder gate comes first: a caller without standing learns nothing about the driver;
 *  - judged under the worker lock: of two takeovers that were shown the same driver, one passes;
 *  - #8723 (follow-ups of #8695): a caller that sends no host on a session recording no driver is refused too (the own-host
 *    exception does not cover a null driver); the gate itself, called directly; the field on a rotation, which starts a new
 *    session and ignores it; the field omitted on a session recording no host passes.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { serveEveryAgent } from '../../modules/platform/test/servedBootPrompt.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { resumeOwnSessionFromHostInTx, type ResumeDriver } from '../../modules/platform/lib/ownWorkerSessions.js';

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

let app: { id: string };
let holder: string;
let other: string;
let ada: string;

const start = (extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef: ada, plan: 'work', ...extra } }, ctx(holder));
const claim = (sessionId: string) => M.createResumeClaim({}, { sessionId }, ctx(holder));
const resume = (input: Record<string, unknown>, c: Context = ctx(holder)) => M.resumeSession({}, { input }, c);
const row = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const claimRow = (sessionId: string) => db.resumeClaim.findFirstOrThrow({ where: { sessionId }, orderBy: { issuedAt: 'desc' } });

/** A live session started on host-a, then taken over by host-c: whoever was shown host-a holds a stale driver. */
async function takenOverSinceShown() {
  const s = await start({ host: 'host-a' });
  await resume({ host: 'host-c', force: true });
  return s;
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r8673-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(94, 'admin');
  holder = await u(95, 'holder');
  other = await u(96, 'other');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r8673-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: other, role: 'member' } });
  ada = await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  await serveEveryAgent(db);
});

describe('the driver changed since it was shown', () => {
  it('refuses the forced retry again, naming the current driver, and writes nothing', async () => {
    const s = await takenOverSinceShown();
    const before = await row(s.id);
    const e = await refusal(resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(e.extensions.drivenFrom).toBe('host-c');
    expect(typeof e.extensions.lastSeenAt).toBe('string');
    expect(await row(s.id)).toEqual(before);
  });

  it('leaves a claim unspent, and the retry naming the current driver redeems that same claim', async () => {
    const s = await takenOverSinceShown();
    await claim(s.id);
    const e = await refusal(resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    const unspent = await claimRow(s.id);
    expect(unspent.consumedAt).toBeNull();
    expect((await resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-c' })).outcome).toBe('RESUMED');
    const spent = await claimRow(s.id);
    expect(spent.id).toBe(unspent.id);
    expect(spent.consumedAt).not.toBeNull();
  });

  it('refuses without force too, on a session idle past its window, and from a caller that sends no host', async () => {
    const s = await takenOverSinceShown();
    await claim(s.id); // an idle session is resumed through its claim
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await db.session.update({ where: { id: s.id }, data: { startedAt: old, updatedAt: old } });
    const before = await row(s.id);
    for (const input of [{ host: 'host-b' }, { host: 'host-b', force: true }, { force: true }, {}]) {
      const e = await refusal(resume({ ...input, expectedDrivenFrom: 'host-a' }));
      expect(e.extensions, JSON.stringify(input)).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: 'host-c' });
    }
    expect(await row(s.id)).toEqual(before);
    expect((await claimRow(s.id)).consumedAt).toBeNull();
  });

  it('two takeovers shown the same driver: one passes, the other is refused naming the winner', async () => {
    const s = await start({ host: 'host-a' });
    await claim(s.id);
    const results = await Promise.allSettled(['host-b', 'host-c'].map((host) => resume({ host, force: true, expectedDrivenFrom: 'host-a' })));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    // #8723: the winner redeemed the one claim; the loser was held out by the compare (SESSION_DRIVEN_ELSEWHERE, asserted
    // below), not by a lost claim (NOTHING_TO_RESUME), so it spent nothing and wrote nothing of its own.
    expect((await claimRow(s.id)).consumedAt).not.toBeNull();
    const winner = (await row(s.id)).lastDrivenFromHost;
    const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!.reason as GraphQLError;
    expect(lost.extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: winner });
  });
});

describe('the driver is the one shown', () => {
  it('passes the forced takeover and records the new host', async () => {
    const s = await start({ host: 'host-a' });
    expect((await resume({ host: 'host-b', force: true, expectedDrivenFrom: ' host-a ' })).outcome).toBe('RESUMED');
    expect((await row(s.id)).lastDrivenFromHost).toBe('host-b');
  });

  it('a repeated takeover passes: the driver is now the caller, so nobody is displaced', async () => {
    await start({ host: 'host-a' });
    await resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' });
    expect((await resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' })).outcome).toBe('RESUMED');
  });

  it('matches a driver longer than a resume may send as its own host: the session started on it', async () => {
    const long = 'h'.repeat(300);
    await start({ host: long });
    expect((await resume({ host: 'host-b', force: true, expectedDrivenFrom: long })).outcome).toBe('RESUMED');
  });
});

describe('the field omitted', () => {
  it.each([{}, { expectedDrivenFrom: null }])('force passes whoever drives, as before (%j)', async (extra) => {
    const s = await takenOverSinceShown();
    expect((await resume({ host: 'host-b', force: true, ...extra })).outcome).toBe('RESUMED');
    expect((await row(s.id)).lastDrivenFromHost).toBe('host-b');
  });
});

describe('no driver can be read', () => {
  it.each([undefined, '   '])('a session recording host %j refuses the compare, claim unspent', async (host) => {
    const s = await start(host === undefined ? {} : { host });
    await claim(s.id);
    const before = await row(s.id);
    const e = await refusal(resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' }));
    expect(e.extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: null });
    expect(await row(s.id)).toEqual(before);
    expect((await claimRow(s.id)).consumedAt).toBeNull();
  });

  // #8723 (LOCAL F1): the own-host exception ("the recorded driver is the caller's own host") must not cover a null driver:
  // with no host sent, callerHost is null too, and `null !== null` is false. Without `drivenFrom === null ||` in the exception
  // this resume would pass.
  it.each([undefined, '   '])('refuses a caller that sends no host, on a session recording host %j', async (host) => {
    const s = await start(host === undefined ? {} : { host });
    await claim(s.id);
    const before = await row(s.id);
    for (const input of [{}, { force: true }, { host: '  ' }]) {
      const e = await refusal(resume({ ...input, expectedDrivenFrom: 'host-a' }));
      expect(e.extensions, JSON.stringify(input)).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: null });
    }
    expect(await row(s.id)).toEqual(before);
    expect((await claimRow(s.id)).consumedAt).toBeNull();
  });

  it('passes with the field omitted, from a caller that sends no host, on a session recording no host', async () => {
    const s = await start();
    expect((await resume({})).outcome).toBe('RESUMED');
    expect((await resume({ force: true })).outcome).toBe('RESUMED');
    expect((await row(s.id)).lastDrivenFromHost).toBeNull();
  });
});

describe('the holder gate comes first', () => {
  it('a caller who is not the session\'s owner gets NOTHING_TO_RESUME and no driver', async () => {
    await takenOverSinceShown();
    for (const c of [ctx(other), ctx(undefined, app.id)]) {
      const e = await refusal(resume({ host: 'host-b', force: true, expectedDrivenFrom: 'host-a' }, c));
      expect(e.extensions.code).toBe('NOTHING_TO_RESUME');
      expect(JSON.stringify([e.message, e.extensions])).not.toContain('host-c');
    }
  });

  it('a caller whose hold moved gets RESUME_REFUSED and no driver', async () => {
    const s = await takenOverSinceShown();
    await db.worker.update({ where: { id: ada }, data: { heldByUserId: other } });
    const e = await refusal(resume({ host: 'host-b', session: s.id, force: true, expectedDrivenFrom: 'host-a' }));
    expect(e.extensions.code).toBe('RESUME_REFUSED');
    expect(JSON.stringify([e.message, e.extensions])).not.toContain('host-c');
  });
});

describe('a blank expected driver', () => {
  it('is refused BAD_USER_INPUT before a claim is spent', async () => {
    const s = await start({ host: 'host-a' });
    await claim(s.id);
    for (const expectedDrivenFrom of ['', '   ']) {
      expect((await refusal(resume({ host: 'host-b', force: true, expectedDrivenFrom }))).extensions.code).toBe('BAD_USER_INPUT');
    }
    expect((await claimRow(s.id)).consumedAt).toBeNull();
    expect((await row(s.id)).lastDrivenFromHost).toBeNull();
  });
});

describe('a rotation ignores the field (#8723)', () => {
  it('starts a new session when the claimed one has ended, whatever driver is named', async () => {
    const s = await takenOverSinceShown();
    await claim(s.id);
    await db.session.update({ where: { id: s.id }, data: { endedAt: new Date() } });
    const r = await resume({ host: 'host-b', expectedDrivenFrom: 'host-a' }); // host-a is stale: on an open session this refuses
    expect(r.outcome).toBe('STARTED');
    expect(r.session.id).not.toBe(s.id);
    expect((await claimRow(s.id)).consumedAt).not.toBeNull();
  });
});

describe('resumeOwnSessionFromHostInTx, called directly (#8723)', () => {
  const gate = (sessionId: string, driver?: ResumeDriver, c: Context = ctx(holder)) =>
    db.$transaction((tx) => resumeOwnSessionFromHostInTx(c, tx, sessionId, driver));

  it('answers drivenElsewhere{changed} for a stale driver, whatever host the caller sent', async () => {
    const s = await takenOverSinceShown();
    for (const host of ['host-b', null, undefined, '  ']) {
      const o = await gate(s.id, { host, force: true, expectedDrivenFrom: 'host-a' });
      expect(o.reason, String(host)).toBeNull();
      expect(o.drivenElsewhere, String(host)).toMatchObject({ drivenFrom: 'host-c', changed: true });
    }
  });

  it('fails closed with no driver recorded, with or without a caller host', async () => {
    const s = await start();
    for (const host of ['host-b', null]) {
      const o = await gate(s.id, { host, force: true, expectedDrivenFrom: 'host-a' });
      expect(o.drivenElsewhere, String(host)).toMatchObject({ drivenFrom: null, changed: true });
    }
  });

  it('the own-host exception: the recorded driver is the caller, so a stale name displaces nobody', async () => {
    const s = await start({ host: 'host-a' });
    const o = await gate(s.id, { host: 'host-a', force: true, expectedDrivenFrom: 'host-z' });
    expect(o).toEqual({ reason: null, drivenElsewhere: null });
  });

  it('compares nothing without a name: no host and no recorded driver passes', async () => {
    const s = await start();
    expect(await gate(s.id, { host: null, force: false })).toEqual({ reason: null, drivenElsewhere: null });
    expect(await gate(s.id, { host: null, force: false, expectedDrivenFrom: null })).toEqual({ reason: null, drivenElsewhere: null });
  });

  it('refuses a caller without standing before it reads the driver', async () => {
    const s = await takenOverSinceShown();
    expect(await gate(s.id, { host: 'host-b', force: true, expectedDrivenFrom: 'host-a' }, ctx(other))).toEqual({ reason: 'NOT_OWNER', drivenElsewhere: null });
  });
});
