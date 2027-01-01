/**
 * #1642 / DU-1: execution authority is checked before account lookup or writes. amalit-server#8145 (cor:api:010:02,
 * QYI A) replaced the platform-admin gate with the starter's: only whoever started the proof executes it, whatever
 * its platform role, and a caller who did not start it is refused before either lookup.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { resolveUserRef } from '../../../lib/entityRef/userRef.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import { requestedMergePair } from '../../../lib/userMergeConsent.js';

vi.mock('../../../lib/entityRef/userRef.js', () => ({ resolveUserRef: vi.fn() }));
vi.mock('../../../controller/operations/mergeUsers.js', () => ({ mergeUsers: vi.fn() }));
vi.mock('../../../lib/userMergeConsent.js', async (original) => ({
  ...(await original<typeof import('../../../lib/userMergeConsent.js')>()), requestedMergePair: vi.fn(),
}));

const lookup = vi.mocked(resolveUserRef);
const consolidate = vi.mocked(mergeUsers);
const requestedPair = vi.mocked(requestedMergePair);
const request = (roles: AuthRequest['roles'], userId?: string) => orgMutations.mergeUsers(
  {}, { input: { source: 'source-ref', target: 'target-ref', consentProof: 'mock-proof' } },
  { workerCredential: null, db: {} as AuthRequest['db'], roles, userId },
);

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockImplementation(async (_db, ref) => ({ id: ref === 'source-ref' ? 'source-id' : 'target-id' } as Awaited<ReturnType<typeof resolveUserRef>>));
  consolidate.mockResolvedValue({ id: 'target-id' } as Awaited<ReturnType<typeof mergeUsers>>);
  requestedPair.mockResolvedValue(null);
});

describe('#1642 mergeUsers containment (#8145: the starter, not a platform role)', () => {
  it.each([{ roles: ['READER'] }, { roles: [] }, { roles: ['ADMIN'] }, { roles: ['OWNER'] }] as { roles: AuthRequest['roles'] }[])(
    'refuses a caller with platform roles $roles who did not start the proof, before either lookup', async ({ roles }) => {
      await expect(request(roles, 'caller-id')).rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_REQUIRED' } });
      expect(requestedPair).toHaveBeenCalledWith(expect.anything(), 'mock-proof', 'caller-id');
      expect(lookup).not.toHaveBeenCalled();
      expect(consolidate).not.toHaveBeenCalled();
    });

  it('refuses unauthenticated callers FORBIDDEN before the proof is read', async () => {
    await expect(request(undefined)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(requestedPair).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(consolidate).not.toHaveBeenCalled();
  });

  it.each([['READER'], ['ADMIN'], ['OWNER']] as const)('the starter with platform role %s executes', async (role) => {
    requestedPair.mockResolvedValue({ sourceUserId: 'source-id', targetUserId: 'target-id' });
    await expect(request([role], 'starter-id')).resolves.toMatchObject({ id: 'target-id' });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(consolidate).toHaveBeenCalledWith(expect.anything(), {
      sourceUserId: 'source-id', targetUserId: 'target-id',
      actorUserId: 'starter-id', consentProof: 'mock-proof',
    });
  });
});
