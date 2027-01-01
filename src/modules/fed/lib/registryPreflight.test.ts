/**
 * amalit-server#8930 (S6) — the preflight lists what the registry would refuse, changes nothing, and keeps to the pace. Run against the registry's fake.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NameCheck } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { joinFake, leaveFake, orgWithPrincipal, orgWithoutPrincipal, takeAtOtherServer, userWithPrincipal, userWithoutPrincipal, type Joined } from '../test/registryS6Fixture.js';
import { CHECK_CALLS_PER_MINUTE, CHECK_NAMES_PER_CALL, checkNamesPaced, runRegistryPreflight } from './registryPreflight.js';
import type { PaceClock } from './registryPace.js';

let j: Joined;
beforeEach(async () => { j = await joinFake(); });
afterEach(() => { leaveFake(); });

const tables = async () => ({
  principals: await db.principal.count(), users: await db.user.count(), orgs: await db.organization.count(),
  receipts: await db.registryReceipt.count(), claims: await db.registryClaim.count(),
  handles: (await db.user.findMany({ select: { id: true, handle: true, principalId: true }, orderBy: { id: 'asc' } })),
});

describe('registry preflight', () => {
  it('lists a local name the registry holds as active, one that is retired, one that is a reserved word, and one that starts with tmp-, each with its reason', async () => {
    const held = await userWithPrincipal('heldname');
    const retired = await userWithPrincipal('retiredname');
    const word = await orgWithPrincipal('reservedword');
    const tmp = await userWithPrincipal('tmp-abc123');
    await userWithPrincipal('fine');
    await takeAtOtherServer(j, 'heldname');
    j.fake.importRetired(['retiredname']);
    j.fake.reserveWord('reservedword');
    const r = await runRegistryPreflight(db);
    const by = new Map(r.refused.map((x) => [x.name, x]));
    expect(by.get('heldname')).toMatchObject({ reason: 'active', kind: 'user', ownerId: held.id, principalId: held.principalId, of: 'principal' });
    expect(by.get('retiredname')).toMatchObject({ reason: 'taken', ownerId: retired.id });
    expect(by.get('reservedword')).toMatchObject({ reason: 'taken', kind: 'org', ownerId: word.id });
    expect(by.get('tmp-abc123')).toMatchObject({ reason: 'tmp', ownerId: tmp.id });
    expect(by.has('fine')).toBe(false);
    expect(r.refused).toHaveLength(4);
  });

  it('lists a name the registry calls invalid', async () => {
    // A root shaped like an identity id (32 hex digits) is outside the registry's rule.
    const idShaped = '0123456789abcdef0123456789abcdef';
    await userWithPrincipal(idShaped);
    const r = await runRegistryPreflight(db);
    expect(r.refused.map((x) => [x.name, x.reason])).toEqual([[idShaped, 'invalid']]);
  });

  it('lists a live user without a principal row, a live organization without a principal row, and a user with an illegal stored handle', async () => {
    const u = await userWithoutPrincipal('Nopricipal');
    const o = await orgWithoutPrincipal('NoPrincipalOrg');
    const bad = await userWithoutPrincipal('not a handle!');
    await takeAtOtherServer(j, 'nopricipal');
    await takeAtOtherServer(j, 'noprincipalorg', 'org');
    const r = await runRegistryPreflight(db);
    expect(r.refused).toEqual(expect.arrayContaining([
      expect.objectContaining({ of: 'user', ownerId: u.id, principalId: null, name: 'nopricipal', reason: 'active' }),
      expect.objectContaining({ of: 'org', ownerId: o.id, principalId: null, name: 'noprincipalorg', reason: 'active' }),
    ]));
    expect(r.refused).toHaveLength(2);
    expect(r.illegalHandles).toEqual([{ userId: bad.id }]);
  });

  it('does not list a deleted user or organization without a principal row, nor a released principal', async () => {
    const u = await userWithoutPrincipal('gone1');
    await db.user.update({ where: { id: u.id }, data: { deletedAt: new Date() } });
    const o = await orgWithoutPrincipal('gone2');
    await db.organization.update({ where: { id: o.id }, data: { deletedAt: new Date() } });
    const rel = await userWithPrincipal('gone3');
    await db.principal.update({ where: { id: rel.principalId }, data: { status: 'released', releasedAt: new Date() } });
    await takeAtOtherServer(j, 'gone1');
    const r = await runRegistryPreflight(db);
    expect(r.refused).toEqual([]);
    expect(r.counts.toClaim).toBe(0);
  });

  it('a clean server passes with the right counts, and the claim limit is the names to claim and a tenth more', async () => {
    for (let i = 0; i < 10; i++) await userWithPrincipal(`person${i}`);
    await orgWithPrincipal('acme');
    await userWithoutPrincipal('bare');
    await orgWithoutPrincipal('bareorg');
    const done = await userWithPrincipal('claimed');
    await db.registryReceipt.create({ data: { principalId: done.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
    const r = await runRegistryPreflight(db);
    expect(r.refused).toEqual([]);
    expect(r.counts).toEqual({ activePrincipalsUser: 11, activePrincipalsOrg: 1, usersWithoutPrincipal: 1, orgsWithoutPrincipal: 1, withReceipt: 1, toClaim: 13, claimLimit: 15 });
  });

  it('makes at most 20 check calls a minute and sends at most 100 names a call', async () => {
    const names = Array.from({ length: 2_150 }, (_, i) => `name${i}`);
    let t = 0;
    const clock: PaceClock = { now: () => t, sleep: async (ms) => { t += ms; } };
    const calls: Array<{ at: number; n: number }> = [];
    const checkNames = async (batch: string[]): Promise<NameCheck[]> => {
      calls.push({ at: t, n: batch.length });
      return batch.map((name) => ({ name, state: 'free' as const }));
    };
    await checkNamesPaced(names, { checkNames, clock });
    expect(calls).toHaveLength(22);
    expect(Math.max(...calls.map((c) => c.n))).toBe(CHECK_NAMES_PER_CALL);
    for (const c of calls) expect(calls.filter((d) => d.at > c.at - 60_000 && d.at <= c.at).length).toBeLessThanOrEqual(CHECK_CALLS_PER_MINUTE);
    expect(calls.at(-1)!.at).toBeGreaterThanOrEqual(60_000);
  });

  it('changes nothing, locally or at the registry', async () => {
    await userWithPrincipal('someone');
    await userWithoutPrincipal('bareone');
    await orgWithoutPrincipal('bareorgone');
    const before = await tables();
    await runRegistryPreflight(db);
    expect(await tables()).toEqual(before);
    expect(j.paths.filter((p) => p !== '/v1/names/check')).toEqual([]);
    expect(j.fake.nameState('someone')).toBe('free');
    expect(j.fake.calls().every((c) => c.path === '/v1/names/check')).toBe(true);
  });
});
