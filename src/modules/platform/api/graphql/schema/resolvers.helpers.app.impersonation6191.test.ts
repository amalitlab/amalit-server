/**
 * #6191: the impersonation arms of two App predicates (cor:acl:100:02, :03; cor:acl:040:07). Both are asked here about an
 * ORGANIZATION's App reached through the session's shared organization, the only place a support session reaches them:
 * admission refuses a user-owned App to an impersonated session, and nothing here pins any answer for one.
 */
import { describe, expect, it, vi } from 'vitest';
import { appViewIsMemberOnly, isNonReaderAppMember } from './resolvers.helpers.app.js';

const SHARED_ORG = 'org-shared';
const app = { id: 'app-1', organizationId: SHARED_ORG, ownerUserId: null, deletedAt: null };
const impersonation = { orgId: SHARED_ORG };

/** A database in which the target holds nothing: every membership read answers null, and each table has its own spy. */
function emptyDb() {
  const spies = { orgMember: vi.fn(async () => null), appMember: vi.fn(async () => null), app: vi.fn(async () => null) };
  const table = (spy: ReturnType<typeof vi.fn>) => ({ findFirst: spy, findUnique: spy });
  return { spies, any: () => Object.values(spies).some((spy) => spy.mock.calls.length > 0),
    db: { orgMember: table(spies.orgMember), appMember: table(spies.appMember), app: table(spies.app) } };
}

describe('#6191 appViewIsMemberOnly under impersonation', () => {
  it('answers false for the organization App without consulting any membership of the target', async () => {
    const { any, db } = emptyDb();
    expect(await appViewIsMemberOnly({ userId: 'target', impersonation, db } as any, app)).toBe(false);
    expect(any()).toBe(false);
  });
  it('control: without impersonation the same caller and rows are narrowed, after reading them', async () => {
    const { spies, db } = emptyDb();
    expect(await appViewIsMemberOnly({ userId: 'target', db } as any, app)).toBe(true);
    expect(spies.orgMember).toHaveBeenCalled();
  });
});

describe('#6191 isNonReaderAppMember under impersonation', () => {
  const memberDb = () => ({ appMember: { findUnique: vi.fn(async () => ({ role: 'owner' })) } });
  it('never admits a support session through the target\'s App membership', async () => {
    const db = memberDb();
    expect(await isNonReaderAppMember({ userId: 'target', impersonation, db } as any, app)).toBe(false);
    expect(db.appMember.findUnique).not.toHaveBeenCalled();
  });
  it('control: without impersonation the same membership admits', async () => {
    expect(await isNonReaderAppMember({ userId: 'target', db: memberDb() } as any, app)).toBe(true);
  });
});
