/**
 * #7733 (the optional P3s of the #7677 reviews), pinned at `revokeGrant`'s outside-manager door (#7632, cor:dmo:050:12):
 *  - S-F1: the in-transaction judge reads the user row's platform role, never the request's (a stale ADMIN in a token revokes nothing);
 *  - S-F2: an App of a deleted organization answers GRANT_NOT_MANAGER as an unknown grant does (cor:acl:140:05, "Not allowed, unknown and
 *    unseen grants get the same answer"), not the gate's FORBIDDEN;
 *  - B-F1: a non-manager's refusal and an unknown grant's each ask the outside-manager judge once (the call count, not the whole cost).
 * Called as functions with a hand-built person context, as the R2 case of resolvers.grantRevokePlatformAdmin7632.test.ts does.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { grantManageMutations } from './resolvers.grantManage.js';

const spy = vi.hoisted(() => ({ managesApp: vi.fn() }));
vi.mock('../../../lib/auth/appManagement.js', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/auth/appManagement.js')>();
  spy.managesApp.mockImplementation(actual.managesApp);
  return { ...actual, managesApp: spy.managesApp };
});

afterAll(async () => { await cleanDb(db); await dropTestActions(); });

let w: World;
let adminId: string; let outsiderId: string;
const TERMS = { target: 'logs', 'query-shape': 'counts' };
const grantRow = async (g: string) => (await db.$queryRawUnsafe<any[]>('SELECT * FROM grants WHERE id = $1', g))[0];

async function activeGrant(): Promise<string> {
  return insertGrantUnguarded(w, {
    user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
    activated_at: raw(`${DB_NOW} - interval '1 minute'`), starts_at: raw(`${DB_NOW} - interval '1 minute'`),
    expires_at: raw(`${DB_NOW} + interval '1 hour'`), max_uses: null,
  });
}
/** The refusal the call threw, or null when it revoked. */
const revoke = (ref: string, ctx: object) => grantManageMutations.revokeGrant(null, { ref }, { db, ...ctx } as never).then(() => null, (e) => e);

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  adminId = w.user2Id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  spy.managesApp.mockClear();
});

it('SETUP: the second user takes no part in the App (every case below is the outside-manager door)', async () => {
  expect(await db.orgMember.count({ where: { organizationId: w.orgId, userId: adminId } })).toBe(0);
  expect(await db.appMember.count({ where: { appId: w.appId, userId: adminId } })).toBe(0);
});

describe('#7733 S-F1: the in-transaction judge reads the user row\'s role, not the request\'s', () => {
  it('a token still carrying ADMIN for a user whose row has no role revokes nothing: the one answer, no REVOKE', async () => {
    const g = await activeGrant();
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: w.userId } });
    const unknown = await revoke(generateId(), { userId: adminId, roles: ['ADMIN'] });
    const stale = await revoke(g, { userId: adminId, roles: ['ADMIN'] });
    expect(stale).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect(stale.message).toBe(unknown.message);
    expect((await grantRow(g)).revoked_at).toBeNull();
    expect(await db.grantEvent.count({ where: { grantId: g, action: 'REVOKE' } })).toBe(0);
  });

  it('CONTROL: the same context with ADMIN on the user row revokes', async () => {
    const g = await activeGrant();
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: w.userId } });
    await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
    expect(await revoke(g, { userId: adminId, roles: ['ADMIN'] })).toBeNull();
    expect((await grantRow(g)).revoked_by).toBe(adminId);
  });
});

describe('#7733 S-F2: an App of a deleted organization answers as an unknown grant', () => {
  it('the platform admin, outside the App, gets GRANT_NOT_MANAGER (not FORBIDDEN), byte-identical to an unknown grant; nothing revoked', async () => {
    const g = await activeGrant();
    await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
    const ctx = { userId: adminId, roles: ['ADMIN'] };
    // CONTROL: before the organization is deleted this admin does revoke here (#7044), so the refusal below is the deletion's.
    const control = await activeGrant();
    expect(await revoke(control, ctx)).toBeNull();
    await db.organization.update({ where: { id: w.orgId }, data: { deletedAt: new Date() } });
    const unknown = await revoke(generateId(), ctx);
    const refused = await revoke(g, ctx);
    expect(unknown).not.toBeNull();
    expect(refused).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect(refused.message).toBe(unknown.message);
    expect((await grantRow(g)).revoked_at).toBeNull();
  });
});

describe('#7733 B-F1: a non-manager\'s refusal and an unknown grant\'s ask the judge once', () => {
  it('each asks managesApp exactly once before refusing', async () => {
    const g = await activeGrant();
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: w.userId } });
    const ctx = { userId: outsiderId, roles: [] };
    spy.managesApp.mockClear();
    expect(await revoke(g, ctx)).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    const forNonManager = spy.managesApp.mock.calls.length;
    spy.managesApp.mockClear();
    expect(await revoke(generateId(), ctx)).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect(spy.managesApp.mock.calls.length).toBe(forNonManager);
    expect(forNonManager).toBe(1);
  });
});
