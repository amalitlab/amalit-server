/**
 * #8251 (split from #7697 item 6): each auth route is guarded by an admission built with a stated FORM. `page` may
 * answer a refusal with the short HTML page (cor:api:260:03); `json` never does. Switching a route between the two
 * changes what a browser sees, so this file pins the (protocol, credential, form) of the admission in front of EVERY
 * route below, by route, from the router/app the mount builds. It is not a behaviour test: authRateHtml4675.test.ts
 * drives the refusals over HTTP.
 *
 * Out of scope, stated on purpose: `src/modules/platform/integrations/mailboxConnect.ts` (lines ~395-396) also builds
 * two admissions (rest, none and bearer, json). It belongs to the platform module, so this auth-module pin leaves it out.
 * The send limiters on POST /auth/email and the other `oauth.ts` routes (/oauth/register, /oauth/authorize/email*)
 * use their own limiters, not buildAuthRateAdmission.
 */
import { describe, expect, it, vi } from 'vitest';
import type { RequestHandler } from 'express';

type Built = { protocol: string; credential: string; form: string };
const built = vi.hoisted(() => new WeakMap<object, Built>());
vi.mock('./authRate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./authRate.js')>();
  return {
    ...real,
    buildAuthRateAdmission: (db: never, options: Built) => {
      const handler = real.buildAuthRateAdmission(db, options as never);
      built.set(handler, { protocol: options.protocol, credential: options.credential, form: options.form });
      return handler;
    },
  };
});

import { buildOAuthRouter } from './oauth.js';
import { mountProviderSignInRoutes } from '../api/providerSignInRoutes.js';
import { mountEmailSignInRoutes } from '../api/emailSignInRoutes.js';
import { mountSessionRoutes } from '../api/sessionRoutes.js';

/** `METHOD path` -> the admissions found among that route's handlers. */
type Table = Map<string, Built[]>;
const admissionsOf = (handlers: unknown[]): Built[] =>
  handlers.flatMap(h => (typeof h === 'function' && built.has(h) ? [built.get(h)!] : []));

/** A bare app that records `get` and `post` registrations; every other call is a no-op. */
function recordApp(): { app: never; table: Table } {
  const table: Table = new Map();
  const app = new Proxy({}, {
    get: (_t, name: string) => (...args: unknown[]) => {
      if ((name === 'get' || name === 'post') && typeof args[0] === 'string' && args.length > 1) {
        table.set(`${name.toUpperCase()} ${args[0]}`, admissionsOf(args.slice(1)));
      }
    },
  });
  return { app: app as never, table };
}

function oauthTable(): Table {
  const table: Table = new Map();
  const router = buildOAuthRouter() as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }> };
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      table.set(`${method.toUpperCase()} ${layer.route.path}`, admissionsOf(layer.route.stack.map(s => s.handle)));
    }
  }
  return table;
}

const page = (protocol: string, credential: string): Built => ({ protocol, credential, form: 'page' });
const json = (protocol: string, credential: string): Built => ({ protocol, credential, form: 'json' });

describe('#8251 oauth.ts admissions', () => {
  const table = oauthTable();
  it.each<[string, Built]>([
    ['GET /oauth/authorize', page('oauth', 'cookie')],
    ['POST /oauth/authorize', json('oauth', 'cookie')],
    ['POST /oauth/authorize/switch', json('oauth', 'cookie')],
    ['POST /oauth/token', json('oauth', 'none')],
  ])('%s is guarded by exactly one admission, built as expected', (route, expected) => {
    expect(table.get(route), route).toEqual([expected]);
  });
});

describe('#8251 rest admissions', () => {
  it.each(['GET /auth/github', 'GET /auth/github/callback', 'GET /auth/google', 'GET /auth/google/callback', 'GET /auth/apple', 'POST /auth/apple/callback'])(
    'provider sign-in %s is a page admission (rest, none)', (route) => {
      const { app, table } = recordApp();
      mountProviderSignInRoutes(app);
      expect(table.get(route), route).toEqual([page('rest', 'none')]);
    });

  it('GET /auth/email/verify is a page admission (rest, none)', () => {
    const { app, table } = recordApp();
    const pass: RequestHandler = (_req, _res, next) => next();
    mountEmailSignInRoutes(app, { emailSendPerIpRateLimit: pass, emailRecipientRateLimit: pass });
    expect(table.get('GET /auth/email/verify')).toEqual([page('rest', 'none')]);
  });

  it.each<[string, Built]>([
    ['POST /auth/session', json('rest', 'none')],
    ['GET /auth/me', json('rest', 'bearer')],
  ])('%s is a json admission', (route, expected) => {
    const { app, table } = recordApp();
    mountSessionRoutes(app);
    expect(table.get(route), route).toEqual([expected]);
  });
});
