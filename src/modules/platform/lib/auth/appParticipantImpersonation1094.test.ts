/**
 * #1094 — `isAppParticipant` is bounded to the shared org under impersonation.
 *
 * Moved from `core/test/integration/resolvers.impersonation.test.ts` (#6153) without a change to a case: the predicate is
 * platform's (`./appParticipantRead.ts`), so a core test reaching it would be a tie the module boundary check refuses.
 * The setup is that file's, cut to what these cases read: org A (the shared org) and org B, an org-A ADMIN who starts a
 * support session on mike, a CONTRIBUTOR of both.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { credentialContextOf } from '../../../auth/test/credentialContext.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from './appParticipantRead.js';

// JWT_SECRET is set in vitest.config.ts env.

type StartResult = { session: { id: string; expiresAt: Date; reason: string | null }; token: string };

const startImpersonation = resolvers.Mutation.startImpersonation as (
  p: unknown,
  a: { orgRef: string; userRef: string; reason?: string | null },
  c: Context,
) => Promise<StartResult>;

let orgA: { id: string };
let orgB: { id: string };
let admin: { id: string }; // org-A ADMIN
let mike: { id: string }; // target: member of A and B

const userCtx = (u: { id: string }): Context => ({ db, userId: u.id, roles: [] }) as unknown as Context;

function makeReq(token: string): Request {
  return { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
}

/** Start a session as org-A admin targeting mike; return {session, token, ctx-from-token}. */
async function startAsAdmin(): Promise<StartResult & { impCtx: Context }> {
  const result = await startImpersonation(
    {},
    { orgRef: orgA.id, userRef: mike.id, reason: 'support ticket 42' },
    userCtx(admin),
  );
  const auth = await credentialContextOf(makeReq(result.token), db);
  expect(auth.userId).toBe(mike.id); // sanity: the token resolves before each scenario
  return { ...result, impCtx: { db, ...auth } as Context };
}

beforeEach(async () => {
  await cleanDb(db);
  const mkUser = (handle: string) =>
    db.user.create({ data: { id: generateId(), handle, name: handle, email: `${handle}@x.io`, roles: ['READER'] as never } });
  admin = await mkUser('impadmin');
  mike = await mkUser('impmike');
  orgA = await db.organization.create({ data: { id: generateId(), name: 'Org A', urn: 'imp-org-a' } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'Org B', urn: 'imp-org-b' } });
  const mkMember = (org: { id: string }, u: { id: string }, role: string) =>
    db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: role as never } });
  await mkMember(orgA, admin, 'ADMIN');
  await mkMember(orgA, mike, 'CONTRIBUTOR');
  await mkMember(orgB, mike, 'CONTRIBUTOR');
});

