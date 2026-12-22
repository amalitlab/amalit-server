/**
 * #7702 (P3 follow-ups of #7678's blind review, slice S3 of #1880): items 1, 3 and 5.
 *  1. a GraphQL `UNAUTHENTICATED` that is not the credential binding's refusal is not reported as a refused session;
 *  3. the switch-on row is read once per process, not once per presentation;
 *  5. a transaction that times out waiting for the table lock is the retryable AUTH_STORE_BUSY, never a server error
 *     and never a refused credential.
 */
import { GraphQLError } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { isAuthStoreBusyError } from '../../auth/lib/authStoreBusy.js';
import * as credential from './workerSessionCredential.js';
import { respondSessionRefused } from './sessionSuperseded.js';

const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = process.env[SWITCH];
const resetMemo = credential.resetCredentialSwitchOnMemo;

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetMemo();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetMemo();
  if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved;
});

function fakeRes() {
  const res = { headersSent: false, statusCode: 0, body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; }, json(body: unknown) { res.body = body; return res; } };
  return res;
}

describe('#7702 item 1: only the credential binding\'s own refusal is a refused session', () => {
  it('another UNAUTHENTICATED error falls through (not reported as a refused session)', () => {
    const res = fakeRes();
    const other = new GraphQLError('deleteUserApiKey requires a user-scoped credential', { extensions: { code: 'UNAUTHENTICATED' } });
    expect(respondSessionRefused(res as never, other)).toBe(false);
    expect(res.statusCode).toBe(0);
  });
});

describe('#7702 item 3: the switch-on row is read once per process', () => {
  it('reads the row on the first presentation and not again', async () => {
    const read = vi.spyOn(db.workerSessionCredentialSwitchOn, 'findUnique');
    await credential.recordCredentialSwitchOn(db);
    await credential.recordCredentialSwitchOn(db);
    await credential.recordCredentialSwitchOn(db);
    expect(read.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('a reset makes the next call read it again (for tests)', async () => {
    await credential.recordCredentialSwitchOn(db);
    const read = vi.spyOn(db.workerSessionCredentialSwitchOn, 'findUnique');
    resetMemo();
    await credential.recordCredentialSwitchOn(db);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed recording is not remembered', async () => {
    const boom = new Error('store down');
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(boom as never);
    await expect(credential.recordCredentialSwitchOn(db)).rejects.toBe(boom);
    expect(await credential.recordCredentialSwitchOn(db)).toEqual({ ended: 0 });
    expect(await db.workerSessionCredentialSwitchOn.count()).toBe(1);
  });
});

describe('#7702 item 5: a switch-on that times out waiting for the table lock', () => {
  const expired = () => new Prisma.PrismaClientKnownRequestError(
    'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5012 ms passed since the start of the transaction. Consider increasing the interactive transaction timeout or doing less work in the transaction.',
    { code: 'P2028', clientVersion: 'test' },
  );

  it('answers the retryable AUTH_STORE_BUSY', async () => {
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(expired() as never);
    const error = await credential.acceptWorkerSessionCredential(db, `hdr_wsc_${'a'.repeat(64)}`).then(() => null, (e: unknown) => e);
    expect(isAuthStoreBusyError(error)).toBe(true);
    expect((error as GraphQLError).extensions.code).toBe('AUTH_STORE_BUSY');
  });

  it('records nothing, and the next presentation records it', async () => {
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(expired() as never);
    await credential.recordCredentialSwitchOn(db).catch(() => undefined);
    expect(await db.workerSessionCredentialSwitchOn.count()).toBe(0);
    expect(await credential.recordCredentialSwitchOn(db)).toEqual({ ended: 0 });
    expect(await db.workerSessionCredentialSwitchOn.count()).toBe(1);
  });

  it('another fault of the transaction keeps its own error', async () => {
    const other = new Error('syntax');
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(other as never);
    await expect(credential.recordCredentialSwitchOn(db)).rejects.toBe(other);
  });

  it('a known request fault that is not an expired transaction keeps its own error', async () => {
    const other = new Prisma.PrismaClientKnownRequestError('unique constraint', { code: 'P2002', clientVersion: 'test' });
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(other as never);
    await expect(credential.recordCredentialSwitchOn(db)).rejects.toBe(other);
  });
});
