/**
 * #9341 (#2213 S5) — `agentTeamHostsPage`, `hostSweepRunsPage`, `myHostLaunchConsentsPage`, `agentTickerSubscriptionsPage`
 * and `attendeeRegisterPage`, additive paged siblings of the lists of the same name without `Page`.
 * Spec: hrn:node:hadronmemory.com:specs:cor:api:120:04.
 *
 * Per field: 25 rows paged at 7 cover every row once, in the old field's order, and the default page is 20 with total 25;
 * the size edges are `pageArgs`' (0 = count only, negative = 0, over 200 = 200, never a refusal); the page refuses access
 * exactly as the old field does; another owner's rows are in neither `items` nor `total`. Plus the host-key use record
 * (one `read` use, count = the rows on the page, 0 for limit 0), `hostSweepRunsPage` clamping where `hostSweepRuns`
 * refuses, and the empty page with total 0 for a caller who is not a person acting as themselves.
 */
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { ensureAgentTeamHost, joinHostForKey } from '../../../test/agentTeamHost.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

type Page<T> = { items: T[]; total: number; hasMore: boolean };

async function refusal(p: Promise<unknown>): Promise<{ code: unknown; message: string } | null> {
  try { await p; } catch (e) {
    // A typed refusal that is not a GraphQLError (AgentNotFoundError) is compared by its class, code and message.
    const err = e as GraphQLError & { code?: unknown };
    return { code: err.extensions?.code ?? err.code ?? err.constructor.name, message: err.message };
  }
  return null;
}

async function walk<T>(read: (offset: number) => Promise<Page<T>>, expectedTotal: number, size: number): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < expectedTotal; offset += size) {
    const p = await read(offset);
    expect(p.total).toBe(expectedTotal);
    expect(p.hasMore).toBe(offset + p.items.length < expectedTotal);
    out.push(...p.items);
  }
  expect(await read(expectedTotal)).toEqual({ items: [], total: expectedTotal, hasMore: false });
  return out;
}

/** The default page is 20 of `total`, and the size edges are the shared ones. */
async function sizeEdges(read: (args: Record<string, unknown>) => Promise<Page<unknown>>, total: number) {
  const first = await read({});
  expect(first.items).toHaveLength(Math.min(20, total));
  expect(first).toMatchObject({ total, hasMore: total > 20 });
  expect((await read({ limit: null })).items).toHaveLength(Math.min(20, total));
  expect(await read({ limit: 0 })).toEqual({ items: [], total, hasMore: total > 0 });
  expect(await read({ limit: -3 })).toEqual({ items: [], total, hasMore: total > 0 });
  expect((await read({ limit: 100_000 })).items).toHaveLength(Math.min(200, total));
  expect((await read({ limit: 2, offset: -9 })).items).toEqual((await read({ limit: 2, offset: 0 })).items);
  expect(await read({ limit: 5, offset: total + 10 })).toEqual({ items: [], total, hasMore: false });
}

let n: number;
let org: { id: string; urn: string };
let app: { id: string };
let otherApp: { id: string };
let agent: { id: string };
let manager: { id: string };
let member: { id: string };
let outsider: { id: string };

