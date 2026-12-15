import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../../test/mergeConsent.js';
import { orgQueries } from './resolvers.query.org.js';
import { orgMutations } from './resolvers.mutation.org.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

beforeEach(() => cleanDb(db));
const preview = (input: { source: string; target: string; consentProof?: string }, ctx: AuthRequest) =>
  (orgQueries as any).mergeUsersPreview({}, { input }, ctx);
async function fixture() {
  const admin = await db.user.create({ data: { handle: 'preview-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'preview-source', email: 'source@example.test', googleId: 'source-google' } });
  const target = await db.user.create({ data: { handle: 'preview-target', email: 'target@example.test' } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  return { admin, source, target, proof, ctx: { db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest };
}

describe('#838 consent-bound read-only user merge preview', () => {
  it('previews the target and credential outcomes without consuming the proof, then the same proof executes', async () => {
    const f = await fixture();
    const key = { proofHash: createHash('sha256').update(f.proof).digest('hex') };
    const before = await db.userMergeConsent.findUniqueOrThrow({ where: key });
    const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
    const plan = await preview(input, f.ctx);
    expect(plan.credentialsGained).toContain('googleId');
    expect(plan.credentialsLost).toContain('email');
    expect(plan.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'googleId', winner: 'SOURCE' }),
      expect.objectContaining({ field: 'email', winner: 'TARGET', sourceDropped: true }),
    ]));
    expect(plan.blockers).toEqual([]);
    const after = await db.userMergeConsent.findUniqueOrThrow({ where: key });
    expect(after).toEqual(before);
    expect(await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).toEqual(f.source);
    expect(await db.user.findUniqueOrThrow({ where: { id: f.target.id } })).toEqual(f.target);
    const merged = await orgMutations.mergeUsers({}, { input }, f.ctx);
    expect(merged.googleId).toBe(f.source.googleId);
    expect(merged.email).toBe(f.target.email);
    expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).email).toBeNull();
  });

  it('returns a uniform consent refusal before looking up an unknown or deleted account', async () => {
    const f = await fixture();
    const errors = [];
    for (const input of [
      { source: 'not-a-real-user', target: f.target.id },
      { source: f.source.id, target: f.target.id, consentProof: 'wrong' },
      { source: f.target.id, target: f.source.id, consentProof: f.proof },
    ]) {
      try { await preview(input, f.ctx); throw new Error('unexpected success'); }
      catch (e: any) { errors.push({ message: e.message, extensions: e.extensions }); }
    }
    expect(errors).toHaveLength(3);
    expect(errors.every(e => e.extensions?.code === 'MERGE_CONSENT_REQUIRED')).toBe(true);
    expect(errors[0]).toEqual(errors[1]);
    expect(errors[1]).toEqual(errors[2]);
  });

  it('rejects disallowed credential contexts before looking up accounts', async () => {
    const f = await fixture();
    for (const ctx of [
      { ...f.ctx, apiKeyId: 'key' }, { ...f.ctx, appId: 'app' }, { ...f.ctx, sessionId: 'session' },
      { ...f.ctx, impersonation: { adminUserId: f.admin.id, reason: 'test' } },
    ]) await expect(preview({ source: 'unknown', target: 'unknown' }, ctx as AuthRequest))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});
