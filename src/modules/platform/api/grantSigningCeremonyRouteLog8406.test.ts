/**
 * #8406 (follow-up to #8368 item 1 / #8397): the ceremony routes' failure log, at the routes.
 *
 * - Item 1: a typed refusal is routine on every logging route (proof/challenge, proof, challenge), not only /challenge.
 * - Item 2: a logger that throws never changes the uniform 403.
 * - Item 3 (gate decision): an untyped TypeError/SyntaxError from malformed caller input is a refusal, not an outage-class
 *   warning; pinned on /proof.
 * - Item 5 (gate decision): /complete and /decline are left as they are, deliberately: they write no failure line and keep
 *   their answers.
 *
 * A line is read from both the server logger and the console, so these pins hold whichever sink the line uses.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { log, redirectLogOutput } from '../../../shared/lib/log/index.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { CeremonyRefused } from '../lib/signing/grantCeremony.js';
import { GrantSigningRefusal } from '../lib/signing/grantRequests.js';
import { CEREMONY_ROUTE_FAILED } from './grantSigningCeremonyRoutes.js';

const ORIGIN = 'https://sign.example.test';
const LINE = CEREMONY_ROUTE_FAILED;
const REQUEST_ID = 'req_8406_token';
const NONCE = 'NONCE_SECRET_8406_aaaaaaaaaaaa';
const COOKIE = `amalit_grant_signing=${NONCE}`;
const FORBIDDEN = '{"error":"forbidden"}';
const assertion = { ceremonyId: 'c'.repeat(24), credentialId: 'AAAA', authenticatorData: 'AAAA', clientDataJson: 'AAAA', signature: 'AAAA' };

/** The three routes that answer every failure with the uniform 403 and write the failure line. */
const LOGGING_ROUTES = [
  { route: 'proof/challenge', body: {}, cookie: undefined },
  { route: 'proof', body: assertion, cookie: COOKIE },
  { route: 'challenge', body: {}, cookie: COOKIE },
] as const;

let server: Server | undefined;
let base: string;
let logged: Array<Record<string, unknown>>;
let undoLog: (() => void) | null = null;
let consoleCalls: unknown[][];

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  logged = [];
  undoLog = redirectLogOutput((line) => { logged.push(JSON.parse(line) as Record<string, unknown>); }, 'trace');
  consoleCalls = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); });
  }
});

afterEach(async () => {
  undoLog?.();
  undoLog = null;
  vi.restoreAllMocks();
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
});

function post(route: string, body: unknown, cookie?: string) {
  return fetch(`${base}/grant-signing/${REQUEST_ID}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
    // A handler that never answers is a failure here, not a hang.
    signal: AbortSignal.timeout(5000),
  });
}

/** Every database entry point the routes use now throws `error`. */
function failDatabaseWith(error: () => unknown) {
  const boom = () => Promise.reject(error());
  vi.spyOn(db, '$transaction').mockImplementation(boom as never);
  vi.spyOn(db, '$executeRaw').mockImplementation(boom as never);
  vi.spyOn(db, '$queryRaw').mockImplementation(boom as never);
  vi.spyOn(db.grantSigningRequest, 'findUnique').mockImplementation(boom as never);
}

/** The failure lines written, from either sink, as { route, errorClass }. */
function failureLines(): Array<{ route: unknown; errorClass: unknown }> {
  const fromLog = logged.filter((l) => l.event === LINE).map((l) => ({ route: l.route, errorClass: l.errorClass }));
  const fromConsole = consoleCalls.filter((c) => c[0] === LINE).map((c) => {
    const f = c[1] as { route?: unknown; errorClass?: unknown };
    return { route: f.route, errorClass: f.errorClass };
  });
  return [...fromLog, ...fromConsole];
}

describe('#8406 item 1: a typed refusal is routine on every logging route', () => {
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    for (const [kind, make] of [
      ['CeremonyRefused', () => new CeremonyRefused()],
      ['GrantSigningRefusal', () => new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'not eligible')],
    ] as const) {
      it(`${route}: a ${kind} is answered with the uniform 403 and logs nothing`, async () => {
        failDatabaseWith(make);
        const res = await post(route, body, cookie);
        expect(res.status).toBe(403);
        expect(await res.text()).toBe(FORBIDDEN);
        expect(failureLines()).toEqual([]);
      });
    }
  }
});

describe('#8406 item 3: malformed caller input on /proof is a refusal, not an outage-class warning', () => {
  for (const [kind, make] of [
    ['TypeError', () => new TypeError('Cannot read properties of undefined (reading \'type\')')],
    ['SyntaxError', () => new SyntaxError('Unexpected token o in JSON at position 1')],
  ] as const) {
    it(`a ${kind} reaching the route is answered with the uniform 403 and logs nothing`, async () => {
      failDatabaseWith(make);
      const res = await post('proof', assertion, COOKIE);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      expect(failureLines()).toEqual([]);
    });
  }

  it('a well-formed but garbage assertion (bytes that are no authenticator data, no client JSON) is the uniform 403 and logs nothing', async () => {
    const garbage = Buffer.from('{not json at all').toString('base64url');
    const res = await post('proof', { ...assertion, authenticatorData: garbage, clientDataJson: garbage, signature: garbage }, COOKIE);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(failureLines()).toEqual([]);
  });

  it('an outage-class error on /proof still writes its line (the guard is not "log nothing")', async () => {
    class DriverDown extends Error {}
    failDatabaseWith(() => new DriverDown('connection refused'));
    const res = await post('proof', assertion, COOKIE);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(failureLines()).toEqual([{ route: 'proof', errorClass: 'error:DriverDown' }]);
  });
});

describe('#8406 item 2: a logger that throws never changes the uniform 403', () => {
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    it(`${route}: the answer is the uniform 403 even when writing the line throws`, async () => {
      class DriverDown extends Error {}
      failDatabaseWith(() => new DriverDown('connection refused'));
      const down = () => { throw new Error('log sink down'); };
      vi.spyOn(log, 'warn').mockImplementation(down as never);
      vi.spyOn(console, 'warn').mockImplementation(down);
      const res = await post(route, body, cookie);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
    });
  }
});

describe('#8406 item 5: /complete and /decline are deliberately unchanged', () => {
  it('a failure on /complete or /decline writes no failure line and is answered with the uniform 403', async () => {
    class DriverDown extends Error {}
    failDatabaseWith(() => new DriverDown('connection refused'));
    for (const route of ['complete', 'decline']) {
      const res = await post(route, assertion, COOKIE);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
    }
    expect(failureLines()).toEqual([]);
  });

  it('their typed refusals keep their typed answers', async () => {
    failDatabaseWith(() => new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'ended', { state: 'EXPIRED' }));
    for (const route of ['complete', 'decline']) {
      const res = await post(route, assertion, COOKIE);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'SIGNING_REQUEST_ENDED', state: 'EXPIRED' });
    }
    expect(failureLines()).toEqual([]);
  });
});
