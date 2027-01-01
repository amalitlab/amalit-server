/**
 * The portal's two calls after a sign-in: `POST /auth/session` exchanges the handoff code for the session JWT, and
 * `GET /auth/me` answers the signed-in person's profile (hadron-server#6899). The handlers stood in
 * `src/composition/server.ts` and moved here unchanged; `auth`'s manifest names the mount (`module.ts`,
 * `routes.session`) and the composition calls it where the routes stood.
 */
import type { Express } from 'express';
import { ACCOUNT_SUSPENDED_BODY, isSuspendedHere } from '../lib/registry/credentialSuspension.js';
import { db } from '../../../shared/integrations/db/client.js';
import { buildAuthRateAdmission } from '../auth/authRate.js';
import { signInTokenEnded, signJwt, verifyAuthenticatedJwt } from '../auth/index.js';
import { redeemLoginCode } from '../auth/authHandoff.js';
import { AccountSuspended, assertMayStartSignIn } from '../lib/registry/signInGate.js';
import { isBillingOnlyPrincipal } from '../lib/auth/billingRole.js';

export function mountSessionRoutes(app: Express): void {
  const sessionAuthRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'none', form: 'json' });
  const userAuthRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'bearer', form: 'json' });

  // #477 Sink 1 — login handoff exchange. The portal's server `load` (NOT the
  // browser) POSTs the one-time code from /auth/callback?code=… here and gets
  // the session JWT back in the response body, which it seats as an HttpOnly
  // cookie on the portal origin. The JWT never rides in a browser-visible URL.
  // `clientState` (GitHub flow) is the raw browser nonce the portal read from
  // its HttpOnly cookie; the code's stored hash must match (session fixation).
  app.post('/auth/session', sessionAuthRate, async (req, res) => {
    const body = (req.body ?? {}) as { code?: unknown; clientState?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const clientState = typeof body.clientState === 'string' ? body.clientState : undefined;
    if (!code) {
      res.status(400).json({ error: 'Missing code' });
      return;
    }

    const redeemed = await redeemLoginCode(code, clientState);
    if (!redeemed) {
      // Unknown / expired / already-redeemed / clientState mismatch all collapse
      // to one uninformative error (no probing signal).
      res.status(400).json({ error: 'Invalid or expired code' });
      return;
    }

    const user = await db.user.findUnique({ where: { id: redeemed.userId } });
    if (!user) {
      res.status(400).json({ error: 'Invalid or expired code' });
      return;
    }

    // amalit-server#8929: the code is proven; the suspension may have arrived since it was issued. A suspended account may not start a sign-in on a server that blocks.
    try {
      await assertMayStartSignIn(db, user.id);
    } catch (err) {
      if (!(err instanceof AccountSuspended)) throw err;
      res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
      return;
    }

    // Rebuild the same claim set the GitHub/email flows used to mint, from the
    // authoritative user row (roles may have changed since the code was issued).
    const jwt = await signJwt({
      login: redeemed.login,
      ...(redeemed.signInId ? { sid: redeemed.signInId } : {}),
      sub: user.id,
      ae: user.accessEpoch,
      roles: user.roles,
      ...(user.githubUsername ? { githubUsername: user.githubUsername } : {}),
      ...(user.githubId != null ? { githubId: user.githubId } : {}),
      ...(user.email ? { email: user.email } : {}),
    });

    res.json({ token: jwt, redirect: redeemed.redirect, isNew: redeemed.isNew });
  });

  app.get('/auth/me', userAuthRate, async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'No token provided' });
      return;
    }
    try {
      const payload = await verifyAuthenticatedJwt(authHeader.slice(7), db);
      // Admin impersonation: this endpoint bypasses resolveAuthContext (and so
      // the session-row re-validation), so an impersonation token is rejected
      // outright rather than echoing the target's profile.
      if (payload.imp) {
        res.status(401).json({ error: 'Impersonation tokens are not accepted here' });
        return;
      }
      // findFirst + deletedAt so a soft-deleted user's still-unexpired JWT
      // stops returning their profile here too. `resolveJwt` has had this
      // liveness check since #662 ("deleteUser must cut off ALL credentials
      // immediately"); this endpoint verifies the JWT directly and had been
      // missing it, so the two disagreed for up to a token lifetime.
      const user = await db.user.findFirst({ where: { id: payload.sub, deletedAt: null } });
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      // amalit-server#9637 (End access): a token signed before the access was ended gets the answer any invalid token gets.
      if (signInTokenEnded(payload, user)) {
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      // amalit-server#9623: the session of a person the registry suspended is refused, from the row just read.
      if (isSuspendedHere(user)) {
        res.status(403).json(ACCOUNT_SUSPENDED_BODY);
        return;
      }
      // #5097 (cor:api:010:01): a BILLING-only user does the ledger writes and nothing else, judged on the stored row.
      if (isBillingOnlyPrincipal({ userId: user.id, roles: user.roles })) {
        res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
        return;
      }
      res.json({
        id: user.id,
        githubId: user.githubId,
        githubUsername: user.githubUsername,
        identityProvider: user.identityProvider,
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl,
        roles: user.roles,
      });
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
    }
  });
}
