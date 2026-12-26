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
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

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
/** Seconds the database clock is ahead of the session's stored `updated_at` (both UTC), read in the database. */
const ageSeconds = async (id: string): Promise<number> =>
  Number((await db.$queryRaw<Array<{ d: unknown }>>`SELECT EXTRACT(EPOCH FROM ((clock_timestamp() AT TIME ZONE 'UTC') - updated_at)) AS d FROM sessions WHERE id = ${id}`)[0]!.d);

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
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(e.extensions.drivenFrom).toBe('host-a');
    expect(await ageSeconds(s.id)).toBeLessThan(2); // the refusal wrote nothing
  });
});
