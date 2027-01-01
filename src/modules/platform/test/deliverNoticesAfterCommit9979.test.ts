/**
 * amalit-server#9979 (follow-up of #9738, group 3): one wrapper for the post-commit delivery of the three doors (End access, suspend, lift),
 * under one log tag. A synchronous throw of the delivery (a sender not built) is a logged failure, never a failed mutation after the commit;
 * a rejection is logged the same way; a delivery that never settles holds nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { deliverNoticesAfterCommit, POST_COMMIT_NOTICE_TAG } from '../controller/operations/endUserAccess.js';

const db = {} as PrismaClient;
afterEach(() => vi.restoreAllMocks());

const logged = () => {
  const lines: unknown[][] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args); });
  return lines;
};

describe('deliverNoticesAfterCommit (#9979)', () => {
  it('the tag is the one End access already logged under', () => {
    expect(POST_COMMIT_NOTICE_TAG).toBe('[user-access-end-notice] post-commit send failed:');
  });

  it('a synchronous throw is logged under the tag and does not throw to the caller', async () => {
    const lines = logged();
    expect(() => deliverNoticesAfterCommit(() => { throw new Error('sender not built'); }, db)).not.toThrow();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]![0]).toBe(POST_COMMIT_NOTICE_TAG);
    expect(String(lines[0]![1])).toBe('Error: sender not built');
  });

  it('a rejection is logged under the same tag', async () => {
    const lines = logged();
    deliverNoticesAfterCommit(async () => { throw new Error('mail provider down'); }, db);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]![0]).toBe(POST_COMMIT_NOTICE_TAG);
    expect(String(lines[0]![1])).toBe('Error: mail provider down');
  });

  it('a delivery that never settles holds nothing, and a delivery gets the database it was given', async () => {
    const lines = logged();
    const seen: PrismaClient[] = [];
    deliverNoticesAfterCommit((d) => { seen.push(d); return new Promise<never>(() => {}); }, db);
    await vi.waitFor(() => expect(seen).toEqual([db]));
    expect(lines).toHaveLength(0);
  });
});
