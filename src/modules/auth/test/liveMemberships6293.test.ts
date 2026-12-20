/**
 * #6293 — the per-request membership memo: what it shares, what it never shares, and who has none.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { liveMembershipsOf, type MembershipReads } from '../lib/auth/liveMemberships.js';
import { requireOrgRole } from '../lib/auth/requireOrgRole.js';
import { withoutRequestCaches, type AuthRequest } from '../lib/auth/authRequest.js';

const USER = 'u6293m';
const LIVE = 'o6293m-live';
const OTHER = 'o6293m-other';
const REVOKED = 'o6293m-revoked';
const GONE = 'o6293m-gone';

beforeAll(async () => {
  await cleanDb(db);
  await db.user.create({ data: { id: USER, handle: 'h6293m' } });
  for (const id of [LIVE, OTHER, REVOKED, GONE]) {
    await db.organization.create({ data: { id, name: id, urn: `${id}.example`, deletedAt: id === GONE ? new Date() : null } });
  }
  await db.orgMember.create({ data: { organizationId: LIVE, userId: USER, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: OTHER, userId: USER, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: REVOKED, userId: USER, role: 'OWNER', deletedAt: new Date() } });
  await db.orgMember.create({ data: { organizationId: GONE, userId: USER, role: 'OWNER' } });
});

const reads = () => vi.spyOn(db.orgMember, 'findMany');
beforeEach(() => vi.restoreAllMocks());

const ids = (rows: Array<{ organizationId: string }>) => rows.map((r) => r.organizationId).sort();

describe('#6293 liveMembershipsOf', () => {
  it('reads once per memo and leaves out a revoked membership and a deleted organization', async () => {
    const spy = reads();
    const memo: MembershipReads = new Map();
    const [a, b] = await Promise.all([liveMembershipsOf(db, USER, undefined, memo), liveMembershipsOf(db, USER, undefined, memo)]);
    expect(ids(a)).toEqual([LIVE, OTHER]);
    expect(b).toBe(a);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('keeps the impersonation restriction in the key: a narrowed read and an unnarrowed one never answer each other', async () => {
    const memo: MembershipReads = new Map();
    expect(ids(await liveMembershipsOf(db, USER, undefined, memo))).toEqual([LIVE, OTHER]);
    expect(ids(await liveMembershipsOf(db, USER, LIVE, memo))).toEqual([LIVE]);
  });

  it('#7053: an empty restriction names no organization, so it matches none: it is not the absence of one', async () => {
    for (const memo of [undefined, new Map() as MembershipReads]) {
      expect(await liveMembershipsOf(db, USER, '', memo)).toEqual([]);
      expect(ids(await liveMembershipsOf(db, USER, undefined, memo))).toEqual([LIVE, OTHER]);
    }
  });

  it('keys by user, and reads nothing for a missing one', async () => {
    const memo: MembershipReads = new Map();
    await liveMembershipsOf(db, USER, undefined, memo);
    expect(await liveMembershipsOf(db, 'someone-else', undefined, memo)).toEqual([]);
    expect(await liveMembershipsOf(db, '', undefined, memo)).toEqual([]);
  });

  it('without a memo every call reads', async () => {
    const spy = reads();
    await liveMembershipsOf(db, USER, undefined, undefined);
    await liveMembershipsOf(db, USER, undefined, undefined);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a failed read is not remembered', async () => {
    const memo: MembershipReads = new Map();
    reads().mockRejectedValueOnce(new Error('pool exhausted'));
    await expect(liveMembershipsOf(db, USER, undefined, memo)).rejects.toThrow('pool exhausted');
    expect(ids(await liveMembershipsOf(db, USER, undefined, memo))).toEqual([LIVE, OTHER]);
  });

  it('#7053: a transaction\'s client never answers from the memo, nor fills it', async () => {
    const memo: MembershipReads = new Map();
    const before = liveMembershipsOf(db, USER, undefined, memo);
    expect(ids(await before)).toEqual([LIVE, OTHER]);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: OTHER, userId: USER } }, data: { deletedAt: new Date() } });
    try {
      expect(ids(await db.$transaction((tx) => liveMembershipsOf(tx, USER, undefined, memo)))).toEqual([LIVE]);
      expect([...memo.values()]).toEqual([before]);
    } finally {
      await db.orgMember.update({ where: { organizationId_userId: { organizationId: OTHER, userId: USER } }, data: { deletedAt: null } });
    }
  });

  it('a transaction-time copy of the context carries no memo', () => {
    const ctx = { db, userId: USER, roles: [], membershipReadsCache: new Map() } as unknown as AuthRequest;
    expect('membershipReadsCache' in withoutRequestCaches(ctx)).toBe(false);
  });

  it.each([
    [LIVE, 'READER', true], [LIVE, 'ADMIN', false], [OTHER, 'ADMIN', true], [OTHER, 'OWNER', false],
    [REVOKED, 'READER', false], [GONE, 'READER', false], ['o6293m-none', 'READER', false],
  ] as const)('requireOrgRole answers %s %s the same with and without the memo', async (org, role, admitted) => {
    for (const membershipReadsCache of [undefined, new Map()]) {
      const ctx = { db, userId: USER, roles: [], membershipReadsCache } as unknown as AuthRequest;
      const answer = await requireOrgRole(ctx, org, role).then(() => true, () => false);
      expect(answer).toBe(admitted);
    }
  });
});
