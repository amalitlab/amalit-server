/**
 * #8740 (split from #8647, origin #8544's BLIND seat): the touch of a resume stamps `updatedAt` from the DATABASE clock.
 *
 * The cross-host guard judges liveness on the database clock (`clock_timestamp()`), but the guarded `updateMany` of
 * `resumeOwnSessionFromHostInTx` used to write the app's `new Date()`. An app clock behind the database then recorded an older
 * time than the database thought it was, so the NEXT cross-host resume read the session as idle sooner and admitted it
 * without `force`: the guard was weakened by the size of the skew. This write only: other `updatedAt` writers (Prisma
 * `@updatedAt`) keep the app clock, and nothing here moves them.
 *
 * The app clock runs 25 h behind (past the 24 h idle window) so a stamp from it would make the session read idle.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { expectFreshStamp } from '../../../test/freshSessionStamp.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resumeOwnSessionFromHostInTx } from '../../../lib/ownWorkerSessions.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string, appId?: string): Context => ({ db, userId, appId, roles: ['READER'] }) as Context;
const HOUR = 60 * 60 * 1000;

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
let ada: string;

const start = (userId: string, workerRef: string, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef, plan: 'work', ...extra } }, ctx(userId));
const resume = (c: Context, input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, c);
/**
 * Seconds the database clock is ahead of the session's stored `updated_at` (both UTC), read in the database. Subtracting
 * `clock_timestamp() AT TIME ZONE 'UTC'` is right only because `sessions.updated_at` is a `timestamp without time zone`
 * (it holds UTC wall-clock time): on a `timestamptz` column the two would differ by the session's time zone offset.
 */
const ageSeconds = async (id: string): Promise<number> =>
  Number((await db.$queryRaw<Array<{ d: unknown }>>`SELECT EXTRACT(EPOCH FROM ((clock_timestamp() AT TIME ZONE 'UTC') - updated_at)) AS d FROM sessions WHERE id = ${id}`)[0]!.d);
/** The stored `updated_at` as the database prints it, to the microsecond (a JS `Date` keeps milliseconds only). */
const stamped = async (id: string): Promise<string> =>
  (await db.$queryRaw<Array<{ t: string }>>`SELECT updated_at::text AS t FROM sessions WHERE id = ${id}`)[0]!.t;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r8740-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(94, 'admin');
  holder = await u(95, 'holder');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r8740-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  ada = await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});


describe('the resume touch writes the database clock (#8740)', () => {
  afterEach(() => vi.useRealTimers());

  it('after a same-host resume with the app clock 25 h behind, updatedAt is within 2 s of the database clock', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 25 * HOUR });
    const r = await resume(ctx(holder), { host: 'host-a' });
    vi.useRealTimers();
    expect(r.outcome).toBe('RESUMED');
    const age = await ageSeconds(s.id);
    expect(age).toBeGreaterThanOrEqual(-1);
    expect(age).toBeLessThan(2);
  });

  it('a resume that sends no host (no guard read) stamps the database clock too', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 25 * HOUR });
    const r = await resume(ctx(holder));
    vi.useRealTimers();
    expect(r.outcome).toBe('RESUMED');
    expect(await ageSeconds(s.id)).toBeLessThan(2);
  });

  it('a forced takeover (the guard read the clock first) stamps the database clock', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 25 * HOUR });
    const r = await resume(ctx(holder), { host: 'host-b', force: true });
    vi.useRealTimers();
    expect(r.outcome).toBe('RESUMED');
    expect(await ageSeconds(s.id)).toBeLessThan(2);
  });

  it('so the next cross-host resume without force still reads the session live and is refused', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 25 * HOUR });
    await resume(ctx(holder), { host: 'host-a' });
    vi.useRealTimers();
    // #9004: unchanged below proves only that the refusal wrote nothing, so the first resume's stamp is judged fresh here.
    await expectFreshStamp(s.id);
    // #8824: the stored `updated_at` before the refused call, so "wrote nothing" is "unchanged", not "still recent" (a refused
    // call that stamped the real app clock would also read as recent).
    const before = await stamped(s.id);
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(e.extensions.drivenFrom).toBe('host-a');
    expect(await stamped(s.id)).toBe(before); // the refusal wrote nothing
  });
});

describe('the guarded write keeps its expiresAt condition (#8824 item 3)', () => {
  // The decision step refuses an expired session before the write, so only a race between the decision and the write reaches the
  // condition on the write itself. The race is made here: the session expires on another connection just before the guarded
  // `updateMany` runs inside the resume's transaction.
  it('a session that expires between the decision and the write is refused ENDED and its updatedAt is not touched', async () => {
    const s = await start(holder, ada, { host: 'host-a' });
    // The expiring update itself moves `updatedAt` (Prisma's `@updatedAt`), so the baseline is the row AS THE RACE LEFT IT.
    let raced: string | null = null;
    const outcome = await db.$transaction(async (tx) => {
      // The transaction client with one method wrapped: `session.updateMany`, and only for the guarded touch of this session
      // (by id, writing `updatedAt`). Everything else is handed through unchanged.
      const racy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== 'session') return Reflect.get(target, prop, receiver);
          return new Proxy(target.session, {
            get(model, method) {
              if (method !== 'updateMany') return Reflect.get(model, method);
              return async (args: Parameters<typeof model.updateMany>[0]) => {
                if (args?.where?.id === s.id && args.data.updatedAt) {
                  // On another connection, committed before the guarded write runs. An hour back, so clock skew cannot undo it.
                  await db.session.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() - HOUR) } });
                  raced = await stamped(s.id);
                }
                return model.updateMany(args);
              };
            },
          });
        },
      });
      return resumeOwnSessionFromHostInTx(ctx(holder), racy, s.id);
    });
    expect(outcome.reason).toBe('ENDED');
    expect(raced).not.toBeNull();
    expect(await stamped(s.id)).toBe(raced);
  });
});
