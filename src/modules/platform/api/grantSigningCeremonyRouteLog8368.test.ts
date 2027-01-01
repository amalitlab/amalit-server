/**
 * #8368 item 1: the three ceremony routes that answer every failure with the uniform 403 (proof/challenge, proof,
 * challenge) log ONE line with the error class and nothing else, and the 403 body does not change.
 * Nothing logged may carry the error message, a request token, the cookie nonce, an assertion or grant terms.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { CEREMONY_ROUTE_FAILED } from './grantSigningCeremonyRoutes.js';

const ORIGIN = 'https://sign.example.test';
const LINE = CEREMONY_ROUTE_FAILED;
const SECRET = 'SECRET-grant-terms-delete-prod-db-token-9f3a';
const REQUEST_ID = 'req_8368_token';
const FORBIDDEN = '{"error":"forbidden"}';

class LeakyDriverError extends Error {}

let server: Server | undefined;
let base: string;
/** Every line the server logger wrote (#8406 item 4: the failure line goes through it, not the console). */
let logged: Array<Record<string, unknown>> = [];
let undoLog: (() => void) | null = null;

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
});

afterEach(async () => {
  undoLog?.();
  undoLog = null;
  vi.restoreAllMocks();
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
});

function post(path: string, body: unknown, cookie?: string) {
  return fetch(`${base}/grant-signing/${REQUEST_ID}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

const assertion = { ceremonyId: 'c'.repeat(24), credentialId: 'AAAA', authenticatorData: 'AAAA', clientDataJson: 'AAAA', signature: 'AAAA' };

/** Every database entry point the three routes use now fails with an error whose message carries secrets. */
function breakDatabase() {
  const boom = () => Promise.reject(new LeakyDriverError(`${SECRET} for request ${REQUEST_ID}`));
  vi.spyOn(db, '$transaction').mockImplementation(boom as never);
  vi.spyOn(db, '$executeRaw').mockImplementation(boom as never);
  vi.spyOn(db, '$queryRaw').mockImplementation(boom as never);
  vi.spyOn(db.grantSigningRequest, 'findUnique').mockImplementation(boom as never);
}

function consoleSpies() {
  return (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
}
/**
 * The failure lines, as [event, { route, errorClass }], from the logger and the console. #8406: the logger's line carries
 * only the logger's own fields (time, level, service, release, the server-minted requestId, msg) besides those three.
 */
const LOGGER_FIELDS = new Set(['time', 'level', 'service', 'release', 'requestId', 'msg', 'event', 'route', 'errorClass']);
/** Any field on a failure line beyond the logger's own and the three (#8474: a plain read, so a failure names the field). */
const unexpectedFields = () => logged.filter((l) => l.event === LINE).flatMap((l) => Object.keys(l).filter((k) => !LOGGER_FIELDS.has(k)));
const lines = (spies: ReturnType<typeof consoleSpies>) => [
  ...logged.filter((l) => l.event === LINE).map((l) => [l.event, { route: l.route, errorClass: l.errorClass }]),
  ...spies.flatMap((s) => s.mock.calls).filter((c) => c[0] === LINE),
];
/** Everything written to the logger and the console, as one string. */
const everything = (spies: ReturnType<typeof consoleSpies>) => JSON.stringify([logged, spies.flatMap((s) => s.mock.calls)]);

describe('#8368: ceremony-route failures are logged by class and answered unchanged', () => {
  it('proof/challenge: one line, class only, same 403', async () => {
    const spies = consoleSpies();
    breakDatabase();
    const res = await post('/proof/challenge', {});
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(lines(spies)).toEqual([[LINE, { route: 'proof/challenge', errorClass: 'error:LeakyDriverError' }]]);
    expect(unexpectedFields()).toEqual([]);
    expect(everything(spies)).not.toContain(SECRET);
    expect(everything(spies)).not.toContain(REQUEST_ID);
  });

  it('proof: one line, class only, same 403', async () => {
    const spies = consoleSpies();
    breakDatabase();
    const res = await post('/proof', assertion, 'amalit_grant_signing=NONCE_SECRET_8368_aaaaaaaaaaaa');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(lines(spies)).toEqual([[LINE, { route: 'proof', errorClass: 'error:LeakyDriverError' }]]);
    expect(unexpectedFields()).toEqual([]);
    for (const s of [SECRET, REQUEST_ID, 'NONCE_SECRET_8368', assertion.ceremonyId]) expect(everything(spies)).not.toContain(s);
  });

  it('challenge: one line, class only, same 403', async () => {
    const spies = consoleSpies();
    breakDatabase();
    const res = await post('/challenge', {}, 'amalit_grant_signing=NONCE_SECRET_8368_aaaaaaaaaaaa');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(lines(spies)).toEqual([[LINE, { route: 'challenge', errorClass: 'error:LeakyDriverError' }]]);
    expect(unexpectedFields()).toEqual([]);
    for (const s of [SECRET, REQUEST_ID, 'NONCE_SECRET_8368']) expect(everything(spies)).not.toContain(s);
  });

  it('a typed refusal (unknown request) is routine, answered 403 and logs nothing', async () => {
    const spies = consoleSpies();
    const res = await post('/challenge', {}, 'amalit_grant_signing=NONCE_SECRET_8368_aaaaaaaaaaaa');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(lines(spies)).toEqual([]);
  });

  it('a plain refusal before any work (bad origin) is not an internal error and logs nothing', async () => {
    const spies = consoleSpies();
    const res = await fetch(`${base}/grant-signing/${REQUEST_ID}/proof/challenge`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FORBIDDEN);
    expect(lines(spies)).toEqual([]);
  });
});
