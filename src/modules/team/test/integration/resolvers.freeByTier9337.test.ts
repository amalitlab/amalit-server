/**
 * #9337 (slice C of #2252) — `TeamRoster.freeByTier`: how many workers are free now, and how many there are, per model
 * tier (hrn:node:hadronmemory.com:specs:cor:agt:060:04, Proposed). One row each for low, mid and high, then one for the
 * null tier ("no model reported, or one the platform cannot place"); zero rows are returned, not left out.
 *
 * The tier is the matcher's `workerTier` (a bound worker's binding model; an unbound one's last-used model, or its
 * host assignment's while the record is empty), so a row's own `tier` and the count can differ for an unbound worker.
 * A worker no live host can launch is counted under null and is never free. A task's own run settings are not counted.
 * The roster's read gate is unchanged: a caller refused the roster gets the same refusal.
 */
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { registerHost } from '../../lib/agentTasks/hosts.js';

const M = resolvers.Mutation as any;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let app: { id: string };
let agentId: string;
let mia: { id: string };
let outsider: { id: string };
let admin: { id: string };
let orgId: string;

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Tiers', urn: `tiers-${n}.example` } });
  orgId = org.id;
  admin = await db.user.create({ data: { githubId: 810_000 + n, githubUsername: `ft-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 820_000 + n, githubUsername: `ft-mia-${n}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 830_000 + n, githubUsername: `ft-out-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `tiers-${n}.example:team`, hostSetupSource: 'server' }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
});

const worker = (name: string, data: Record<string, unknown> = {}) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id, ...data }, select: { id: true } });
/** A bound worker: an open session reporting `model`. */
async function bound(name: string, model: string | null, data: Record<string, unknown> = {}) {
  const w = await worker(name, data);
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId, userId: mia.id, family: 'claude', llmModel: model, startedAt: ago(1), updatedAt: ago(1) } });
  return w;
}
/** A worker a live host can launch as claude, with an assignment naming `model`. */
async function launchable(w: { id: string }, model: string | null) {
  await db.hostWorkerAssignment.create({
    data: { id: generateId(), appId: app.id, hostId: 'h1', workerId: w.id, workdir: `wt/${w.id}`, family: 'claude', model, createdByUserId: mia.id },
  });
  await registerHost(db, { appId: app.id, hostId: 'h1', label: 'h1', pollIntervalSeconds: 60, workers: [{ workerId: w.id, family: 'claude', worktrees: [`wt/${w.id}`] }] }, new Date());
}
const makeBusy = (w: { id: string }) => db.workerAvailability.create({ data: { workerId: w.id, state: 'unavailable', reason: 'other', setAt: ago(60), setBy: 'holder', setByUserId: mia.id } as any });

type Row = { tier: string | null; free: number; total: number };
async function read(userId = mia.id, appRef = app.id, selection = 'freeByTier { tier free total } workers { worker { name } free: freeForWork tier }') {
  const result = await server.executeOperation({ query: `{ teamRoster(appRef: "${appRef}") { ${selection} } }` }, { contextValue: ctx(userId) });
  if (result.body.kind !== 'single') throw new Error('unexpected incremental result');
  return result.body.singleResult;
}
async function rows(): Promise<Row[]> {
  const r = await read();
  expect(r.errors).toBeUndefined();
  return (r.data as any).teamRoster.freeByTier;
}
const byTier = (r: Row[], tier: string | null) => r.find((x) => x.tier === tier);

describe('#9337 TeamRoster.freeByTier', () => {
  it('counts free and total in all four rows: low, mid, high, and no model reported', async () => {
    await bound('Ada', 'claude-opus-5-5');
    await makeBusy(await bound('Bo', 'claude-opus-5-5'));
    await bound('Cy', 'claude-sonnet-5-5');
    await bound('Di', 'claude-sonnet-5-5');
    await makeBusy(await bound('Ed', 'claude-haiku-5-5'));
    await bound('Flo', 'a-model-nobody-maps');
    await bound('Gus', null);
    const r = await rows();
    expect(r.map((x) => x.tier)).toEqual(['low', 'mid', 'high', null]);
    expect(byTier(r, 'high')).toEqual({ tier: 'high', free: 1, total: 2 });
    expect(byTier(r, 'mid')).toEqual({ tier: 'mid', free: 2, total: 2 });
    expect(byTier(r, 'low')).toEqual({ tier: 'low', free: 0, total: 1 });
    expect(byTier(r, null)).toEqual({ tier: null, free: 2, total: 2 });
  });

  it('adds up: the totals are the roster rows, the free counts the rows with free: true; a tier with nobody free returns 0', async () => {
    await bound('Ada', 'claude-opus-5-5');
    await makeBusy(await bound('Ed', 'claude-haiku-5-5'));
    await bound('Gus', null);
    const res = await read();
    expect(res.errors).toBeUndefined();
    const { freeByTier, workers } = (res.data as any).teamRoster;
    expect(freeByTier.reduce((n: number, x: Row) => n + x.total, 0)).toBe(workers.length);
    expect(freeByTier.reduce((n: number, x: Row) => n + x.free, 0)).toBe(workers.filter((x: any) => x.free).length);
    expect(byTier(freeByTier, 'low')).toEqual({ tier: 'low', free: 0, total: 1 });
    expect(byTier(freeByTier, 'mid')).toEqual({ tier: 'mid', free: 0, total: 0 });
  });

  it('an App with no workers still returns the four rows, all zero', async () => {
    expect(await rows()).toEqual([
      { tier: 'low', free: 0, total: 0 }, { tier: 'mid', free: 0, total: 0 }, { tier: 'high', free: 0, total: 0 }, { tier: null, free: 0, total: 0 },
    ]);
  });

  it('a retired worker is counted nowhere', async () => {
    await bound('Ada', 'claude-opus-5-5');
    await bound('Old', 'claude-opus-5-5', { retiredAt: new Date() });
    const r = await rows();
    expect(byTier(r, 'high')).toEqual({ tier: 'high', free: 1, total: 1 });
    expect(r.reduce((n, x) => n + x.total, 0)).toBe(1);
  });

  it('an unbound worker with a recorded model counts under that model\'s tier while its own row\'s tier is null', async () => {
    const w = await worker('Una', { lastUsedFamily: 'claude', lastUsedModel: 'claude-sonnet-5-5' });
    await launchable(w, 'claude-opus-5-5'); // the host says high; the record, which holds a model, says mid
    const res = await read();
    expect(res.errors).toBeUndefined();
    const t = (res.data as any).teamRoster;
    expect(t.workers[0]).toMatchObject({ worker: { name: 'Una' }, tier: null, free: true });
    expect(byTier(t.freeByTier, 'mid')).toEqual({ tier: 'mid', free: 1, total: 1 });
    expect(byTier(t.freeByTier, 'high')).toEqual({ tier: 'high', free: 0, total: 0 });
  });

  it('an unbound worker with an empty record counts under its host assignment\'s model', async () => {
    await launchable(await worker('Una'), 'claude-opus-5-5');
    const r = await rows();
    expect(byTier(r, 'high')).toEqual({ tier: 'high', free: 1, total: 1 });
    expect(byTier(r, null)).toEqual({ tier: null, free: 0, total: 0 });
  });

  it('a worker no live host can launch counts under the null tier, even if its record names a model, and is never free', async () => {
    await worker('Una', { lastUsedFamily: 'claude', lastUsedModel: 'claude-opus-5-5' });
    const r = await rows();
    expect(byTier(r, null)).toEqual({ tier: null, free: 0, total: 1 });
    expect(byTier(r, 'high')).toEqual({ tier: 'high', free: 0, total: 0 });
  });

  it('a task\'s own run settings do not change the count', async () => {
    const w = await worker('Una', { lastUsedFamily: 'claude', lastUsedModel: 'claude-sonnet-5-5' });
    await launchable(w, null);
    const before = await rows();
    const task = await db.agentTask.create({ data: { appId: app.id, title: 'Heavy', ownerUserId: mia.id, runTier: 'high', runModel: 'claude-opus-5-5' } });
    expect(await rows()).toEqual(before);
    expect(byTier(before, 'mid')).toEqual({ tier: 'mid', free: 1, total: 1 });
    // The same task open and assigned to the worker: the worker's own load makes it not free (a fact of the worker, not of
    // the task's settings), but the task's high tier and exact model leave it under mid: nothing moves to high.
    await db.agentTask.update({ where: { id: task.id }, data: { assigneeWorkerId: w.id, assignedAt: new Date() } });
    const held = await rows();
    expect(byTier(held, 'mid')).toEqual({ tier: 'mid', free: 0, total: 1 });
    expect(byTier(held, 'high')).toEqual({ tier: 'high', free: 0, total: 0 });
    expect(held.reduce((n, x) => n + x.total, 0)).toBe(1);
  });

  it('keeps the roster\'s read gate: a caller refused the roster gets the same refusal, with or without the field', async () => {
    const plain = await read(outsider.id, app.id, 'workers { worker { name } }');
    const withField = await read(outsider.id, app.id, 'freeByTier { tier free total }');
    expect(plain.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
    expect(withField.errors?.map((e) => [e.message, e.extensions?.code])).toEqual(plain.errors?.map((e) => [e.message, e.extensions?.code]));
    expect(withField.data).toEqual(plain.data);
  });
});
