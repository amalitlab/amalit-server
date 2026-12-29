/**
 * #9067: test fixture. A user's provider sign-ins as STRONG ones (the sign-in the account was created with, or one added after a
 * fresh strong sign-in): the provider columns and S1's records, so the passkey steps accept a fresh sign-in by them.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';

let next = 910_000;

export async function strongSignIns(
  db: PrismaClient, userId: string, providers: Array<'github' | 'google' | 'apple'> = ['github', 'google'], via: 'signup' | 'provider_fresh_sign_in' = 'provider_fresh_sign_in',
): Promise<void> {
  const data: Record<string, unknown> = {};
  for (const p of providers) {
    if (p === 'github') data.githubId = ++next;
    if (p === 'google') data.googleId = `g-${++next}`;
    if (p === 'apple') data.appleId = `a-${++next}`;
  }
  const first = providers[0];
  data.identityProvider = first.toUpperCase();
  await db.user.update({ where: { id: userId }, data: data as never });
  for (const p of providers) {
    await db.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via)
      VALUES (${userId}, ${p}, ${p === first ? 'signup' : via}) ON CONFLICT (user_id, provider) DO UPDATE SET added_via = EXCLUDED.added_via`;
  }
}
