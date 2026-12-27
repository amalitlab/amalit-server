/**
 * #8406 (follow-up to #8368 item 1 / #8397): the ceremony routes' failure log, at the routes.
 *
 * - Item 1: a typed refusal is routine on every logging route (proof/challenge, proof, challenge), not only /challenge.
 * - Item 2: a logger that throws never changes the uniform 403.
 * - Item 3 (gate decision): an untyped TypeError/SyntaxError from malformed caller input is a refusal, not an outage-class
 *   warning; pinned on /proof.
 * - Item 5 (gate decision): /complete and /decline are left as they are, deliberately: they write no failure line and keep
 *   their answers.
 * - #8474 (hardening of the above): every silence test also shows the injected failure was REACHED (a failing database call
 *   ran); each route has a positive control; the line is in the logger, never the console; its requestId is server-minted;
 *   an error whose `constructor` is overwritten still gets the uniform 403; and a malformed assertion that reaches the
 *   verifier (a real credential, so the route gets past the credential lookup) is a refusal that logs nothing.
 *
 * A line is read from both the server logger and the console, so these pins hold whichever sink the line uses.
 */
import { createServer as httpServer, type Server } from 'node:http';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { log, redirectLogOutput } from '../../../shared/lib/log/index.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { CeremonyRefused } from '../lib/signing/grantCeremony.js';
import { SignatureVerificationError, verifyAssertionOverChallenge } from '../../auth/lib/signing/verify.js';
import { GrantSigningRefusal } from '../lib/signing/grantRequests.js';
import { bindRequestId } from '../../../shared/lib/requestContext.js';
import { CEREMONY_ROUTE_FAILED, mountGrantSigningCeremonyRoutes } from './grantSigningCeremonyRoutes.js';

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

/** Every database entry point the routes use now throws `error`. Returns the spies, so a test can show the failure was reached. */
function failDatabaseWith(error: () => unknown): MockInstance[] {
  const boom = () => Promise.reject(error());
  return [
    vi.spyOn(db, '$transaction').mockImplementation(boom as never),
    vi.spyOn(db, '$executeRaw').mockImplementation(boom as never),
    vi.spyOn(db, '$queryRaw').mockImplementation(boom as never),
    vi.spyOn(db.grantSigningRequest, 'findUnique').mockImplementation(boom as never),
  ];
}
/** #8474: the injected failure reached the route's catch: at least one failing database call ran. */
const reached = (spies: MockInstance[]) => spies.reduce((n, s) => n + s.mock.calls.length, 0);

/** The failure lines the server logger wrote, as { route, errorClass }. */
function loggerLines(): Array<{ route: unknown; errorClass: unknown }> {
  return logged.filter((l) => l.event === LINE).map((l) => ({ route: l.route, errorClass: l.errorClass }));
}
/** The failure lines the console got, as { route, errorClass }. #8474: there are none; the line goes through the logger. */
function consoleLines(): Array<{ route: unknown; errorClass: unknown }> {
  return consoleCalls.filter((c) => c[0] === LINE).map((c) => {
    const f = c[1] as { route?: unknown; errorClass?: unknown };
    return { route: f.route, errorClass: f.errorClass };
  });
}
/** The failure lines written, from either sink, so the silence pins hold whichever sink a line would use. */
const failureLines = () => [...loggerLines(), ...consoleLines()];

