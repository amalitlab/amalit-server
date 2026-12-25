/**
 * #7240: what the confirmation page's routes answer for a refusal, with the ceremony itself replaced (the real ceremony is
 * pinned in `actConfirmation6560.test.ts`). The cooling-off end time passes through only on PASSKEY_COOLING_OFF (SECURITY
 * AT0.14313.1.11 F2), and the uniform refusal has its own code at the completion only (UX AT0.14313.1.12 F5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { type Server } from 'node:http';
import { GraphQLError } from 'graphql';
import { ActConfirmationRefused } from '../lib/actConfirmation/requests.js';
import { mountActConfirmationRoutes } from './actConfirmationRoutes.js';

const ceremony = vi.hoisted(() => ({ openActProof: vi.fn(), proveAct: vi.fn(), completeAct: vi.fn() }));
vi.mock('./actConfirmationCeremony.js', () => ceremony);

const ORIGIN = 'http://localhost:4000';
let server: Server | undefined, base = '';
beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'localhost'); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  const app = express(); mountActConfirmationRoutes(app);
  server = app.listen(0, '127.0.0.1'); await new Promise<void>((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  vi.resetAllMocks(); vi.unstubAllEnvs();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

const assertion = { ceremonyId: 'c'.repeat(43), credentialId: 'AAAA', authenticatorData: 'AAAA', clientDataJson: 'AAAA', signature: 'AAAA' };
async function post(operation: 'proof' | 'complete') {
  const r = await fetch(`${base}/confirmations/request-id/${operation}`, { method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: `amalit_act_confirmation=${'n'.repeat(43)}` }, body: JSON.stringify(assertion) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

describe('#7240 the cooling-off end time on the route (SECURITY AT0.14313.1.11 F2)', () => {
  it('passes windowEndsAt through on PASSKEY_COOLING_OFF', async () => {
    ceremony.completeAct.mockRejectedValue(new GraphQLError('cooling', { extensions: { code: 'PASSKEY_COOLING_OFF', windowEndsAt: '2030-01-01T12:00:00.000Z' } }));
    expect(await post('complete')).toEqual({ status: 403, body: { code: 'PASSKEY_COOLING_OFF', windowEndsAt: '2030-01-01T12:00:00.000Z' } });
  });

  it('drops windowEndsAt from any other code', async () => {
    ceremony.completeAct.mockRejectedValue(new GraphQLError('no', { extensions: { code: 'FORBIDDEN', windowEndsAt: '2030-01-01T12:00:00.000Z' } }));
    expect(await post('complete')).toEqual({ status: 403, body: { code: 'FORBIDDEN' } });
  });

  it('drops a windowEndsAt that is not a string', async () => {
    ceremony.completeAct.mockRejectedValue(new GraphQLError('cooling', { extensions: { code: 'PASSKEY_COOLING_OFF', windowEndsAt: 1 } }));
    expect(await post('complete')).toEqual({ status: 403, body: { code: 'PASSKEY_COOLING_OFF' } });
  });
});

describe('#7240 the uniform refusal (UX AT0.14313.1.12 F5)', () => {
  it('at the completion it is ACT_CONFIRMATION_REFUSED, so the page can say "start again from the link"', async () => {
    ceremony.completeAct.mockRejectedValue(new ActConfirmationRefused());
    expect(await post('complete')).toEqual({ status: 403, body: { code: 'ACT_CONFIRMATION_REFUSED' } });
  });

  it('before the completion (the proof) it stays FORBIDDEN', async () => {
    ceremony.proveAct.mockRejectedValue(new ActConfirmationRefused());
    expect(await post('proof')).toEqual({ status: 403, body: { code: 'FORBIDDEN' } });
  });
});
