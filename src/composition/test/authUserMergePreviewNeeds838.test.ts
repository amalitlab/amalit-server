import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanDb } from '../../shared/test/helpers.js';
import { approvedMergeProof } from '../../modules/auth/test/mergeConsent.js';
import { orgQueries } from '../../modules/auth/api/graphql/schema/resolvers.query.org.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { NeedsNotComposedError, uncomposeNeedsForTests } from '../../shared/lib/needs.js';
import { provideAuthNeeds } from '../hooks.js';
import { db } from '../../shared/integrations/db/client.js';
import type { AuthRequest } from '../../modules/auth/lib/auth/authRequest.js';

let restore: (() => void) | undefined;
beforeEach(() => cleanDb(db));
afterEach(() => { restore?.(); restore = undefined; });

describe('#838 preview owner slots', () => {
  it('the production composition fills each slot from its owner', () => {
    restore = authNeeds.clearForTests();
    provideAuthNeeds();
    expect(authNeeds.providers()).toMatchObject({ userMergeCollisions: ['platform'], userMergeOpenAlarmCount: ['proj'] });
  });
  it('refuses per call when either owner is absent instead of returning a partial plan', async () => {
    restore = authNeeds.clearForTests();
    expect(authNeeds.unfilled()).not.toContain('auth.userMergeCollisions');
    expect(authNeeds.unfilled()).not.toContain('auth.userMergeOpenAlarmCount');
    await expect(authNeeds.use('userMergeCollisions')({ db } as AuthRequest, 'source', 'target'))
      .rejects.toThrow('Merge preview is unavailable');
    await expect(authNeeds.use('userMergeOpenAlarmCount')(db, 'source', 'target'))
      .rejects.toThrow('Merge preview is unavailable');
  });
  it('refuses the actual preview when an owner is absent without consuming consent', async () => {
    const admin = await db.user.create({ data: { handle: 'slot-admin', roles: ['ADMIN'] } });
    const source = await db.user.create({ data: { handle: 'slot-source' } });
    const target = await db.user.create({ data: { handle: 'slot-target' } });
    const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
    restore = authNeeds.clearForTests();
    await expect(orgQueries.mergeUsersPreview({}, { input: { source: source.id, target: target.id, consentProof: proof } },
      { workerCredential: null, db, userId: admin.id, roles: ['ADMIN'] })).rejects.toThrow('Merge preview is unavailable');
    expect(await db.userMergeConsent.count({ where: { requestedBy: admin.id, consumedAt: { not: null } } })).toBe(0);
  });
  it('refuses to read either slot when composition was never loaded', () => {
    restore = uncomposeNeedsForTests();
    expect(() => authNeeds.use('userMergeCollisions')).toThrow(NeedsNotComposedError);
    expect(() => authNeeds.use('userMergeOpenAlarmCount')).toThrow(NeedsNotComposedError);
  });
});
