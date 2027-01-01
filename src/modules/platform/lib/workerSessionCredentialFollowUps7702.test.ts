/**
 * #7702 (P3 follow-ups of #7678's blind review, slice S3 of #1880): items 1, 3 and 5.
 *  1. a GraphQL `UNAUTHENTICATED` that is not the credential binding's refusal is not reported as a refused session;
 *  3. the switch-on row is read once per process, not once per presentation;
 *  5. a transaction that times out waiting for the table lock is the retryable AUTH_STORE_BUSY, never a server error
 *     and never a refused credential.
 */
import { GraphQLError } from 'graphql';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { isAuthStoreBusyError } from '../../auth/lib/authStoreBusy.js';
import * as credential from './workerSessionCredential.js';
import { CredentialBindingRefusal, respondSessionRefused } from './sessionSuperseded.js';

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

describe('#8088 item 2: the credential binding\'s own refusal', () => {
  const refusals = [['another session', 'WORKER_CREDENTIAL_OTHER_SESSION', 403], ['Authentication required', 'UNAUTHENTICATED', 401]] as const;

  it.each(refusals)('answers "%s" with its status and body', (message, code, status) => {
    const res = fakeRes();
    expect(respondSessionRefused(res as never, new CredentialBindingRefusal(message, code, status))).toBe(true);
    expect([res.statusCode, res.body]).toEqual([status, { error: message, code }]);
  });

  it.each(refusals)('leaves a response already started alone ("%s")', (message, code, status) => {
    const res = Object.assign(fakeRes(), { headersSent: true });
    expect(respondSessionRefused(res as never, new CredentialBindingRefusal(message, code, status))).toBe(false);
    expect([res.statusCode, res.body]).toEqual([0, undefined]);
  });
});

describe('#7702 item 3: the switch-on row is read once per process', () => {
  it('reads the row on the first presentation and not again', async () => {
    const read = vi.spyOn(db.workerSessionCredentialSwitchOn, 'findUnique');
    await credential.recordCredentialSwitchOn(db);
    await credential.recordCredentialSwitchOn(db);
    await credential.recordCredentialSwitchOn(db);
    expect(read).toHaveBeenCalledTimes(1);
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

  const rawFault = (sqlstate: string) =>
    new Prisma.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code: sqlstate } });

  it('a lock timeout is the same retryable answer (#8088)', async () => {
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(rawFault('55P03') as never);
    const error = await credential.recordCredentialSwitchOn(db).then(() => null, (e: unknown) => e);
    expect(isAuthStoreBusyError(error)).toBe(true);
    expect((error as GraphQLError).extensions.reason).toBe('POOL_WAIT');
  });

  it('a raw query fault that is not a lock timeout keeps its own error (#8088)', async () => {
    const other = rawFault('42601');
    vi.spyOn(db, '$transaction').mockRejectedValueOnce(other as never);
    await expect(credential.recordCredentialSwitchOn(db)).rejects.toBe(other);
  });

  it('answers while the lock is still held, not when the holder lets go (#8088 item 1)', async () => {
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await holder.query('ROLLBACK');
    };
    // A safety release, so that an unbounded wait fails the assertions below instead of hanging.
    const safety = setTimeout(() => void release(), 12_000);
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE worker_session_credentials IN ROW EXCLUSIVE MODE');
      const started = Date.now();
      const error = await credential.recordCredentialSwitchOn(db).then(() => null, (e: unknown) => e);
      expect({ held: !released, bounded: Date.now() - started < 9_000 }).toEqual({ held: true, bounded: true });
      // The ordering: `lock_timeout` sits below Prisma's transaction timeout, so Postgres's cancel arrives, as itself.
      const cause = (error as { cause?: { code?: string; meta?: { code?: string } } }).cause;
      expect([cause?.code, cause?.meta?.code]).toEqual(['P2010', '55P03']);
      expect((error as GraphQLError).extensions.code).toBe('AUTH_STORE_BUSY');
      expect(await db.workerSessionCredentialSwitchOn.count()).toBe(0);
    } finally {
      clearTimeout(safety);
      await release();
      await holder.end();
    }
  }, 30_000);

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
