/**
 * #9336 (B2 of #2252) — a host reports the model a worker's session really runs (hrn:node:hadronmemory.com:specs:cor:agt:070:04,
 * Holger's QANY "yes"), and the newest information counts, whoever reports it (hrn:node:hadronmemory.com:specs:cor:agt:060:04,
 * QANZ "newest").
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../../../platform/test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { lockHostSetup } from '../../../lib/hostOperations/assignments.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;

let orgId: string;
let appId: string;
let otherAppId: string;
let agentId: string;
let managerId: string;
let holderId: string;
let kit: { id: string };
let ada: { id: string };
let orca1: { id: string };
let orca2: { id: string };

async function mkKey(forApp: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId: forApp, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }): Context => ({ db, appId, appKeyId: k.id, organizationId: orgId, roles: [] }) as unknown as Context;

const report = (k: { id: string }, input: Record<string, unknown>) =>
  M.reportHostSessionModel({}, { input: { appRef: appId, llmModel: 'claude-opus-5-6', observedAt: new Date(), ...input } }, keyCtx(k));

async function refusal(p: Promise<unknown>): Promise<{ code?: string; message?: string } | null> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return { code: (e as GraphQLError).extensions?.code as string, message: (e as GraphQLError).message };
  }
  return null;
}
const NOT_FOUND = { code: 'SESSION_NOT_FOUND', message: 'Session not found' };

/** An open session of a worker; `launched` is the host that started it for the platform. */
async function session(worker: { id: string }, launched: string | null, extra: Record<string, unknown> = {}) {
  return db.session.create({
    data: { id: generateId(), type: 'DEVELOPER', appId, workerId: worker.id, userId: holderId, agentId, tool: 'claude-code', ...(launched ? { launchHostId: launched, launchOperationId: generateId(), launchIssuedBy: 'platform' } : {}), ...extra },
  });
}
const read = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const record = (w: { id: string }) =>
  db.worker.findUniqueOrThrow({ where: { id: w.id }, select: { lastUsedModel: true, lastUsedFamily: true, lastUsedEffort: true } });
const uses = async (k: { id: string }) =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: k.id, action: 'session' }, orderBy: { usedAt: 'asc' } })).map((u) => [u.count, u.refusedCode]);
const platformPlacements = async (workers: { id: string }[], hostId = 'orca1') => {
  await db.app.update({ where: { id: appId }, data: { hostSetupSource: 'server' } });
  for (const w of workers) {
    await db.hostWorkerAssignment.create({
      data: { id: generateId(), appId, hostId, workerId: w.id, workdir: `w-${w.id.slice(-6).toLowerCase()}`, family: 'claude', createdByUserId: managerId },
    });
  }
};
const listed = (k: { id: string }, workers: { id: string }[]) =>
  M.registerHost({}, { input: { appRef: appId, label: 'Orca', pollIntervalSeconds: 60, workers: workers.map((w) => ({ worker: w.id, family: 'claude' })) } }, keyCtx(k));
const desired = async (c: Context, hostId = 'orca1') =>
  (await Q.hostDesiredState({}, { appRef: appId, hostId }, c)).workers as { workerId: string; openSessionId: string | null; modelReportVersion?: string | null }[];

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Hosts', urn: `hostmodel-${n}.example` } });
  orgId = org.id;
  const user = async (k: number) => (await db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `hm-${k}-${n}`, roles: ['READER'] } })).id;
  managerId = await user(81);
  holderId = await user(82);
  await db.orgMember.create({ data: { organizationId: orgId, userId: managerId, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: orgId, name: 'Team Agent' }, ctx(managerId))).id;
  await serveAgentBootPrompt(db, agentId, 'You are {{worker.name}}.');
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `${org.urn}:team` } })).id;
  otherAppId = (await db.app.create({ data: { organizationId: orgId, name: 'Other', urn: `${org.urn}:other` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: holderId, role: 'member' } });
  const worker = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), heldByUserId: holderId } });
  kit = await worker('Kit');
  ada = await worker('Ada');
  orca1 = await mkKey(appId, 'orca1');
  orca2 = await mkKey(appId, 'orca2');
  for (const [k, host] of [[orca1, 'orca1'], [orca2, 'orca2']] as const) {
    await joinHostForKey(db, k.id, host);
    await M.grantAppKeyScope({}, { id: k.id, scope: 'host:operate', hostId: host }, ctx(managerId));
  }
});

