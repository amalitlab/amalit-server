/**
 * App Review demo access (approved by Holger 2026-07-27: a curated,
 * trackable reviewer account for a password-less platform — the stores'
 * reviewers cannot read a demo inbox, so the magic link alone can't
 * give them access). ACTIVE ONLY when BOTH env vars are set:
 *
 *   - `REVIEW_DEMO_EMAIL` — the one address it applies to.
 *   - `REVIEW_DEMO_CODE`  — the fixed code from the review notes.
 *
 * When an email sign-in form receives exactly that address, no mail is
 * sent; a code-entry page renders instead, and the correct code signs
 * into the EXISTING user with that email (never auto-creates). Scope
 * is deliberately minimal: one account, static secret in the
 * deployment env, normal session semantics, failures indistinguishable
 * from a wrong code. Unset either var and the path does not exist.
 *
 * Two doors use it, and both decide here so they cannot drift:
 *   - the apps: `POST /oauth/authorize/email` and its `/code` (`oauth.ts`);
 *   - the portal: `POST /auth/email` and `/auth/email/code`
 *     (`../api/emailSignInRoutes.ts`), which a reviewer needs to open the
 *     portal from the app and to delete the account there.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { db } from '../../../shared/integrations/db/client.js';
import { LIVE_ORG_MEMBERSHIP } from '../lib/auth/liveOrgMembership.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';

function reviewDemoConfig(): { email: string; code: string } | null {
  const email = process.env.REVIEW_DEMO_EMAIL?.trim();
  const code = process.env.REVIEW_DEMO_CODE?.trim();
  if (!email || !code) return null;
  return { email, code };
}

/** Are both variables set? */
export function isReviewDemoActive(): boolean {
  return reviewDemoConfig() !== null;
}

/** Case-insensitive match against the configured demo address. */
export function isReviewDemoEmail(email: string): boolean {
  const config = reviewDemoConfig();
  return config !== null && email.toLowerCase() === config.email.toLowerCase();
}

/**
 * The live demo user when BOTH the address and the code are the configured ones; null for every refusal (inactive, wrong
 * address, empty or wrong code, no such user), so a caller can only give one answer. The address is part of the check at
 * every door: it is not public, so a code cannot be guessed on its own. The comparison is constant-time: both sides are hashed first so
 * length differences neither throw (timingSafeEqual requires equal lengths) nor leak.
 */
export async function reviewDemoUserFor(email: string, submitted: string) {
  const config = reviewDemoConfig();
  if (!config || !isReviewDemoEmail(email) || submitted.length === 0) return null;
  const a = createHash('sha256').update(submitted).digest();
  const b = createHash('sha256').update(config.code).digest();
  if (!timingSafeEqual(a, b)) return null;
  const user = await db.user.findFirst({
    where: { email: { equals: escapePrismaLikePattern(config.email), mode: 'insensitive' }, deletedAt: null },
  });
  return user && (await holdsNoPowerBeyondTheDemo(user)) ? user : null;
}

/**
 * The code is a shared secret in review notes, so it may sign in only a plain account: the answer for any other is the
 * refusal of a wrong code. Refused: a platform role other than READER (ADMIN, OWNER, BILLING, CONTRIBUTOR) and a live
 * OWNER or ADMIN membership of a live organization (`LIVE_ORG_MEMBERSHIP`, #1370). A misconfigured address (a platform admin's, say) then cannot be
 * opened with the code, whatever the deployment's notes say. An App's own member roles live in the platform module's
 * table, above this one, so they are not read here.
 */
async function holdsNoPowerBeyondTheDemo(user: { id: string; roles: readonly string[] }): Promise<boolean> {
  if (user.roles.some((r) => r !== 'READER')) return false;
  const org = await db.orgMember.findFirst({ where: { userId: user.id, ...LIVE_ORG_MEMBERSHIP, role: { in: ['OWNER', 'ADMIN'] } }, select: { userId: true } });
  return !org;
}

/**
 * Per-IP limiter for demo-code attempts. Unlike the send limiter this
 * COUNTS failures (`skipFailedRequests: false` default) — it exists to
 * brake code guessing, so failed guesses are exactly what must burn
 * the budget.
 */
export function buildReviewCodeRateLimit() {
  return rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limit_exceeded' },
  });
}
