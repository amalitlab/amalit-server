/**
 * hadron-internal#111: ref arguments carrying a long run of `@<instance>` suffixes are
 * handled by the URN library (urn-lib-js >= 0.0.27, today @amalit/urn-lib-js) in one pass.
 *
 * Boots the REAL server (createServerOnCleanDb, #3066) and POSTs signed out. One variable is
 * shared by many aliased root fields, so a per-field cost that is not bounded multiplies; a
 * single-field request would not show a regression of that multiplier. The whole request must
 * answer within a few seconds (it takes tens of seconds on the previous library pin).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { URN_TEXT_BUDGET_ENV } from '../../../shared/lib/urnTextBudget.js';
import { createServerOnCleanDb } from '../../test/startServerFixture.js';

let server: Server | undefined;
let base = '';

// The shape this test needs is 100 aliases x about 100 KB of ref text, about 10 MB in one request. The default
// per-request URN text budget (hadron-internal#115, 8 MiB) REFUSES that request by design: aliases past the budget
// answer QUERY_TOO_COMPLEX (pinned by urnTextBudget115.test.ts), and the request is a 400. This test is about the URN
// library's cost per field, so it lifts the budget for itself, before the server boots (the setting is read at boot)
// and restores it after. The same shape inside the default budget (40 aliases) is refArgumentsAliased.test.ts.
const TEXT_BUDGET_FOR_THIS_TEST = 50_000_000;

beforeEach(async () => {
  vi.stubEnv(URN_TEXT_BUDGET_ENV, String(TEXT_BUDGET_FOR_THIS_TEST));
  const created = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve, reject) => {
    created.once('error', reject);
    created.listen(0, '127.0.0.1', () => { created.off('error', reject); resolve(); });
  });
  server = created;
  base = `http://127.0.0.1:${(created.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
});

const ALIASES = 100;
const LONG_REF = 'hrn:memory:acme.example:notes' + '@a.example'.repeat(10_000); // about 100 KB

describe('hadron-internal#111 long ref arguments stay bounded', () => {
  it('many aliased fields sharing one long ref each reach the ref check, answer promptly and typed, and the body is read in full', async () => {
    const fields = Array.from({ length: ALIASES }, (_, i) => `m${i}: memory(ref: $r) { name }`).join(' ');
    const started = performance.now();
    // The abort deadline bounds a stalled body read as well as a slow answer (the previous library pin takes tens of seconds).
    const res = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true' },
      body: JSON.stringify({ query: `query Q($r: ID!) { ${fields} }`, variables: { r: LONG_REF } }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json() as {
      data?: Record<string, unknown> | null;
      errors?: Array<{ path?: unknown[]; extensions?: { code?: string } }>;
    };
    const totalMs = performance.now() - started;

    // Past admission, authentication and validation: the request executed, so every alias ran its resolver,
    // reached the ref check, and was refused there with the typed code, at its own path.
    expect(res.status).toBe(200);
    expect(json.errors).toHaveLength(ALIASES);
    for (let i = 0; i < ALIASES; i += 1) {
      expect(json.data?.[`m${i}`]).toBeNull();
      const err = json.errors!.find((e) => (e.path ?? [])[0] === `m${i}`);
      expect(err?.extensions?.code, `alias m${i}`).toBe('URN_NOT_QUALIFIED');
    }
    expect(json.errors!.map((e) => e.extensions?.code)).not.toContain('INTERNAL_SERVER_ERROR');
    expect(totalMs).toBeLessThan(5000);
  }, 60_000);
});