const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
const keyCtx = (k: { id: string }, appId: string): Context =>
  ({ workerCredential: null, db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const impersonated = (userId: string, actor: string): Context =>
  ctx(userId, { impersonation: { sessionId: generateId(), actorUserId: actor, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) } as never });
async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const user = (k: number, name: string) =>
  db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `t9341-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
/** A host key for `hostId`, granted host:operate (the host is joined first, #5259). */
async function mkHostKey(appId: string, hostId: string) {
  const key = await mkKey(appId, `host-${hostId}`);
  await joinHostForKey(db, key.id, hostId);
  await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId }, ctx(manager.id));
  return key;
}
const readUses = async (keyId: string) =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: keyId, action: 'read' }, orderBy: { usedAt: 'asc' } })).map((u) => u.count);

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'T9341', urn: `t9341-${n}.example` }, select: { id: true, urn: true } });
  manager = await user(91, 'manager');
  member = await user(92, 'member');
  outsider = await user(93, 'outsider');
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'READER' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'T9341 Agent' }, ctx(manager.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
});

describe('agentTeamHostsPage', () => {
  const page = (c: Context, args: Record<string, unknown> = {}, appRef = app.id): Promise<Page<any>> =>
    Q.agentTeamHostsPage({}, { appRef, ...args }, c);
  const seed = async (appId: string, count: number, prefix = 'h') => {
    for (let i = count - 1; i >= 0; i--) await ensureAgentTeamHost(db, appId, `${prefix}${String(i).padStart(2, '0')}`);
  };

  it('25 hosts paged at 7 cover every row once, in the old field\'s host id order; default page 20', async () => {
    await seed(app.id, 25);
    const rows = await walk((offset) => page(ctx(member.id), { limit: 7, offset }), 25, 7);
    const old = await Q.agentTeamHosts({}, { appRef: app.id }, ctx(member.id));
    expect(rows.map((r) => r.hostId)).toEqual(old.map((r: any) => r.hostId));
    expect(rows.map((r) => r.hostId)).toEqual([...rows.map((r) => r.hostId)].sort());
    await sizeEdges((a) => page(ctx(member.id), a), 25);
  });

  it('another App\'s hosts and a removed host are in neither items nor total', async () => {
    await seed(app.id, 4);
    await seed(otherApp.id, 9, 'x');
    await db.agentTeamHost.updateMany({ where: { appId: app.id, hostId: 'h00' }, data: { removedAt: new Date(), removedByUserId: manager.id } });
    const p = await page(ctx(member.id), { limit: 50 });
    expect(p.total).toBe(3);
    expect(p.items.map((r) => r.hostId)).toEqual(['h01', 'h02', 'h03']);
  });

  it('refuses exactly as the old field does: an outsider, a foreign App key, no user, an unknown App', async () => {
    await seed(app.id, 5);
    const foreign = await mkKey(otherApp.id, 'foreign');
    for (const c of [ctx(outsider.id), keyCtx(foreign, otherApp.id), ctx(undefined)]) {
      const was = await refusal(Q.agentTeamHosts({}, { appRef: app.id }, c));
      expect(was).not.toBeNull();
      expect(await refusal(page(c))).toEqual(was);
      expect(await refusal(page(c, { limit: 0 }))).toEqual(was);
    }
    const missing = await refusal(Q.agentTeamHosts({}, { appRef: generateId() }, ctx(member.id)));
    expect(missing).not.toBeNull();
    expect(await refusal(page(ctx(member.id), {}, generateId()))).toEqual(missing);
  });

  it('a host key reads only its own host (total 1), and the read is ONE use with count = the rows on the page', async () => {
    await seed(app.id, 6);
    const key = await mkHostKey(app.id, 'orca1');
    const old = await Q.agentTeamHosts({}, { appRef: app.id }, keyCtx(key, app.id));
    expect(old.map((r: any) => r.hostId)).toEqual(['orca1']);
    expect(await readUses(key.id)).toEqual([1]);
    const p = await page(keyCtx(key, app.id), { limit: 50 });
    expect(p).toMatchObject({ total: 1, hasMore: false });
    expect(p.items.map((r) => r.hostId)).toEqual(['orca1']);
    expect(await readUses(key.id)).toEqual([1, 1]);
    expect(await page(keyCtx(key, app.id), { limit: 0 })).toEqual({ items: [], total: 1, hasMore: true });
    expect(await readUses(key.id)).toEqual([1, 1, 0]);
    expect((await page(keyCtx(key, app.id), { offset: 5 })).items).toEqual([]);
    expect(await readUses(key.id)).toEqual([1, 1, 0, 0]);
  });

  it('a host key whose host:operate was revoked is refused as the old field refuses', async () => {
    const key = await mkHostKey(app.id, 'orca1');
    await db.appKeyScope.updateMany({ where: { appKeyId: key.id }, data: { revokedAt: new Date(), revokedByUserId: manager.id } });
    const was = await refusal(Q.agentTeamHosts({}, { appRef: app.id }, keyCtx(key, app.id)));
    // The old field's answer is FORBIDDEN (agentTeamHosts: "a revoked grant: FORBIDDEN, as hostSetup answers"); both must give it.
    expect(was).not.toBeNull();
    expect(JSON.stringify(was)).toContain('FORBIDDEN');
    expect(await refusal(page(keyCtx(key, app.id)))).toEqual(was);
    expect(await refusal(page(keyCtx(key, app.id), { limit: 0 }))).toEqual(was);
  });
});

describe('hostSweepRunsPage', () => {
  const page = (c: Context, args: Record<string, unknown> = {}, hostId = 'orca1', appRef = app.id): Promise<Page<any>> =>
    Q.hostSweepRunsPage({}, { appRef, hostId, ...args }, c);
  async function seedRuns(appId: string, hostId: string, count: number) {
    const base = Date.now() - 10_000_000;
    await db.hostSweepRun.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        id: generateId(), appId, hostId, runKey: `run-${i}`, startedAt: new Date(base), endedAt: new Date(base + 1000), mode: 'OBSERVE' as const,
        planned: i, applied: 0, skipped: 0, failed: 0,
        recordedAt: new Date(base + Math.floor(i / 2) * 1000), // ties in pairs: the id tiebreak is exercised
      })),
    });
  }

  it('25 runs paged at 7 cover every run once, in the old field\'s order (newest first); default page 20', async () => {
    await seedRuns(app.id, 'orca1', 25);
    const rows = await walk((offset) => page(ctx(member.id), { limit: 7, offset }), 25, 7);
    expect(new Set(rows.map((r) => r.id)).size).toBe(25);
    const old = await Q.hostSweepRuns({}, { appRef: app.id, hostId: 'orca1', limit: 25 }, ctx(member.id));
    expect(rows.map((r) => r.id)).toEqual(old.map((r: any) => r.id));
    await sizeEdges((a) => page(ctx(member.id), a), 25);
  });

  it('clamps where the old field refuses: 500 is 200, 0 is count only, negative is 0, never BAD_USER_INPUT', async () => {
    await seedRuns(app.id, 'orca1', 201);
    expect((await page(ctx(member.id), { limit: 500 })).items).toHaveLength(200);
    expect(await page(ctx(member.id), { limit: 0 })).toMatchObject({ items: [], total: 201 });
    expect(await page(ctx(member.id), { limit: -1 })).toMatchObject({ items: [], total: 201 });
    for (const limit of [0, 101, 500, -1]) {
      expect((await refusal(Q.hostSweepRuns({}, { appRef: app.id, hostId: 'orca1', limit }, ctx(member.id))))?.code).toBe('BAD_USER_INPUT');
    }
  });

  it('another host\'s and another App\'s runs are in neither items nor total', async () => {
    await seedRuns(app.id, 'orca1', 3);
    await seedRuns(app.id, 'orca2', 5);
    await seedRuns(otherApp.id, 'orca1', 7);
    expect((await page(ctx(member.id), { limit: 50 })).total).toBe(3);
  });

  it('refuses access exactly as the old field does: outsider, foreign key, unknown host, unknown App, another host\'s key', async () => {
    await seedRuns(app.id, 'orca1', 3);
    const foreign = await mkKey(otherApp.id, 'foreign');
    const other = await mkHostKey(app.id, 'orca2');
    const cases: Array<[Context, string, string]> = [
      [ctx(outsider.id), 'orca1', app.id],
      [keyCtx(foreign, otherApp.id), 'orca1', app.id],
      [ctx(undefined), 'orca1', app.id],
      [ctx(member.id), 'nope', app.id],
      [ctx(member.id), '', app.id],
      [ctx(member.id), 'orca1', generateId()],
      [keyCtx(other, app.id), 'orca1', app.id],
    ];
    for (const [c, hostId, appRef] of cases) {
      const was = await refusal(Q.hostSweepRuns({}, { appRef, hostId }, c));
      expect(was, hostId).not.toBeNull();
      expect(await refusal(page(c, {}, hostId, appRef))).toEqual(was);
      expect(await refusal(page(c, { limit: 0 }, hostId, appRef))).toEqual(was);
    }
    expect((await refusal(page(ctx(member.id), {}, 'nope')))?.code).toBe('HOST_NOT_FOUND');
  });

  it('a host key\'s read of its own host is ONE use with count = the rows on the page; limit 0 is count 0', async () => {
    await seedRuns(app.id, 'orca1', 9);
    const key = await mkHostKey(app.id, 'orca1');
    const p = await page(keyCtx(key, app.id), { limit: 4, offset: 6 });
    expect(p).toMatchObject({ total: 9, hasMore: false });
    expect(p.items).toHaveLength(3);
    expect(await readUses(key.id)).toEqual([3]);
    await page(keyCtx(key, app.id), { limit: 0 });
    expect(await readUses(key.id)).toEqual([3, 0]);
    // A refused read is recorded as today, not as a read of count 0.
    const refused = await refusal(page(keyCtx(key, app.id), {}, 'orca2'));
    expect(refused?.code).toBe('HOST_NOT_FOUND');
    const all = await db.hostKeyUse.findMany({ where: { appKeyId: key.id }, orderBy: { usedAt: 'asc' } });
    expect(all.map((u) => [u.action, u.count, u.refusedCode])).toEqual([['read', 3, null], ['read', 0, null], ['read', null, 'HOST_NOT_FOUND']]);
  });
});

describe('myHostLaunchConsentsPage', () => {
  const page = (c: Context, args: Record<string, unknown> = {}): Promise<Page<any>> => Q.myHostLaunchConsentsPage({}, args, c);
  async function seed(holderUserId: string, count: number, appId = app.id) {
    const base = Date.now() - 10_000_000;
    await db.hostLaunchConsent.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        id: generateId(), appId, hostId: `h${i}`, holderUserId, givenAt: new Date(base + Math.floor(i / 2) * 1000),
        ...(i % 5 === 0 ? { withdrawnAt: new Date(base + 5000), withdrawnReason: 'withdrawn' } : {}),
      })),
    });
  }

  it('25 permissions (withdrawn ones included) paged at 7 equal the old field\'s rows in order; default page 20', async () => {
    await seed(member.id, 25);
    const rows = await walk((offset) => page(ctx(member.id), { limit: 7, offset }), 25, 7);
    const old = await Q.myHostLaunchConsents({}, { limit: 100 }, ctx(member.id));
    expect(rows.map((r) => r.id)).toEqual(old.map((r: any) => r.id));
    expect(new Set(rows.map((r) => r.id)).size).toBe(25);
    await sizeEdges((a) => page(ctx(member.id), a), 25);
  });

  it('another person\'s permissions are in neither items nor total', async () => {
    await seed(member.id, 3);
    await seed(manager.id, 8);
    expect((await page(ctx(member.id), { limit: 50 })).total).toBe(3);
  });

  it('anyone who is not a person acting as themselves gets the empty page with total 0, as the old field gives []', async () => {
    await seed(member.id, 6);
    const key = await mkKey(app.id, 'plain');
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'w', slug: 'w' }, select: { id: true } });
    const callers = [ctx(undefined), keyCtx(key, app.id), impersonated(member.id, manager.id), ctx(member.id, { workerCredential: { workerId: worker.id } as never })];
    for (const c of callers) {
      expect(await Q.myHostLaunchConsents({}, {}, c)).toEqual([]);
      expect(await page(c)).toEqual({ items: [], total: 0, hasMore: false });
      expect(await page(c, { limit: 0 })).toEqual({ items: [], total: 0, hasMore: false });
    }
  });
});

describe('agentTickerSubscriptionsPage', () => {
  const page = (c: Context, args: Record<string, unknown> = {}, agentRef = agent.id): Promise<Page<any>> =>
    Q.agentTickerSubscriptionsPage({}, { agentRef, ...args }, c);
  const seed = (agentId: string, count: number, prefix = 'tick') =>
    db.agentTickerSubscription.createMany({
      data: Array.from({ length: count }, (_, i) => { const name = `${prefix}${String(count - i).padStart(2, '0')}`; return { id: generateId(), agentId, name, normalizedName: name.toLowerCase() }; }),
    });

  it('25 subscriptions paged at 7 equal the old field\'s rows in order; default page 20', async () => {
    await seed(agent.id, 25);
    const rows = await walk((offset) => page(ctx(manager.id), { limit: 7, offset }), 25, 7);
    const old = await Q.agentTickerSubscriptions({}, { agentRef: agent.id }, ctx(manager.id));
    expect(rows.map((r) => r.id)).toEqual(old.map((r: any) => r.id));
    expect(rows.map((r) => r.normalizedName)).toEqual([...rows.map((r) => r.normalizedName)].sort());
    await sizeEdges((a) => page(ctx(manager.id), a), 25);
  });

  it('another Agent\'s subscriptions are in neither items nor total', async () => {
    const other = await M.createAgent({}, { orgRef: org.id, name: 'Other Agent' }, ctx(manager.id));
    await seed(agent.id, 3);
    await seed(other.id, 8, 'other');
    expect((await page(ctx(manager.id), { limit: 50 })).total).toBe(3);
  });

  it('refuses exactly as the old field does: an outsider and an unknown Agent', async () => {
    await seed(agent.id, 3);
    for (const [c, ref] of [[ctx(outsider.id), agent.id], [ctx(undefined), agent.id], [ctx(manager.id), generateId()]] as Array<[Context, string]>) {
      const was = await refusal(Q.agentTickerSubscriptions({}, { agentRef: ref }, c));
      expect(was).not.toBeNull();
      expect(await refusal(page(c, {}, ref))).toEqual(was);
      expect(await refusal(page(c, { limit: 0 }, ref))).toEqual(was);
    }
  });
});

describe('attendeeRegisterPage', () => {
  let memory: { id: string };
  let worker: { id: string };
  const page = (c: Context, args: Record<string, unknown> = {}): Promise<Page<any>> =>
    Q.attendeeRegisterPage({}, { workerRef: worker.id, ...args }, c);

  beforeEach(async () => {
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    memory = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
    });
    worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris', heldByUserId: manager.id }, select: { id: true } });
  });

  /** `count` channels the worker is a member of (a member row each). */
  async function seedChannels(count: number) {
    for (let i = 0; i < count; i++) {
      const { channel } = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: `chats:c${String(i).padStart(2, '0')}`, name: `c${i}`, createdBy: manager.id });
      await db.$executeRaw`SELECT channel_member_add(${worker.id}, ${channel.id}, 'ALL'::"ChannelNotify", true, true, false, ${manager.id})`;
    }
  }

  it('25 channels paged at 7 equal the old field\'s rows in order, one per Channel; default page 20', async () => {
    await seedChannels(25);
    const asManager = ctx(manager.id);
    const rows = await walk((offset) => page(asManager, { limit: 7, offset }), 25, 7);
    const old = await Q.attendeeRegister({}, { workerRef: worker.id }, asManager);
    expect(old).toHaveLength(25);
    expect(rows.map((r) => r.channel?.id)).toEqual(old.map((r: any) => r.channel?.id));
    expect(new Set(rows.map((r) => r.channel?.id)).size).toBe(25);
    await sizeEdges((a) => page(asManager, a), 25);
  });

  it('a deleted Channel stays a row (disclosed, not dropped), so total counts what the old field lists', async () => {
    // resolveRegister never drops a collected row for readability: a deleted or unreadable Channel is listed with a disclosure
    // flag. So the window is counted before the rows are resolved and the page can never come up short of its total.
    await seedChannels(5);
    const gone = await db.channel.findFirstOrThrow({ where: { name: 'c2' }, select: { id: true } });
    await db.channel.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const asManager = ctx(manager.id);
    const old = await Q.attendeeRegister({}, { workerRef: worker.id }, asManager);
    const p = await page(asManager, { limit: 50 });
    expect(p.total).toBe(old.length);
    expect(p.items).toHaveLength(old.length);
    expect(p.items.map((r) => r.channel?.id)).toEqual(old.map((r: any) => r.channel?.id));
    expect(p.items.find((r) => r.channel?.id === gone.id)).toBeDefined();
  });

  it('a foreign or nonexistent attendee, and a caller outside the App, get the empty page (the old field gives [])', async () => {
    await seedChannels(3);
    const foreignKey = await mkKey(otherApp.id, 'foreign');
    for (const c of [ctx(outsider.id), ctx(undefined), keyCtx(foreignKey, otherApp.id)]) {
      expect(await Q.attendeeRegister({}, { workerRef: worker.id }, c)).toEqual([]);
      expect(await page(c)).toEqual({ items: [], total: 0, hasMore: false });
      expect(await page(c, { limit: 0 })).toEqual({ items: [], total: 0, hasMore: false });
    }
    expect(await Q.attendeeRegisterPage({}, { workerRef: generateId() }, ctx(manager.id))).toEqual({ items: [], total: 0, hasMore: false });
  });

  it('the App\'s own key and an App member read the page; a missing attendee reference is BAD_USER_INPUT as before', async () => {
    await seedChannels(4);
    const key = await mkKey(app.id, 'own');
    expect((await page(keyCtx(key, app.id))).total).toBe(4);
    expect((await page(ctx(member.id))).total).toBe(4);
    const was = await refusal(Q.attendeeRegister({}, {}, ctx(manager.id)));
    expect(was?.code).toBe('BAD_USER_INPUT');
    expect(await refusal(Q.attendeeRegisterPage({}, {}, ctx(manager.id)))).toEqual(was);
  });
});
