/**
 * hadron-server#6899 (pull request 2, "one server frame"): the last two handlers every server of this image mounts, after
 * every route: Sentry's error handler, then Express's final error handler (#1789, cor:api:260:01).
 *
 * The final handler is where several modules' typed refusals meet the generic envelope of `shared/lib/internalFault.ts`.
 * `auth`'s store-busy fault is always present; a refusal of a module a server may not have (`platform`'s superseded
 * session) is passed in as a responder, so this file loads nothing of a module above `core` (pinned by
 * `src/composition/test/serverFrame6899.test.ts`).
 */
import * as Sentry from '@sentry/node';
import type { ErrorRequestHandler, Express, Response } from 'express';
import { respondAuthStoreBusy } from '../../modules/auth/lib/authStoreBusy.js';
import { respondAccountSuspended } from '../../modules/auth/lib/registry/credentialSuspension.js';
import { respondInternalFault } from '../../shared/lib/internalFault.js';

/** Answers `error` on `res` when it is a refusal this responder knows, and says whether it did. */
export type FaultResponder = (res: Response, error: unknown) => boolean;

/**
 * Express's final error handler. The responders run first, in order; then `auth`'s store-busy fault. A client-class status
 * (body-parser's 400/413, ...) is a framework refusal and keeps today's handling until it is ruled on; only a fault is
 * genericized.
 */
export function faultErrorHandler(responders: readonly FaultResponder[]): ErrorRequestHandler {
  return function internalFaultErrorHandler(err, _req, res, next): void {
    for (const respond of responders) if (respond(res, err)) return;
    // amalit-server#9623: the credential's person is suspended here: 403 ACCOUNT_SUSPENDED, the answer every surface gives.
    if (respondAccountSuspended(res, err)) return;
    // #4471: a typed retryable store-busy fault from the auth middleware is not genericized — the
    // caller must see AUTH_STORE_BUSY to back off and resend the same key, not read the generic
    // envelope as "bad key". The same carve-out shape respondSessionRefused established.
    if (respondAuthStoreBusy(res, err)) return;
    const e = err as { status?: unknown; statusCode?: unknown } | null;
    const status = e?.status ?? e?.statusCode;
    // Load-bearing order (#4504): `respondAuthStoreBusy` (`src/modules/auth/lib/authStoreBusy.ts`) logs the fault BEFORE it
    // checks headersSent and returns false; this guard is what stops `respondInternalFault` logging it a second time.
    // Do not reorder or drop it without reading that function's JSDoc.
    if (res.headersSent || (typeof status === 'number' && status >= 400 && status < 500)) {
      next(err);
      return;
    }
    respondInternalFault(res, 'express', err);
  };
}

/**
 * Mounts the tail. Sentry's handler must be the last middleware before the final one, after every route is mounted, so
 * it observes errors forwarded via next(err) from the auth, OAuth, webhook and schema-discovery routes. GraphQL resolver
 * errors do not reach here (Apollo handles them internally): `sentryApolloPlugin` captures them. No-op when SENTRY_DSN is
 * unset.
 */
export function mountFaultTail(app: Express, { responders = [] }: { responders?: readonly FaultResponder[] } = {}): void {
  Sentry.setupExpressErrorHandler(app);
  // #1789: a fault that reaches Express shows the caller the generic envelope, not Express's default stack page.
  app.use(faultErrorHandler(responders));
}
