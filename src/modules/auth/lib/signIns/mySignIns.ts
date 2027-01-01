/**
 * amalit-server#9061: what a person is told about their own sign-ins. How each one came to the account is not part of
 * it, and neither is the email address.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { LinkProvider } from './records.js';
import { connectedSignIns } from './strongSignIns.js';
import { anotherWayIn, connectableProviders, emailIsAWayIn } from './waysIn.js';

const PUBLIC_NAME = { apple: 'APPLE', google: 'GOOGLE', github: 'GITHUB' } as const satisfies Record<LinkProvider, string>;

export const LAST_WAY_IN_REASON = 'This is the only way to sign in to your account. Add another sign-in before you remove it.';

export async function readMySignIns(db: PrismaClient, userId: string) {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      appleId: true, googleId: true, githubId: true, githubUsername: true, email: true,
      providerSignInRecords: { select: { provider: true, addedAt: true } },
    },
  });
  const addedAt = new Map(user.providerSignInRecords.map((r) => [r.provider, r.addedAt]));
  return {
    signIns: connectedSignIns(user).map((p) => {
      const canDisconnect = anotherWayIn(user, p);
      return {
        provider: PUBLIC_NAME[p], addedAt: addedAt.get(p) ?? null, canDisconnect,
        disconnectBlockedReason: canDisconnect ? null : LAST_WAY_IN_REASON,
      };
    }),
    hasEmail: emailIsAWayIn(user),
    connectable: connectableProviders().map((p) => PUBLIC_NAME[p]),
  };
}
