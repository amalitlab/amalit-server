/**
 * hadron-internal#246: the login methods a verified login callback writes are ONE set. The JWT claim's type, the fresh
 * sign-in gate and the merge-consent approval read it from one constant, so a method added to one is added to all.
 */
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { transportRateIdentity } from '../lib/rateLimit/identity.js';
import { beginUserMergeConsent, approveUserMergeConsent } from '../lib/userMergeConsent.js';
import { requireFreshPortalPerson } from '../lib/auth/freshPortalSignIn.js';
import { portalPersonCtx } from '../test/portalPerson.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';
import { LOGIN_METHODS, isLoginMethod, type LoginMethod, type AmalitJwtPayload } from './jwt.js';

beforeEach(() => cleanDb(db));

const ACCEPTED = ['github', 'google', 'apple', 'email'];
/** Values no login callback writes: each gate must refuse every one, so a gate that alone admits another method is caught. */
const OUTSIDE = ['dev', 'passkey'];
const code = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => ((e as { extensions?: { code?: string } }).extensions?.code) ?? String(e));

describe('hadron-internal#246: one set of login methods', () => {
  it('the set is exactly the four methods the login callbacks write', () => {
    expect([...LOGIN_METHODS]).toEqual(ACCEPTED);
    for (const m of ACCEPTED) expect(isLoginMethod(m), m).toBe(true);
    for (const m of ['dev', 'passkey', 'GitHub', '', 'toString', 1, null, undefined]) expect(isLoginMethod(m), String(m)).toBe(false);
  });

  it('the JWT claim\'s method type is that set', () => {
    expectTypeOf<LoginMethod>().toEqualTypeOf<NonNullable<AmalitJwtPayload['login']>['method']>();
    expectTypeOf<LoginMethod>().toEqualTypeOf<(typeof LOGIN_METHODS)[number]>();
  });

  it('no gate restates the list: the three places read the constant, and each gate refuses on exactly that guard', () => {
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    const restated = /'github'\s*[,|]\s*'google'/;
    for (const rel of ['./jwt.ts', '../lib/auth/freshPortalSignIn.ts', '../lib/userMergeConsent.ts']) {
      const text = rel === './jwt.ts' ? read(rel).replace(/export const LOGIN_METHODS[^;]*;/, '') : read(rel);
      expect(restated.test(text), rel).toBe(false);
    }
    // Each gate's refusal is the guard and nothing else: a second condition beside it could admit a method of its own.
    for (const rel of ['../lib/auth/freshPortalSignIn.ts', '../lib/userMergeConsent.ts']) {
      expect(read(rel), rel).toContain('!isLoginMethod(login.method)) throw');
    }
  });

  it.each(ACCEPTED)('the fresh sign-in gate accepts %s and refuses a method outside the set', async (method) => {
    const user = await db.user.create({ data: { handle: `lm246-${method}`, roles: ['READER'] } });
    expect(await requireFreshPortalPerson(await portalPersonCtx(db, user.id, { method: method as LoginMethod }) as never)).toBe(user.id);
    for (const other of OUTSIDE) {
      const outside = { ...(await portalPersonCtx(db, user.id)), login: { at: Date.now() - 60_000, method: other } };
      expect(await code(requireFreshPortalPerson(outside as never)), other).toBe('FRESH_SIGN_IN_REQUIRED');
    }
  });

  it.each(ACCEPTED)('the merge-consent approval accepts %s and refuses a method outside the set', async (method) => {
    const admin = await db.user.create({ data: { handle: 'lm246-admin', roles: ['ADMIN'] } });
    const source = await db.user.create({ data: { handle: 'lm246-source' } });
    const target = await db.user.create({ data: { handle: 'lm246-target' } });
    const { proof } = await beginUserMergeConsent(db, source.id, target.id, admin.id, transportRateIdentity({ workerCredential: null, userId: admin.id }));
    const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: createHash('sha256').update(proof).digest('hex') } });
    const ctx = (userId: string, m: string) => ({ workerCredential: null, db, userId, roles: ['READER'], login: { at: row.createdAt.getTime(), method: m } }) as unknown as AuthRequest;
    for (const other of OUTSIDE) expect(await code(approveUserMergeConsent(ctx(source.id, other), proof, source.id, target.id)), other).toBe('MERGE_CONSENT_REQUIRED');
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).sourceLoginAt).toBeNull();
    expect(await approveUserMergeConsent(ctx(source.id, method), proof, source.id, target.id)).toBe(true);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).sourceLoginMethod).toBe(method);
  });
});
