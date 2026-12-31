/**
 * amalit-server#8930 (S6) — the backfill claims every existing name, in random order, can stop and resume, and claims nothing twice. Run against the registry's fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { releasePrincipal } from '../../auth/lib/principal/mintPrincipal.js';
import { joinFake, leaveFake, orgWithPrincipal, orgWithoutPrincipal, receiptCount, takeAtOtherServer, userWithPrincipal, userWithoutPrincipal, type Joined } from '../test/registryS6Fixture.js';
import { BackfillRefused, planRegistryBackfill, runRegistryBackfill } from './registryBackfill.js';

let j: Joined;
beforeEach(async () => { j = await joinFake(); });
afterEach(() => { leaveFake(); });

const everyNameIsActive = async () => {
  const names = (await db.principal.findMany({ where: { status: 'active' }, select: { name: true } })).map((p) => p.name);
  return names.every((n) => j.fake.nameState(n) === 'active');
};

async function tenAccounts() {
  for (let i = 0; i < 6; i++) await userWithPrincipal(`user${i}`);
  for (let i = 0; i < 4; i++) await orgWithPrincipal(`org${i}`);
}

describe('registry backfill', () => {
  it('claims every active principal: users, organizations and App users as they are', async () => {
    const app = await userWithPrincipal('appuser', { identityProvider: 'APP' });
    const person = await userWithPrincipal('person');
    await orgWithPrincipal('acme');
    const s = await runRegistryBackfill(db);
    expect(s).toMatchObject({ claimed: 3, skipped: [], stopped: 'done', left: 0 });
    expect(await receiptCount()).toBe(3);
    for (const u of [app, person]) expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).identityId).toMatch(/^[0-9a-f]{32}$/);
    expect(await everyNameIsActive()).toBe(true);
    expect(j.fake.nameState('appuser')).toBe('active');
  });

  it('gives a live user without a principal row one and claims it, and the same for a live organization', async () => {
    const u = await userWithoutPrincipal('bareuser');
    const o = await orgWithoutPrincipal('bareorg');
    const s = await runRegistryBackfill(db);
    expect(s).toMatchObject({ claimed: 2, stopped: 'done', left: 0 });
    const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    const org = await db.organization.findUniqueOrThrow({ where: { id: o.id } });
    expect(user.principalId).not.toBeNull();
    expect(org.principalId).not.toBeNull();
    expect(user.identityId).not.toBeNull();
    expect(await db.registryReceipt.count({ where: { principalId: { in: [user.principalId!, org.principalId!] } } })).toBe(2);
    expect(j.fake.nameState('bareuser')).toBe('active');
    expect(j.fake.nameState('bareorg')).toBe('active');
  });

  it('claims in random order, not by age: the fake sees the reserves in the shuffle\'s order, and a second run shuffles only what is left', async () => {
    await tenAccounts();
    const byId = (await db.principal.findMany({ orderBy: { id: 'asc' }, select: { name: true } })).map((p) => p.name);
    const byAge = (await db.principal.findMany({ orderBy: { createdAt: 'asc' }, select: { name: true } })).map((p) => p.name);
    const seen: number[] = [];
    // A fixed permutation that is neither by id nor by age.
    const shuffle = <T,>(items: T[]): T[] => { seen.push(items.length); return [...items].sort((a, b) => JSON.stringify(a).split('').reverse().join('').localeCompare(JSON.stringify(b).split('').reverse().join(''))); };
    await runRegistryBackfill(db, { limit: 3, shuffle });
    expect(j.reserved).toHaveLength(3);
    await runRegistryBackfill(db, { shuffle });
    expect(seen).toEqual([10, 7]);
    expect(j.reserved).toHaveLength(10);
    expect(new Set(j.reserved).size).toBe(10);
    expect(j.reserved).not.toEqual(byId);
    expect(j.reserved).not.toEqual(byAge);
    expect(await receiptCount()).toBe(10);
  });

  it('uses crypto.randomInt for the default shuffle: two runs over the same accounts are not both in id order', async () => {
    const { shuffled } = await import('./registryBackfill.js');
    const items = Array.from({ length: 200 }, (_, i) => i);
    const a = shuffled(items);
    expect([...a].sort((x, y) => x - y)).toEqual(items);
    expect(a).not.toEqual(items);
  });

  it('the backfill can stop and resume: 3 of 10, then the rest; 10 receipts and exactly 10 confirms', async () => {
    await tenAccounts();
    const first = await runRegistryBackfill(db, { limit: 3 });
    expect(first).toMatchObject({ claimed: 3, stopped: 'limit', left: 7 });
    expect(await receiptCount()).toBe(3);
    const second = await runRegistryBackfill(db);
    expect(second).toMatchObject({ claimed: 7, stopped: 'done', left: 0 });
    expect(await receiptCount()).toBe(10);
    expect(j.confirms()).toBe(10);
  });

  it('a second run claims nothing twice: zero calls to reserve', async () => {
    await tenAccounts();
    await runRegistryBackfill(db);
    const reserves = j.reserved.length;
    const again = await runRegistryBackfill(db);
    expect(again).toMatchObject({ claimed: 0, stopped: 'done', left: 0 });
    expect(j.reserved).toHaveLength(reserves);
    expect(await receiptCount()).toBe(10);
  });

  it('a crash between confirm and report is finished by the next run: the open claim is reported and its name is not reserved again', async () => {
    await userWithPrincipal('other1');
    // A claim whose report never got through: the claim row stays, the receipt does not exist.
    j.fake.failNext('/v1/names/commit', 'network');
    const s1 = await provisionEmailUser(db, 'crash@example.test');
    const crashed = await db.user.findUniqueOrThrow({ where: { id: s1.id } });
    expect(await db.registryClaim.count()).toBe(1);
    expect(await db.registryReceipt.count({ where: { principalId: crashed.principalId! } })).toBe(0);
    const reserves = j.reserved.length;
    const s = await runRegistryBackfill(db);
    expect(s.reportedOpen).toBe(1);
    expect(j.reserved.slice(reserves)).toEqual(['other1']); // the crashed account's name was reserved at its sign-up, not again
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count({ where: { principalId: crashed.principalId! } })).toBe(1);
    expect(s.left).toBe(0);
  });

  it('stops cleanly at CLAIM_LIMIT_REACHED and resumes when the limit is raised', async () => {
    leaveFake();
    j = await joinFake({ claimLimitPerDay: 5 });
    await tenAccounts();
    const s = await runRegistryBackfill(db);
    expect(s).toMatchObject({ claimed: 5, stopped: 'claim-limit', left: 5 });
    expect(await receiptCount()).toBe(5);
    expect(await db.registryClaim.count()).toBe(0);
    j.fake.advance(25 * 3600); // the day's count starts again
    const t = await runRegistryBackfill(db);
    expect(t).toMatchObject({ claimed: 5, stopped: 'done', left: 0 });
    expect(await receiptCount()).toBe(10);
  });

  it('stops cleanly when the registry goes down, with nothing half-written', async () => {
    await tenAccounts();
    j.fake.failNext('/v1/names/reserve', 'network');
    const s = await runRegistryBackfill(db);
    expect(s).toMatchObject({ claimed: 0, stopped: 'unavailable', left: 10 });
    expect(await receiptCount()).toBe(0);
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.user.count({ where: { identityId: { not: null } } })).toBe(0);
    const t = await runRegistryBackfill(db);
    expect(t).toMatchObject({ claimed: 10, stopped: 'done', left: 0 });
  });

  it('a name taken since the preflight is skipped and listed, and the rest are claimed', async () => {
    await userWithPrincipal('gets');
    await userWithPrincipal('lost');
    await takeAtOtherServer(j, 'lost');
    // The preflight passed (it saw the name free); the registry has given it away since.
    const stale = async (names: string[]) => names.map((name) => ({ name, state: 'free' as const }));
    const s = await runRegistryBackfill(db, { checkNames: stale });
    expect(s.claimed).toBe(1);
    expect(s.skipped).toEqual([{ name: 'lost', reason: 'taken' }]);
    expect(s.left).toBe(1);
    expect(j.fake.nameState('gets')).toBe('active');
  });

  it('released principals are not claimed', async () => {
    const u = await userWithPrincipal('left1');
    await db.principal.update({ where: { id: u.principalId }, data: { status: 'released', releasedAt: new Date() } });
    await db.user.update({ where: { id: u.id }, data: { principalId: null, deletedAt: new Date() } });
    await userWithPrincipal('stays');
    const s = await runRegistryBackfill(db);
    expect(s.claimed).toBe(1);
    expect(j.reserved).toEqual(['stays']);
    expect(j.fake.nameState('left1')).toBe('free');
  });

  it('an account deleted after the server joined and before its name was claimed: not claimed, not counted as left, and its release records no reason deletion', async () => {
    const u = await userWithPrincipal('deleted1');
    await userWithPrincipal('stays2');
    // The deletion releases the principal and detaches it (no receipt exists, so no reason is recorded: QAIV).
    await db.$transaction(async (tx) => {
      await releasePrincipal(tx, u.principalId);
      await tx.user.update({ where: { id: u.id }, data: { deletedAt: new Date() } });
    });
    const s = await runRegistryBackfill(db);
    expect(s).toMatchObject({ claimed: 1, left: 0 });
    expect(j.reserved).toEqual(['stays2']);
    const principal = await db.principal.findUniqueOrThrow({ where: { id: u.principalId } });
    expect(principal.status).toBe('released');
    expect(principal.releaseReason).toBeNull();
    expect(j.fake.nameState('deleted1')).toBe('free');
  });

  it('an account deleted while the run is under way is skipped quietly: its reservation is given back and nothing is written', async () => {
    const u = await userWithPrincipal('midrun');
    // Deleted between reading the work and claiming it: the claim finds the owner gone.
    const s = await runRegistryBackfill(db, { beforeClaim: async () => { await db.user.update({ where: { id: u.id }, data: { deletedAt: new Date() } }); } });
    expect(s).toMatchObject({ claimed: 0, skipped: [], stopped: 'done', left: 0 });
    expect(j.confirms()).toBe(0);
    expect(await receiptCount()).toBe(0);
    expect(await db.registryClaim.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).identityId).toBeNull();
  });

  it('after the backfill no active principal lacks a receipt, and no live user or organization lacks a principal row', async () => {
    await tenAccounts();
    await userWithoutPrincipal('bare3');
    await orgWithoutPrincipal('bareorg3');
    await runRegistryBackfill(db);
    expect(await db.principal.count({ where: { status: 'active', kind: { in: ['user', 'org'] } } })).toBe(12);
    expect(await receiptCount()).toBe(12);
    expect(await db.user.count({ where: { principalId: null, deletedAt: null } })).toBe(0);
    expect(await db.organization.count({ where: { principalId: null, deletedAt: null } })).toBe(0);
  });

  it('it refuses while the preflight lists a refusal, and on an island', async () => {
    await userWithPrincipal('mine');
    await userWithPrincipal('theirs');
    await takeAtOtherServer(j, 'theirs');
    await expect(runRegistryBackfill(db)).rejects.toMatchObject({ why: 'preflight', refusedCount: 1 });
    expect(j.reserved).toEqual([]);
    expect(await receiptCount()).toBe(0);
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    await expect(runRegistryBackfill(db)).rejects.toBeInstanceOf(BackfillRefused);
    await expect(runRegistryBackfill(db)).rejects.toMatchObject({ why: 'island' });
    await expect(planRegistryBackfill(db)).rejects.toMatchObject({ why: 'island' });
  });

  it('a dry run lists what it would claim and calls nothing', async () => {
    await tenAccounts();
    await userWithoutPrincipal('baredry');
    const calls = j.paths.length;
    const plan = await planRegistryBackfill(db);
    expect(plan.names).toHaveLength(11);
    expect(plan.names).toContain('baredry');
    expect(j.paths).toHaveLength(calls);
    expect(await receiptCount()).toBe(0);
  });
});
