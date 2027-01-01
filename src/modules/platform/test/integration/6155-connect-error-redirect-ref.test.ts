/**
 * #6155 (cor:api:260:01, QBA): a portal-origin mailbox-connect error redirect carries the request id as `ref`, only where
 * a log line carrying that id was written. The arm table of the issue:
 *
 *   provider-error arm: unmapped code with a known, live pending flow (the warning is written) → `ref`;
 *                       a mapped provider code, or an unknown / missing state → no `ref`.
 *   re-check arm:       `server_error` (logInternalFault) → `ref`; `not_authorized` → no `ref`.
 *   exchange-failure:   `server_error` (logInternalFault) → `ref`; `not_authorized` → no `ref`.
 *
 * `ref` is the one id of the request: the logged requestId and the response's `X-Request-Id`, server-generated, never a
 * caller's header. Real Express app over HTTP, real database; the provider tool is mocked, the callback is driven with a
 * fabricated code.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(async () => ({
    id: 'tool-conn-6155',
    provider: 'gmail',
    mailboxEmail: 'owner@connect6155.example',
    displayName: 'Owner',
  })),
  deleteToolConnection: vi.fn(async () => {}),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { issueExchangeStartNonce } from '../../../auth/auth/authHandoff.js';
import { authorizationDenied } from '../../../auth/lib/auth/authorizationDenied.js';
import { createToolConnection } from '../../lib/emailClient.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

const FRONTEND = 'https://portal.example';
const ROUTE = 'gmail';
const PROVIDER = 'gmail';
const LOG_PREFIX = 'gmail-oauth';
const ENV_KEYS = ['BASE_URL', 'FRONTEND_URL', 'GMAIL_CLIENT_ID'];
const savedEnv: Record<string, string | undefined> = {};
const REF = /^[A-Za-z0-9-]{1,64}$/;
const FORGED = 'caller-chosen-request-id';

let server: Server;
let baseUrl: string;
let adminId: string;
let orgId: string;
let consoleErrorSpy: MockInstance<typeof console.error>;
let consoleWarnSpy: MockInstance<typeof console.warn>;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeServerIfStarted(server);
});

beforeEach(async () => {
  vi.mocked(createToolConnection).mockReset();
  await cleanDb(db);
  process.env.BASE_URL = baseUrl;
  process.env.FRONTEND_URL = FRONTEND;
  process.env.GMAIL_CLIENT_ID = 'gmail-client-id.example';
  const admin = await db.user.create({ data: { githubId: 615501, githubUsername: 'cref-admin', roles: ['READER'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Cref Org', urn: 'cref-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleWarnSpy.mockRestore();
  vi.restoreAllMocks();
});

/** Redeem a nonce, run `beforeCallback`, then call the callback with `callbackQuery` plus the live state. */
async function callback(callbackQuery: string, beforeCallback?: () => Promise<void> | void) {
  const nonce = await issueExchangeStartNonce({
    userId: adminId,
    orgId,
    redirect: '/app/dashboard',
    provider: PROVIDER,
    origin: 'portal',
  });
  const auth = await confirmConnect(`${baseUrl}/auth/${ROUTE}?nonce=${nonce}`);
  expect(auth.status).toBe(302);
  const state = new URL(auth.headers.get('location')!).searchParams.get('state')!;
  await beforeCallback?.();
  // A caller-supplied request id rides on every callback: it must never reach `ref` or the log.
  return fetch(`${baseUrl}/auth/${ROUTE}/callback?${callbackQuery}&state=${state}`, {
    redirect: 'manual',
    headers: { 'X-Request-Id': FORGED },
  });
}

function location(res: Response): URL {
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!);
}

type LogLine = { requestId: unknown; site: unknown };

/** Every log line of this request: `internal_fault` lines and `provider_error_unmapped` warnings. */
function loggedLines(): LogLine[] {
  const faults = consoleErrorSpy.mock.calls
    .filter((c) => c[0] === `[${LOG_PREFIX}] internal_fault`)
    .map((c) => c[1] as LogLine);
  const marker = `[${LOG_PREFIX}] provider_error_unmapped `;
  const warnings = consoleWarnSpy.mock.calls
    .filter((c) => typeof c[0] === 'string' && c[0].startsWith(marker))
    .map((c) => JSON.parse((c[0] as string).slice(marker.length)) as LogLine);
  return [...faults, ...warnings];
}

function loggedRequestIds(): unknown[] {
  return loggedLines().map((l) => l.requestId);
}