describe('#9336 an accepted host report', () => {
  it('gives a host-started session with no model one, and the worker\'s record follows; effort and activity are untouched', async () => {
    const before = new Date('2026-01-01T00:00:00Z');
    const s = await session(kit, 'orca1', { effort: 'HIGH', updatedAt: before });
    await db.worker.update({ where: { id: kit.id }, data: { lastUsedEffort: 'LOW' } });
    const observedAt = new Date(Date.now() - 5_000);
    const answer = await report(orca1, { sessionId: s.id, observedAt });
    const after = await read(s.id);
    expect(after).toMatchObject({ llmModel: 'claude-opus-5-6', family: 'claude', modelReportedAt: observedAt, effort: 'HIGH' });
    expect(after.updatedAt).toEqual(before);
    expect(after.modelReportVersion).toEqual(expect.any(String));
    expect(answer).toEqual({ applied: true, modelReportVersion: after.modelReportVersion });
    expect(await record(kit)).toEqual({ lastUsedModel: 'claude-opus-5-6', lastUsedFamily: 'claude', lastUsedEffort: 'LOW' });
    expect(await uses(orca1)).toEqual([[1, null]]);
  });

  it('follows the session\'s family rules: an unknown model leaves the family, an explicit family wins', async () => {
    const s = await session(kit, 'orca1', { family: 'claude', llmModel: 'claude-sonnet-5-6' });
    const first = await report(orca1, { sessionId: s.id, llmModel: 'mystery-model' });
    expect(await read(s.id)).toMatchObject({ llmModel: 'mystery-model', family: 'claude' });
    await report(orca1, { sessionId: s.id, llmModel: 'mystery-model', family: 'OpenAI', observedVersion: first.modelReportVersion });
    expect(await read(s.id)).toMatchObject({ family: 'codex' });
    expect((await record(kit)).lastUsedFamily).toBe('codex');
  });

  it('never clears a known model: a blank model or a bad family is refused and changes neither row', async () => {
    const s = await session(kit, 'orca1', { llmModel: 'claude-sonnet-5-6' });
    for (const bad of [{ llmModel: '   ' }, { llmModel: 'x'.repeat(201) }, { llmModel: 'a\u0000b' }, { family: 'no such family' }]) {
      expect((await refusal(report(orca1, { sessionId: s.id, ...bad })))?.code).toBe('BAD_USER_INPUT');
    }
    expect(await read(s.id)).toMatchObject({ llmModel: 'claude-sonnet-5-6', modelReportVersion: null });
    expect(await record(kit)).toMatchObject({ lastUsedModel: null });
    expect(await uses(orca1)).toEqual(Array(4).fill([null, 'BAD_USER_INPUT']));
  });

  it('stores a time the host says is in the future as the server\'s now, so it cannot shut out later reports', async () => {
    const s = await session(kit, 'orca1');
    const first = await report(orca1, { sessionId: s.id, observedAt: new Date(Date.now() + 3_600_000) });
    expect((await read(s.id)).modelReportedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const second = await report(orca1, { sessionId: s.id, llmModel: 'claude-haiku-5-5', observedVersion: first.modelReportVersion });
    expect(second.applied).toBe(true);
  });
});

describe('#9336 the newest information counts (QANZ)', () => {
  it('a host that read Opus before the session reported Sonnet changes nothing', async () => {
    const s = await session(kit, 'orca1');
    const first = await report(orca1, { sessionId: s.id });
    const held = first.modelReportVersion; // taken BEFORE the session file is read
    const observedAt = new Date();
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    const current = (await read(s.id)).modelReportVersion;
    expect(current).not.toBe(held);
    const late = await report(orca1, { sessionId: s.id, observedAt, observedVersion: held });
    expect(late).toEqual({ applied: false, modelReportVersion: current });
    expect(await read(s.id)).toMatchObject({ llmModel: 'claude-sonnet-5-6', modelReportVersion: current });
    expect((await record(kit)).lastUsedModel).toBe('claude-sonnet-5-6');
    expect(await uses(orca1)).toEqual([[1, null], [0, null]]);
  });

  it('a report with no observed version loses to any earlier report', async () => {
    const s = await session(kit, 'orca1');
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    expect((await report(orca1, { sessionId: s.id })).applied).toBe(false);
    expect((await read(s.id)).llmModel).toBe('claude-sonnet-5-6');
  });

  it('a report about an earlier moment changes nothing, even with the current version', async () => {
    const s = await session(kit, 'orca1');
    const seen = new Date(Date.now() - 60_000);
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    const current = (await read(s.id)).modelReportVersion;
    expect((await report(orca1, { sessionId: s.id, observedAt: seen, observedVersion: current })).applied).toBe(false);
    expect((await read(s.id)).llmModel).toBe('claude-sonnet-5-6');
  });

  it('a wrong host reading replaces a correct report only until the next report', async () => {
    const s = await session(kit, 'orca1');
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    const wrong = await report(orca1, { sessionId: s.id, llmModel: 'claude-haiku-5-5', observedVersion: (await read(s.id)).modelReportVersion });
    expect(wrong.applied).toBe(true);
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    expect(await read(s.id)).toMatchObject({ llmModel: 'claude-sonnet-5-6' });
  });

  it('start, updateSession and resume each replace the version when they report a model or family, and only then', async () => {
    const version = async (id: string) => (await read(id)).modelReportVersion;
    const bare = await M.startSession({}, { input: { id: generateId(), tool: 'claude-code', workerRef: ada.id, appRef: appId } }, ctx(holderId));
    expect(await version(bare.id)).toBeNull();
    const s = await M.startSession({}, { input: { id: generateId(), tool: 'claude-code', workerRef: kit.id, appRef: appId, llmModel: 'claude-sonnet-5-6' } }, ctx(holderId));
    const seen = [await version(s.id)];
    expect(seen[0]).toEqual(expect.any(String));
    await M.updateSession({}, { id: s.id, branch: 'x', effort: 'HIGH' }, ctx(holderId));
    expect(await version(s.id)).toBe(seen[0]);
    await M.updateSession({}, { id: s.id, family: 'glm' }, ctx(holderId));
    seen.push(await version(s.id));
    await M.resumeSession({}, { input: { session: s.id, llmModel: 'claude-sonnet-5-6' } }, ctx(holderId));
    seen.push(await version(s.id));
    expect(new Set(seen).size).toBe(3);
  });

  it('a report about the same instant as the one that stands counts', async () => {
    const s = await session(kit, 'orca1');
    const at = new Date(Date.now() - 1_000);
    const first = await report(orca1, { sessionId: s.id, observedAt: at });
    expect((await report(orca1, { sessionId: s.id, observedAt: at, llmModel: 'claude-haiku-5-5', observedVersion: first.modelReportVersion })).applied).toBe(true);
  });
});

/** Takes a lock in a transaction of its own, starts `call`, and once it waits behind that lock runs `then` and commits. */
async function behind<T>(
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  call: () => Promise<T>,
  then: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<T> {
  let pending!: Promise<T>;
  try {
    await db.$transaction(async (tx) => {
      await lock(tx);
      pending = call();
      pending.catch(() => undefined);
      await waitForLockWaitersBlockedBy(db, await backendPid(tx), 1, 3_000);
      await then(tx);
    }, { timeout: 20_000 });
  } finally {
    // The call must be over before the test is, also when an assertion above failed: it would run into the next test.
    await pending?.catch(() => undefined);
  }
  return pending;
}
const lockWorker = (w: { id: string }) => (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM workers WHERE id = ${w.id} FOR UPDATE`;

// Longer than the wait for a lock waiter, so a lock that is gone fails its own test and leaves no transaction open behind it.
describe('#9336 a report judges what stands when it holds its locks', { timeout: 30_000 }, () => {
  it('a version that moves while the report waits for the session row discards it', async () => {
    const s = await session(kit, 'orca1');
    const late = await behind(
      (tx) => tx.$queryRaw`SELECT id FROM sessions WHERE id = ${s.id} FOR UPDATE`,
      () => report(orca1, { sessionId: s.id }),
      (tx) => tx.session.update({ where: { id: s.id }, data: { llmModel: 'claude-sonnet-5-6', modelReportVersion: 'moved' } }),
    );
    expect(late).toEqual({ applied: false, modelReportVersion: 'moved' });
    expect((await read(s.id)).llmModel).toBe('claude-sonnet-5-6');
  });

  it('takes the worker row before the session row, the order a bind takes them in', async () => {
    const s = await session(kit, 'orca1');
    const answer = await behind<{ applied: boolean }>(
      lockWorker(kit),
      () => report(orca1, { sessionId: s.id }),
      // Refused outright (55P03) if the waiting report already holds the session.
      () => db.$queryRaw`SELECT id FROM sessions WHERE id = ${s.id} FOR UPDATE NOWAIT`,
    );
    expect(answer.applied).toBe(true);
  });

  it('a placement removed while the report waits for the host setup refuses it', async () => {
    await platformPlacements([kit]);
    const s = await session(kit, null);
    const answer = behind(
      (tx) => lockHostSetup(tx, appId, 'exclusive'),
      () => report(orca1, { sessionId: s.id }),
      (tx) => tx.hostWorkerAssignment.deleteMany({ where: { appId, workerId: kit.id } }),
    );
    expect(await refusal(answer)).toEqual(NOT_FOUND);
    expect((await read(s.id)).llmModel).toBeNull();
  });

  it('a session bound to another worker while the report waits is not written under the first one\'s lock', async () => {
    const s = await session(kit, 'orca1');
    const answer = behind(
      lockWorker(kit),
      () => report(orca1, { sessionId: s.id }),
      // On the holder's own connection: a report that held the session here would be a deadlock Postgres ends, not a hang.
      (tx) => tx.session.update({ where: { id: s.id }, data: { workerId: ada.id } }),
    );
    expect(await refusal(answer)).toEqual(NOT_FOUND);
    expect((await record(ada)).lastUsedModel).toBeNull();
  });
});

describe('#9336 which sessions a host may report', () => {
  it('its own: a session it started, or of a worker the platform placed there', async () => {
    const launched = await session(kit, 'orca1');
    expect((await report(orca1, { sessionId: launched.id })).applied).toBe(true);
    await platformPlacements([ada]);
    const byHand = await session(ada, null);
    expect((await report(orca1, { sessionId: byHand.id })).applied).toBe(true);
  });

  it('every other session answers as a missing one, and each refusal is a recorded key use', async () => {
    const otherHosts = await session(kit, 'orca2');
    const ended = await session(ada, 'orca1', { endedAt: new Date() });
    const deleted = await session(ada, 'orca1', { deletedAt: new Date() });
    const unbound = await db.session.create({ data: { id: generateId(), type: 'DEVELOPER', appId, userId: holderId } });
    const zed = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: otherAppId, agentId, name: 'Zed', slug: 'zed' } });
    const elsewhere = await session(zed, 'orca1', { appId: otherAppId });
    for (const sessionId of [generateId(), otherHosts.id, ended.id, deleted.id, unbound.id, elsewhere.id]) {
      expect(await refusal(report(orca1, { sessionId }))).toEqual(NOT_FOUND);
    }
    expect(await uses(orca1)).toEqual(Array(6).fill([null, 'SESSION_NOT_FOUND']));
    for (const s of [otherHosts, ended, deleted, unbound, elsewhere]) expect((await read(s.id)).llmModel).toBeNull();
  });

  it('a host\'s own registration is no proof: a session started by hand stays outside without platform placements', async () => {
    await listed(orca1, [kit]);
    const byHand = await session(kit, null);
    expect(await refusal(report(orca1, { sessionId: byHand.id }))).toEqual(NOT_FOUND);
  });

  it('with platform placements, a host that lists another host\'s worker is refused for its session', async () => {
    await platformPlacements([kit], 'orca2');
    await listed(orca1, [kit]);
    const s = await session(kit, null);
    expect(await refusal(report(orca1, { sessionId: s.id }))).toEqual(NOT_FOUND);
    expect((await report(orca2, { sessionId: s.id })).applied).toBe(true);
  });

  it('a placement left in the table is no proof once the App has turned platform placements off', async () => {
    await platformPlacements([kit]);
    await db.app.update({ where: { id: appId }, data: { hostSetupSource: 'host' } });
    const s = await session(kit, null);
    expect(await refusal(report(orca1, { sessionId: s.id }))).toEqual(NOT_FOUND);
  });

  it('a revoked scope or key is refused the same way for a real session and a missing one', async () => {
    const s = await session(kit, 'orca1');
    await M.revokeAppKeyScope({}, { id: orca1.id, scope: 'host:operate' }, ctx(managerId));
    const real = await refusal(report(orca1, { sessionId: s.id }));
    expect(real?.code).toBe('APP_KEY_SCOPE_REQUIRED');
    expect(await refusal(report(orca1, { sessionId: generateId() }))).toEqual(real);
    await db.appKey.update({ where: { id: orca2.id }, data: { revokedAt: new Date() } });
    expect(await refusal(report(orca2, { sessionId: s.id }))).toEqual(real);
    expect((await read(s.id)).llmModel).toBeNull();
    expect((await uses(orca1)).at(-1)).toEqual([null, 'APP_KEY_SCOPE_REQUIRED']);
  });

  it('a person cannot use the door', async () => {
    const s = await session(kit, 'orca1');
    expect((await refusal(M.reportHostSessionModel({}, { input: { appRef: appId, sessionId: s.id, llmModel: 'x', observedAt: new Date() } }, ctx(managerId))))?.code)
      .toBe('HOST_KEY_REQUIRED');
  });
});

describe('#9336 how the host gets the version', () => {
  it('its desired-state read gives the version of a session it may report on, to its own key alone', async () => {
    await listed(orca1, [kit, ada]);
    const mine = await session(kit, 'orca1');
    const byHand = await session(ada, null);
    const first = await report(orca1, { sessionId: mine.id });
    await M.updateSession({}, { id: byHand.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    const versions = async (c: Context) => Object.fromEntries((await desired(c)).map((r) => [r.openSessionId, r.modelReportVersion ?? null]));
    expect(await versions(keyCtx(orca1))).toEqual({ [mine.id]: first.modelReportVersion, [byHand.id]: null });
    expect(await versions(ctx(managerId))).toEqual({ [mine.id]: null, [byHand.id]: null });
  });

  it('with platform placements, a placed worker\'s hand-started session carries it too', async () => {
    await platformPlacements([ada]);
    const s = await session(ada, null);
    await M.updateSession({}, { id: s.id, llmModel: 'claude-sonnet-5-6' }, ctx(holderId));
    const [row] = await desired(keyCtx(orca1));
    expect(row!.modelReportVersion).toBe((await read(s.id)).modelReportVersion);
  });
});
