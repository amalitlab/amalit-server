/**
 * hadron-server#6899: the three mounts that send a sign-in email share ONE pair of limits per app (#560, #1239), now
 * that each is mounted by its own name of `auth`'s manifest. Read from the routes the manifest mounts: the very
 * functions, so a mount that built its own pair fails, and so does a pair kept for the whole process.
 */
import express, { type Express, type RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authModule } from '../module.js';
import { emailSendLimitsOf } from './emailSendLimits.js';

const SENDERS = ['/auth/email', '/oauth/authorize/email', '/passkeys/sign-in/email'];

interface Layer {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> };
  handle: RequestHandler & { stack?: Layer[] };
}

/** The handlers of the one POST route at `path`, also inside a router (`/oauth/…` is one). */
function handlersOf(app: Express, path: string): RequestHandler[] {
  const flat = (stack: Layer[]): Layer[] => stack.flatMap((l) => (l.handle.stack ? flat(l.handle.stack) : [l]));
  const layers = flat((app as unknown as { _router: { stack: Layer[] } })._router.stack)
    .filter((l) => l.route?.path === path && l.route.methods.post);
  expect(layers, path).toHaveLength(1);
  return layers[0].route!.stack.map((l) => l.handle);
}

function mounted(): Express {
  const app = express();
  authModule.routes.oauth(app);
  authModule.routes.emailSignIn(app);
  authModule.routes.freshSignIn(app);
  return app;
}

beforeEach(() => {
  // The fresh sign-in routes are mounted only while passkey registration is on.
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('#6899 the limits on sending a sign-in email', () => {
  it('are one pair on all three senders of an app', () => {
    const app = mounted();
    const { emailSendPerIpRateLimit, emailRecipientRateLimit } = emailSendLimitsOf(app);
    expect(emailSendPerIpRateLimit).not.toBe(emailRecipientRateLimit);
    for (const path of SENDERS) {
      const handlers = handlersOf(app, path);
      expect(handlers.filter((h) => h === emailSendPerIpRateLimit), `${path} per IP`).toHaveLength(1);
      expect(handlers.filter((h) => h === emailRecipientRateLimit), `${path} per recipient`).toHaveLength(1);
    }
  });

  it('are another pair on another app', () => {
    const a = emailSendLimitsOf(mounted());
    const b = emailSendLimitsOf(mounted());
    expect(a.emailSendPerIpRateLimit).not.toBe(b.emailSendPerIpRateLimit);
    expect(a.emailRecipientRateLimit).not.toBe(b.emailRecipientRateLimit);
  });
});