/**
 * A `ref` row: the code is as expected, `ref` is token-shaped, equals X-Request-Id and the one logged id, and that line
 * was written by the arm under test (`site`).
 */
function expectRef(res: Response, exchangeError: string, site: string) {
  const url = location(res);
  expect(url.searchParams.get('exchangeError')).toBe(exchangeError);
  const ref = url.searchParams.get('ref');
  expect(ref).toMatch(REF);
  expect(ref).toBe(res.headers.get('x-request-id'));
  expect(ref).not.toBe(FORGED);
  expect(loggedLines()).toEqual([expect.objectContaining({ requestId: ref, site })]);
}

/** A no-`ref` row: the code is as expected and `ref` is absent. */
function expectNoRef(res: Response, exchangeError: string) {
  const url = location(res);
  expect(url.searchParams.get('exchangeError')).toBe(exchangeError);
  expect(url.searchParams.has('ref')).toBe(false);
}

describe('#6155 provider-error arm', () => {
  it('an unmapped code with a live flow carries ref = the warning\'s request id', async () => {
    expectRef(await callback('error=some_vendor_failure'), 'provider_error', `${ROUTE}/callback`);
  });

  it('a mapped provider code (denied consent) carries no ref', async () => {
    const res = await callback('error=access_denied');
    expectNoRef(res, 'access_denied');
    expect(loggedRequestIds()).toEqual([]);
  });

  it('an expired pending state carries no ref and logs nothing', async () => {
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      // Past the pending state's 10-minute life, only for the callback request.
      const res = await callback('error=late_vendor_text', () => void nowSpy.mockImplementation(() => realNow() + 11 * 60 * 1000));
      expectNoRef(res, 'provider_error');
    } finally {
      nowSpy.mockRestore();
    }
    expect(loggedRequestIds()).toEqual([]);
  });

  it('a replayed state carries no ref and logs nothing more', async () => {
    const first = await callback('error=first_vendor_text');
    expect(loggedRequestIds()).toHaveLength(1);
    const state = new URL(first.url).searchParams.get('state')!;
    const replay = await fetch(`${baseUrl}/auth/${ROUTE}/callback?error=replayed_vendor_text&state=${state}`, { redirect: 'manual' });
    expectNoRef(replay, 'provider_error');
    expect(loggedRequestIds()).toHaveLength(1);
  });

  it('an unknown or missing state carries no ref and logs nothing', async () => {
    for (const q of ['error=unknown_vendor_text', 'error=unknown_vendor_text&state=deadbeef']) {
      const res = await fetch(`${baseUrl}/auth/${ROUTE}/callback?${q}`, { redirect: 'manual' });
      expectNoRef(res, 'provider_error');
    }
    expect(loggedRequestIds()).toEqual([]);
  });
});

describe('#6155 re-check arm', () => {
  it('server_error carries ref = the logged request id', async () => {
    const res = await callback('code=c', () => {
      // An operational fault in the initiator's liveness read (not a refusal).
      vi.spyOn(db.user, 'findFirst').mockRejectedValueOnce(new Error('RECHECK-DB-DOWN'));
    });
    expectRef(res, 'server_error', `${ROUTE}/callback/re-check`);
    expect(createToolConnection).not.toHaveBeenCalled();
  });

  it('not_authorized carries no ref', async () => {
    const res = await callback('code=c', async () => {
      await db.orgMember.updateMany({ where: { organizationId: orgId, userId: adminId }, data: { role: 'READER' } });
    });
    expectNoRef(res, 'not_authorized');
    expect(loggedRequestIds()).toEqual([]);
  });
});

describe('#6155 exchange-failure catch', () => {
  it('server_error carries ref = the logged request id', async () => {
    vi.mocked(createToolConnection).mockRejectedValueOnce(new Error('TOOL-DOWN'));
    const res = await callback('code=c');
    // The exchange itself ran and failed: not an earlier arm with the same redirect (BLIND F1).
    expect(createToolConnection).toHaveBeenCalledTimes(1);
    expectRef(res, 'server_error', `${ROUTE}/callback`);
  });

  it('not_authorized (a typed authorization denial inside the exchange try) carries no ref', async () => {
    // Stands in for the in-tx re-judge's refusal: the same typed FORBIDDEN error, thrown from inside the same try.
    vi.mocked(createToolConnection).mockRejectedValueOnce(authorizationDenied());
    const res = await callback('code=c');
    expect(createToolConnection).toHaveBeenCalledTimes(1);
    expectNoRef(res, 'not_authorized');
    expect(loggedRequestIds()).toEqual([]);
  });
});
