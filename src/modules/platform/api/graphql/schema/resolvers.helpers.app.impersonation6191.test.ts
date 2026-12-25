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

/**
 * A database per table, each with its own spy. `member` says whether the target holds a LIVE membership row of the shared
 * organization: true is the state a support session is admitted in (reach is the one shared organization, so the target is
 * its member); false is the control that shows the predicate narrows a real outsider.
 */
function db(member: boolean) {
  const spies = { orgMember: vi.fn(async () => (member ? { organizationId: SHARED_ORG, userId: 'target' } : null)), appMember: vi.fn(async () => null), app: vi.fn(async () => null) };
  const table = (spy: ReturnType<typeof vi.fn>) => ({ findFirst: spy, findUnique: spy });
  return { spies, any: () => Object.values(spies).some((spy) => spy.mock.calls.length > 0),
    db: { orgMember: table(spies.orgMember), appMember: table(spies.appMember), app: table(spies.app) } };
}

describe('#6191 appViewIsMemberOnly under impersonation', () => {
  it('on an organization App reached through the shared organization, a member target gets the full view, decided with no read of the target\'s memberships', async () => {
    const { any, db: d } = db(true);
    expect(await appViewIsMemberOnly({ userId: 'target', impersonation, db: d } as any, app)).toBe(false);
    expect(any()).toBe(false);
  });
  it('control: without impersonation the same member is also not narrowed, and the organization membership is read to decide it', async () => {
    const { spies, db: d } = db(true);
    expect(await appViewIsMemberOnly({ userId: 'target', db: d } as any, app)).toBe(false);
    expect(spies.orgMember).toHaveBeenCalled();
  });
  it('control: without impersonation a caller who is not a member of the organization is narrowed (the predicate bites)', async () => {
    const { db: d } = db(false);
    expect(await appViewIsMemberOnly({ userId: 'outsider', db: d } as any, app)).toBe(true);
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