describe('#8406 item 1: a typed refusal is routine on every logging route', () => {
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    for (const [kind, make] of [
      ['CeremonyRefused', () => new CeremonyRefused()],
      ['GrantSigningRefusal', () => new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'not eligible')],
    ] as const) {
      it(`${route}: a ${kind} is answered with the uniform 403 and logs nothing`, async () => {
        const spies = failDatabaseWith(make);
        const res = await post(route, body, cookie);
        expect(res.status).toBe(403);
        expect(await res.text()).toBe(FORBIDDEN);
        expect(reached(spies), 'the injected failure reached the route').toBeGreaterThan(0);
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
      const spies = failDatabaseWith(make);
      const res = await post('proof', assertion, COOKIE);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      expect(reached(spies), 'the injected failure reached the route').toBeGreaterThan(0);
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
      const spies = failDatabaseWith(() => new DriverDown('connection refused'));
      const down = () => { throw new Error('log sink down'); };
      const warn = vi.spyOn(log, 'warn').mockImplementation(down as never);
      vi.spyOn(console, 'warn').mockImplementation(down);
      const res = await post(route, body, cookie);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      // The throwing logger was reached: the failure got to the catch and the line was attempted.
      expect(reached(spies)).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  }
});

describe('#8474: each logging route writes its line for an outage-class failure, through the logger only', () => {
  class DriverDown extends Error {}
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    it(`${route}: one line { route, errorClass } in the server logger, none on the console, same 403`, async () => {
      const spies = failDatabaseWith(() => new DriverDown('connection refused'));
      const res = await post(route, body, cookie);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      expect(reached(spies)).toBeGreaterThan(0);
      expect(loggerLines()).toEqual([{ route, errorClass: 'error:DriverDown' }]);
      expect(consoleLines()).toEqual([]);
    });
  }

  for (const { route, body, cookie } of LOGGING_ROUTES) {
    it(`${route}: the line's requestId is the one the server minted for this request, never a caller's header or the :id param (#8627)`, async () => {
      failDatabaseWith(() => new DriverDown('connection refused'));
      const callerId = 'CALLER_REQUEST_ID_8474';
      const ids: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${base}/grant-signing/${REQUEST_ID}/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-request-id': callerId, ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        expect(res.status).toBe(403);
        expect(await res.text()).toBe(FORBIDDEN);
        ids.push(res.headers.get('x-request-id')!);
      }
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(ids[0]).not.toBe(ids[1]);
      const written = logged.filter((l) => l.event === LINE);
      expect(written.map((l) => l.requestId)).toEqual(ids);
      // Binding the context adds the id and nothing else.
      const allowed = new Set(['time', 'level', 'service', 'release', 'requestId', 'msg', 'event', 'route', 'errorClass']);
      expect(written.flatMap((l) => Object.keys(l).filter((k) => !allowed.has(k)))).toEqual([]);
      expect(JSON.stringify([logged, consoleCalls])).not.toContain(callerId);
      expect(JSON.stringify([logged, consoleCalls])).not.toContain(REQUEST_ID);
    });
  }
});

describe('#8474 item 3 (won\'t-fix, pinned): a failure whose constructor is overwritten still gets the uniform 403', () => {
  // ceremonyFailureClass reads `e.constructor.name`; with `constructor` overwritten that throws inside refuseAndLog's own try,
  // so the line is lost and the answer is untouched. Making the line survive would change production behaviour: not in this PR.
  // This pins today's defective behaviour on purpose: it turning red when `e.constructor?.name` lands is the intended signal.
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    it(`${route}: the uniform 403, and the failed classification writes nothing`, async () => {
      const spies = failDatabaseWith(() => Object.defineProperty(new Error('x'), 'constructor', { value: undefined }));
      const res = await post(route, body, cookie);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      expect(reached(spies)).toBeGreaterThan(0);
      expect(failureLines()).toEqual([]);
    });
  }
});

describe('#8474 item 2: a malformed assertion that reaches the verifier is a refusal, never a failure line', () => {
  // The verifier's own throws (a library Error, a RangeError from a buffer read, anything) are caught in proveForGrantSigning
  // and become CeremonyRefused, so no caller-chosen bytes can write the line through /proof. A real credential row makes the
  // route get past the credential lookup to the verifier; the transaction is never reached.
  const credentialId = Buffer.from('cred-8474-credential-id');
  beforeEach(async () => {
    const owner = await db.user.create({ data: { handle: 'ceremony-8474', roles: ['READER'] } });
    await db.passkeyCredential.create({
      data: { ownerId: owner.id, credentialId, publicKey: Buffer.from('pk'), algorithm: -7, userHandle: Buffer.alloc(32, 1), enrollmentRpId: 'example.test', label: 'Synthetic' },
    });
  });

  // Valid client data (type, challenge, origin), so the verifier gets past it and reads the authenticator data.
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: 'AA', origin: ORIGIN })).toString('base64url');
  const b64 = (n: number) => Buffer.alloc(n, 1).toString('base64url');

  it.each([1, 3, 36, 37, 60])('authenticatorData of %i bytes: the verifier itself refuses it (SignatureVerificationError, past the client data)', async (bytes) => {
    const err = await verifyAssertionOverChallenge({
      assertion: { authenticatorData: Buffer.alloc(bytes, 1), clientDataJson: Buffer.from(clientData, 'base64url'), signature: Buffer.alloc(8, 1) },
      credential: { credentialId, publicKey: Buffer.alloc(77), counter: 0n },
      challenge: Buffer.from([0]), rpId: 'example.test', origins: [ORIGIN],
    }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SignatureVerificationError);
    // It got past the client data: the reason is about the authenticator data (or what follows it), never the client JSON.
    expect((err as SignatureVerificationError).reason).not.toMatch(/client ?data|JSON|origin|challenge/i);
    if (bytes < 37) expect((err as SignatureVerificationError).reason).toMatch(/Authenticator data was \d+ bytes/);
  });

  it.each([1, 3, 36, 37, 60])('authenticatorData of %i bytes through /proof: the uniform 403, the verifier stage was reached, nothing logged', async (bytes) => {
    const txn = vi.spyOn(db, '$transaction');
    const credentialLookup = vi.spyOn(db, '$queryRaw');
    const res = await post('proof', {
      ...assertion, credentialId: credentialId.toString('base64url'), authenticatorData: b64(bytes), clientDataJson: clientData, signature: b64(8),
    }, COOKIE);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(credentialLookup, 'the credential was looked up').toHaveBeenCalledTimes(1);
    expect(txn, 'the route stopped at the verifier, before the transaction').not.toHaveBeenCalled();
    expect(failureLines()).toEqual([]);
  });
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

