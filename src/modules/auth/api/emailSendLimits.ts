/**
 * The two limits on sending a sign-in email, one pair per app (hadron-server#6899).
 *
 * #560/#1239: three mounts send such an email (`/auth/email`, `/oauth/authorize/email`, `/passkeys/sign-in/email`) and
 * share ONE pair. Alternating routes must neither double one recipient's cap nor give one IP two send budgets. The
 * composition mounts the three at different places, so the pair is kept by the app it serves: every mount on one app
 * gets the same two limiters, and a second app (a test's) gets its own.
 */
import type { Express, RequestHandler } from 'express';
import { buildEmailRecipientRateLimit, buildEmailSendPerIpRateLimit } from '../auth/index.js';
import { buildReviewCodeRateLimit } from '../auth/reviewDemo.js';

export interface EmailSendLimits {
  readonly emailSendPerIpRateLimit: RequestHandler;
  readonly emailRecipientRateLimit: RequestHandler;
  /** Guesses of the App Review code, shared by the app's and the portal's code form. */
  readonly reviewCodeRateLimit: RequestHandler;
}

const byApp = new WeakMap<Express, EmailSendLimits>();

/** The pair of `app`, built at the first call for it. */
export function emailSendLimitsOf(app: Express): EmailSendLimits {
  let limits = byApp.get(app);
  if (!limits) {
    limits = {
      emailSendPerIpRateLimit: buildEmailSendPerIpRateLimit(),
      emailRecipientRateLimit: buildEmailRecipientRateLimit(),
      reviewCodeRateLimit: buildReviewCodeRateLimit(),
    };
    byApp.set(app, limits);
  }
  return limits;
}