describe('#1094 — isAppParticipant is bounded to the shared org under impersonation', () => {
  // A case per PREDICATE, not per surface. `impersonationSweep.test.ts` has a
  // case per resolver module and did not catch this arm, because the gap was
  // inside a SHARED predicate that several surfaces reach through — the
  // fifth instance of the #876 class, in a predicate written after that sweep.
  let appInSharedOrg: { id: string; organizationId: string | null; ownerUserId: string | null };
  let appInOtherOrg: { id: string; organizationId: string | null; ownerUserId: string | null };
  let userOwnedApp: { id: string; organizationId: string | null; ownerUserId: string | null };
  let impCtx: Context;

  beforeEach(async () => {
    const mkApp = (data: Record<string, unknown>) =>
      db.app.create({ data: { id: generateId(), name: 'a', ...data } as never });
    appInSharedOrg = (await mkApp({ organizationId: orgA.id, urn: 'imp-org-a:app' })) as never;
    appInOtherOrg = (await mkApp({ organizationId: orgB.id, urn: 'imp-org-b:app' })) as never;
    userOwnedApp = (await mkApp({ ownerUserId: mike.id, urn: `${mike.id}:own-app` })) as never;
    // mike is an AppMember of all three. Crucially he is NOT an org
    // CONTRIBUTOR of orgB via the App — he is a member of orgB directly, so
    // the org arm would admit him too; the App used for the negative case
    // therefore has to be judged on the AppMember arm alone, which is why the
    // out-of-scope assertion below ALSO pins the org arm staying closed.
    for (const app of [appInSharedOrg, appInOtherOrg, userOwnedApp]) {
      await db.appMember.create({ data: { appId: app.id, userId: mike.id, role: 'member' } });
    }
    ({ impCtx } = await startAsAdmin());
  });

  it('DENIES an App outside the shared org, even though the target is an AppMember', async () => {
    // The bug: the AppMember arm ran a bare `appMember.findUnique` on
    // ctx.userId, which under impersonation is the TARGET — so it answered a
    // question about the target's memberships anywhere, bypassing the org
    // bound that makes a support session safe.
    expect(await isAppParticipant(impCtx, appInOtherOrg)).toBe(false);
  });

  it('still ADMITS an App inside the shared org — the bound narrows, it does not deny', async () => {
    // The narrowing control, and the reason this is bounded rather than a flat
    // `if (ctx.impersonation) return false`. `requireOrgRole` and
    // `isOrgMemberOrAdmin` both already say "under impersonation only the
    // session's shared org may admit"; this arm now says the same thing. A
    // blanket denial would have been a different rule from the two neighbours.
    expect(await isAppParticipant(impCtx, appInSharedOrg)).toBe(true);
  });

  it('DENIES a user-owned App under impersonation (unchanged, and for a different reason)', async () => {
    // The owner arm denies outright — not because identity-scoped things are
    // always denied, but because a user-owned App has NO org, so it can never
    // satisfy a shared-org bound. Same rule, degenerate case.
    expect(await isAppParticipant(impCtx, userOwnedApp)).toBe(false);
  });

  it('appNodes gives a support session the IN-SCOPE team space, and not the out-of-scope one', async () => {
    // PR #1107 review, @codex P2. Fixing the predicate made a caller-level veto
    // obsolete: `appNodes` set `participant = !ctx.impersonation && …` as a #1093
    // stopgap, which denied the arm for IN-SCOPE sessions too — a support
    // session lost the team chat, worklog and epics of an App inside the very
    // org it was scoped to, while the dedicated surfaces admitted them.
    //
    // This asserts the pair, because removing a veto is only correct if the
    // thing underneath it still refuses: in-scope team space visible,
    // out-of-scope App refused outright.
    const mkTeamSpace = async (app: { id: string }, orgId: string, slug: string) => {
      // `sharedMemoryOfAgentId` is what makes this row RECOGNISABLE as the
      // App's team space (the #723 "adopted" key). Without it
      // resolveAppTeamSpaceMemoryIds falls through to the legacy arm, which
      // recognises a row by its URN shape — so a plainly-named fixture is not a
      // team space at all, and the assertion below would have failed for a
      // reason that has nothing to do with impersonation.
      const agent = await db.agent.create({
        data: { id: generateId(), organizationId: orgId, urn: `${slug}:ag-${generateId().slice(-6)}`, name: 'ag' } as never,
      });
      const mem = await db.memory.create({
        data: {
          id: generateId(), organizationId: orgId, appId: app.id,
          sharedMemoryOfAgentId: agent.id,
          urn: `${slug}:team`, name: `${slug}-team`, class: 'app',
        } as never,
      });
      await db.node.create({
        data: { id: generateId(), memoryId: mem.id, loc: `chats:team`, name: 'team chat', tags: [] },
      });
      return mem;
    };
    await mkTeamSpace(appInSharedOrg, orgA.id, 'imp-org-a');
    await mkTeamSpace(appInOtherOrg, orgB.id, 'imp-org-b');

    const appNodes = resolvers.Query.appNodes as (
      p: unknown, a: { appRef: string }, c: Context,
    ) => Promise<{ loc: string }[]>;

    const inScope = await appNodes({}, { appRef: appInSharedOrg.id }, impCtx);
    expect(inScope.map((n) => n.loc)).toContain('chats:team');

    // The out-of-scope App is refused entirely — the org bound, not merely a
    // narrower scope.
    await expect(appNodes({}, { appRef: appInOtherOrg.id }, impCtx)).rejects.toThrow();
  });

  it('the bound is impersonation-specific: mike himself is still a participant everywhere', async () => {
    // Without this, a fix that simply denied the AppMember arm would pass every
    // assertion above while breaking ordinary participation.
    const mikeCtx = { db, userId: mike.id, roles: ['READER'] } as Context;
    expect(await isAppParticipant(mikeCtx, appInOtherOrg)).toBe(true);
    expect(await isAppParticipant(mikeCtx, appInSharedOrg)).toBe(true);
    expect(await isAppParticipant(mikeCtx, userOwnedApp)).toBe(true);
  });
});
