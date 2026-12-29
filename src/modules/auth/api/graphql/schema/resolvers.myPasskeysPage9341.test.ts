/**
 * #9341 (#2213 S5, cor:api:120:04): `myPasskeysPage`, the additive page of `myPasskeys`. Pins: the page refuses with the old
 * field's two codes BEFORE any passkey is read; the total counts the owner's passkeys, revoked ones included, and nobody else's;
 * the pages joined are the old field's rows in its order; the size edges are the shared `pageArgs`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../../test/softPasskey.js';
import { cancelFirstPasskey, issueCancelToken } from '../../../lib/passkeys/cancel.js';
import { passkeyQueries } from './resolvers.passkeys.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

const Q = passkeyQueries as any;
let ana: string;
let bea: string;

const ctx = (over: Partial<AuthRequest>): AuthRequest => ({ db, roles: ['READER'], ...over } as AuthRequest);
const page = (c: AuthRequest, a: Record<string, unknown> = {}) => Q.myPasskeysPage({}, a, c);

beforeEach(async () => {
  await cleanDb(db);
  ana = (await db.user.create({ data: { handle: 'pg-ana', roles: [] } })).id;
  bea = (await db.user.create({ data: { handle: 'pg-bea', roles: [] } })).id;
  for (let i = 0; i < 24; i++) await insertSoftPasskey(db, ana, softPasskey(), { label: `k${String(i).padStart(2, '0')}` });
  await insertSoftPasskey(db, bea, softPasskey(), { label: 'bea only' });
  // One of ana's is revoked: it stays in the list and in the total.
  const first = await insertSoftPasskey(db, ana, softPasskey(), { firstWindow: true, label: 'k99' });
  const token = await db.$transaction((tx) => issueCancelToken(tx, first));
  await cancelFirstPasskey(db, { token, ip: '203.0.113.4', userAgent: 'MailApp/9' });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('myPasskeysPage', () => {
  it('25 passkeys: the default page has 20, total 25, hasMore; the pages joined equal the old field, revoked included', async () => {
    const first = await page(ctx({ userId: ana }));
    expect(first).toMatchObject({ total: 25, hasMore: true });
    expect(first.items).toHaveLength(20);
    const second = await page(ctx({ userId: ana }), { offset: 20 });
    expect(second).toMatchObject({ total: 25, hasMore: false });
    const old = await Q.myPasskeys({}, {}, ctx({ userId: ana }));
    expect([...first.items, ...second.items]).toEqual(old);
    expect(old.some((p: any) => p.revokedAt !== null)).toBe(true);
    expect(old.map((p: any) => p.label)).not.toContain('bea only');
  });

  it('the size edges follow the shared rules: 0, null, negative, over 200 and an offset past the end', async () => {
    const c = ctx({ userId: ana });
    expect(await page(c, { limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page(c, { limit: null })).items).toHaveLength(20);
    expect(await page(c, { limit: -4 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page(c, { limit: 100_000 })).items).toHaveLength(25);
    expect(await page(c, { limit: 5, offset: 99 })).toEqual({ items: [], total: 25, hasMore: false });
    expect((await page(c, { limit: 2, offset: -7 })).items).toEqual((await page(c, { limit: 2 })).items);
    expect(await page(ctx({ userId: bea }))).toMatchObject({ total: 1, hasMore: false });
  });

  it.each([
    ['no user', 'none', 'UNAUTHENTICATED'],
    ['an App key, even one acting for the owner', 'appKey', 'UNAUTHENTICATED'],
    ['an impersonation session', 'impersonation', 'FORBIDDEN'],
  ] as const)('refuses %s with the old field\'s code, before any passkey is read', async (_c, kind, code) => {
    // Resolved here, not in the table: `ana` and `bea` are set in `beforeEach`.
    const resolved: Partial<AuthRequest> = kind === 'none' ? {}
      : kind === 'appKey' ? { userId: ana, appId: 'some-app' }
      : { userId: ana, impersonation: { adminUserId: bea } as unknown as AuthRequest['impersonation'] };
    const find = vi.spyOn(db.passkeyCredential, 'findMany');
    const count = vi.spyOn(db.passkeyCredential, 'count');
    await expect(page(ctx(resolved))).rejects.toMatchObject({ extensions: { code } });
    await expect(Q.myPasskeys({}, {}, ctx(resolved))).rejects.toMatchObject({ extensions: { code } });
    expect(find).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });
});
