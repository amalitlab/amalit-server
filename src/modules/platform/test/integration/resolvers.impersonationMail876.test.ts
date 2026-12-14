/**
 * #876: an impersonated context is refused by the mail/calendar/Drive connection gate (`requireEmailConnection`), and the
 * owner himself is not (#6153: the case moved verbatim from `core/test/integration/resolvers.impersonation.test.ts` with
 * the gate, which moved to `platform`; the setup above it is a verbatim copy of that file's, which its other cases keep).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { type AuthContext } from '../../../auth/middleware/auth.js';
import { credentialContextOf } from '../../../auth/test/credentialContext.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireEmailConnection } from '../../api/graphql/schema/resolvers.helpers.connection.js';

// JWT_SECRET is set in vitest.config.ts env.

type StartResult = { session: { id: string; expiresAt: Date; reason: string | null }; token: string };

const startImpersonation = resolvers.Mutation.startImpersonation as (
  p: unknown,
  a: { orgRef: string; userRef: string; reason?: string | null },
  c: Context,
) => Promise<StartResult>;

let orgA: { id: string };
let orgB: { id: string };
let admin: { id: string };   // org-A ADMIN
let ownerA: { id: string };  // org-A OWNER
let reader: { id: string };  // org-A READER
let mike: { id: string };    // target: member of A and B
let platformAdmin: { id: string }; // platform ADMIN, member of nothing

const userCtx = (u: { id: string }, roles: AuthContext['roles'] = []): Context =>
  ({ db, userId: u.id, roles }) as Context;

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
  const mkUser = (handle: string, roles: string[] = ['READER']) =>
    db.user.create({ data: { id: generateId(), handle, name: handle, email: `${handle}@x.io`, roles: roles as never } });
  admin = await mkUser('impadmin');
  ownerA = await mkUser('impowner');
  reader = await mkUser('impreader');
  mike = await mkUser('impmike');
  platformAdmin = await mkUser('impplatform', ['ADMIN']);
  orgA = await db.organization.create({ data: { id: generateId(), name: 'Org A', urn: 'imp-org-a' } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'Org B', urn: 'imp-org-b' } });
  const mkMember = (org: { id: string }, u: { id: string }, role: string) =>
    db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: role as never } });
  await mkMember(orgA, admin, 'ADMIN');
  await mkMember(orgA, ownerA, 'OWNER');
  await mkMember(orgA, reader, 'READER');
  await mkMember(orgA, mike, 'CONTRIBUTOR');
  await mkMember(orgB, mike, 'CONTRIBUTOR');
});

describe('org-scope: the impersonated context sees only the shared org', () => {
  let impCtx: Context;

  beforeEach(async () => {
    ({ impCtx } = await startAsAdmin());
  });

  it('1. mail/calendar/Drive: requireEmailConnection refuses (nine query fields)', async () => {
    const conn = await db.exchangeConnection.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        userId: mike.id, // the TARGET owns this mailbox
        provider: 'gmail',
        mailboxEmail: 'mike@x.io',
        toolConnectionId: 'tool-conn-1',
      },
    });
    // The owner branch would otherwise admit: ctx.userId IS conn.userId.
    await expect(requireEmailConnection(impCtx, conn.id, 'list-messages')).rejects.toThrow(
      /Forbidden/,
    );
    // ...and the same call as mike himself still works (no collateral damage).
    await expect(
      requireEmailConnection(userCtx(mike), conn.id, 'list-messages'),
    ).resolves.toMatchObject({ id: conn.id });
  });
});
