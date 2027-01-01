/**
 * amalit-server#9979 (follow-up of #9738, group 3): the notice job runs End access's pass and the suspension pass under `allSettled`. A throw
 * in one must not skip the other until the loop retries, and it must still surface (the loop logs it, the job line records the failed pass):
 * what the passes settled is counted, then the failure is raised. The tables are stand-ins: this pins the job's shape, not the notice states
 * (those are pinned in endUserAccess9637 and suspendUserHere9738 on a real database).
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { processUserAccessEndNotices } from '../jobs/sendUserDeletionNotices.js';

const quietSender = { configured: () => true, send: async () => {} };

/** A pending notice with no recipient: the pass settles it as UNAVAILABLE (one terminal) without sending. */
const pendingNotice = (auditId: string) => ({ auditId, recipientCiphertext: null, attempts: 0, leaseUntil: null, audit: { act: 'suspend' } });

function fakeDb(behaviour: { endAccess: 'ok' | 'throws'; suspension: 'ok' | 'throws' }) {
  const calls = { endAccessRead: 0, suspensionRead: 0, endAccessSettled: [] as string[], suspensionSettled: [] as string[] };
  const table = (which: 'endAccess' | 'suspension') => ({
    findMany: vi.fn(async () => {
      calls[which === 'endAccess' ? 'endAccessRead' : 'suspensionRead'] += 1;
      if (behaviour[which] === 'throws') throw new Error(`${which} table down`);
      return [pendingNotice(`${which}-1`)];
    }),
    updateMany: vi.fn(async (args: { where: { auditId: string } }) => {
      calls[which === 'endAccess' ? 'endAccessSettled' : 'suspensionSettled'].push(args.where.auditId);
      return { count: 1 };
    }),
  });
  const db = { userAccessEndNotice: table('endAccess'), userSuspensionNotice: table('suspension') } as unknown as PrismaClient;
  return { db, calls };
}

describe('processUserAccessEndNotices under allSettled (#9979)', () => {
  it('both passes settle their notices and their terminals are added', async () => {
    const { db, calls } = fakeDb({ endAccess: 'ok', suspension: 'ok' });
    expect(await processUserAccessEndNotices(db, quietSender)).toBe(2);
    expect(calls.endAccessSettled).toEqual(['endAccess-1']);
    expect(calls.suspensionSettled).toEqual(['suspension-1']);
  });

  it('a throw in End access\'s pass does not skip the suspension pass, and is still raised after it', async () => {
    const { db, calls } = fakeDb({ endAccess: 'throws', suspension: 'ok' });
    await expect(processUserAccessEndNotices(db, quietSender)).rejects.toThrow('endAccess table down');
    expect(calls.suspensionRead).toBe(1);
    expect(calls.suspensionSettled).toEqual(['suspension-1']);
  });

  it('a throw in the suspension pass does not lose what End access\'s pass settled, and is still raised', async () => {
    const { db, calls } = fakeDb({ endAccess: 'ok', suspension: 'throws' });
    await expect(processUserAccessEndNotices(db, quietSender)).rejects.toThrow('suspension table down');
    expect(calls.endAccessSettled).toEqual(['endAccess-1']);
  });

  it('when both throw, both are raised together and neither is hidden', async () => {
    const { db } = fakeDb({ endAccess: 'throws', suspension: 'throws' });
    const error = await processUserAccessEndNotices(db, quietSender).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message).sort()).toEqual(['endAccess table down', 'suspension table down']);
  });
});