describe('#8822 item 1: bindRequestId is the last middleware before the handler on the three logging routes', () => {
  // The route-order pins elsewhere count handlers per route, so moving bindRequestId ahead of a limiter would still pass them.
  // Ahead of a limiter it would mint and bind an id for a request the limiter then refuses; the code comment says "last
  // before the handler", so the pin reads the mounted stack: the handler is last, bindRequestId directly before it.
  type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } };
  function handlersByRoute(): Map<string, unknown[]> {
    const app = express();
    mountGrantSigningCeremonyRoutes(app, { PASSKEY_SIGNING_ENABLED: 'true', PASSKEY_RP_ID: 'example.test', SIGNING_CEREMONY_ORIGINS: ORIGIN } as NodeJS.ProcessEnv);
    const stack = (app as unknown as { _router: { stack: Layer[] } })._router.stack;
    const out = new Map<string, unknown[]>();
    for (const l of stack) if (l.route) for (const m of Object.keys(l.route.methods)) out.set(`${m.toUpperCase()} ${l.route.path}`, l.route.stack.map((x) => x.handle));
    return out;
  }
  const PREFIX = '/grant-signing/:id';

  for (const { route } of LOGGING_ROUTES) {
    it(`POST ${route}: the handler is last, bindRequestId is directly before it, and at least one limiter runs before both`, () => {
      const handlers = handlersByRoute().get(`POST ${PREFIX}/${route}`);
      expect(handlers, 'the route is mounted').toBeDefined();
      const at = handlers!.indexOf(bindRequestId);
      expect(at, 'bindRequestId is on the route').toBeGreaterThan(-1);
      expect(at, 'bindRequestId is the last middleware before the handler').toBe(handlers!.length - 2);
      expect(handlers!.filter((h) => h === bindRequestId)).toHaveLength(1);
      // The limiter (and, where there is one, the body parser) comes first: the id is only bound for a request that got past them.
      expect(at).toBeGreaterThanOrEqual(1);
    });
  }

  it('/complete, /decline and the pages do not bind an id (they write no failure line)', () => {
    const all = handlersByRoute();
    for (const key of [`POST ${PREFIX}/complete`, `POST ${PREFIX}/decline`, `GET ${PREFIX}`, 'GET /grant-signing/ceremony.js']) {
      expect(all.get(key), key).toBeDefined();
      expect(all.get(key)).not.toContain(bindRequestId);
    }
  });
});

describe('#8822 item 2: every line written while a logging route\'s handler runs carries the request id', () => {
  class DriverDown extends Error {}
  const PROBE = 'ceremony_probe_8822';
  for (const { route, body, cookie } of LOGGING_ROUTES) {
    it(`${route}: a line written before and after an await inside the handler has the response's X-Request-Id, as the failure line does`, async () => {
      const writeProbe = async () => {
        log.info({ event: PROBE, at: 'before-hop' }, 'probe');
        // Cross real async hops (a timer, a microtask) the way a database call does, then write again.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await Promise.resolve();
        log.info({ event: PROBE, at: 'after-hop' }, 'probe');
        throw new DriverDown('connection refused');
      };
      const spies = [
        vi.spyOn(db, '$transaction').mockImplementation(writeProbe as never),
        vi.spyOn(db, '$executeRaw').mockImplementation(writeProbe as never),
        vi.spyOn(db, '$queryRaw').mockImplementation(writeProbe as never),
        vi.spyOn(db.grantSigningRequest, 'findUnique').mockImplementation(writeProbe as never),
      ];
      const res = await post(route, body, cookie);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(FORBIDDEN);
      expect(reached(spies)).toBeGreaterThan(0);
      const id = res.headers.get('x-request-id')!;
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const probes = logged.filter((l) => l.event === PROBE);
      expect(probes.map((l) => l.at), 'both probe lines were written').toEqual(expect.arrayContaining(['before-hop', 'after-hop']));
      for (const l of [...probes, ...logged.filter((l) => l.event === LINE)]) expect(l.requestId, `${String(l.event)}/${String(l.at)}`).toBe(id);
    });
  }
});
