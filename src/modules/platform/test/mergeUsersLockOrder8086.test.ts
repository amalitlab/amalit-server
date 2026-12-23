/**
 * #8086: `mergeUsers` takes the merged user's sign_ins and user_api_keys BEFORE its workers, the order the worker session
 * credential's in-transaction re-check locks in (`workerSessionCredentialLiveInTx`: sign-in, key, worker, session,
 * credential).
 *
 * Each case plays the credential side by hand: a transaction holds the source's sign-in (or key) FOR SHARE, the merge runs
 * and queues behind it, and only then does the credential side take the worker FOR NO KEY UPDATE. In the re-check's order
 * that always succeeds: the merge holds no worker yet. In the old order the merge already holds the worker and waits for
 * the sign-in or key, so the two wait on each other and Postgres aborts one with 40P01 (or the case times out).
 * A retry on 40P01 would pass these cases and leave the order wrong; the cases therefore require that neither side fails.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { waitForLockWaitersBlockedBy } from '../../../shared/test/lockWait.js';
import type { Prisma } from '../../../generated/prisma/index.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

let sourceId: string;
let targetId: string;
let workerId: string;
let signInId: string;
let keyId: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  sourceId = (await db.user.create({ data: { handle: `src-8086-${n}`, roles: ['READER'] } })).id;
  targetId = (await db.user.create({ data: { handle: `tgt-8086-${n}`, roles: ['READER'] } })).id;
  const own = { ownerUserId: sourceId };
  const app = await db.app.create({ data: { ...own, name: 'Team', urn: `m8086.example:team-${n}` } });
  const agent = await db.agent.create({ data: { ...own, name: 'Engineer', urn: `hrn:agent:test:eng-${n}` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  workerId = (await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris', heldByUserId: sourceId, heldAt: new Date() },
  })).id;
  signInId = (await db.signIn.create({ data: { userId: sourceId, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  keyId = (await db.userApiKey.create({
    data: { userId: sourceId, keyHash: `h-${n}`, keyPreview: 'abcd', oauthScopes: [], issuedVia: 'portal' },
  })).id;
});

/** The credential side: lock `first` FOR SHARE, wait to be told, then take the worker the way the re-check does. */
function credentialSide(first: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let go!: () => void;
  let held!: (pid: number) => void;
  const gate = new Promise<void>(resolve => (go = resolve));
  const holding = new Promise<number>(resolve => (held = resolve));
  const done = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    await first(tx);
    held(Number(pid));
    await gate;
    await tx.$queryRaw`SELECT id FROM workers WHERE id = ${workerId} FOR NO KEY UPDATE`;
  }, { timeout: 20_000 });
  return { pid: holding, proceed: go, done };
}

async function run(first: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  const side = credentialSide(first);
  const pid = await side.pid;
  const merge = mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
  // Attach the handlers now so neither rejection is unhandled while the other is awaited.
  const settled = Promise.allSettled([merge, side.done]);
  await waitForLockWaitersBlockedBy(db, pid, 1, 8_000);
  side.proceed();
  return settled;
}

describe('mergeUsers lock order against the worker credential re-check (#8086)', () => {
  it('a sign-in held FOR SHARE: the credential side takes the worker and the merge completes', async () => {
    const [merge, credential] = await run(tx => tx.$queryRaw`SELECT id FROM sign_ins WHERE id = ${signInId} FOR SHARE`);
    expect(credential).toEqual({ status: 'fulfilled', value: undefined });
    expect(merge.status === 'rejected' ? String(merge.reason) : 'ok').toBe('ok');
    expect((await db.signIn.findUniqueOrThrow({ where: { id: signInId } })).endReason).toBe('user-merged');
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldByUserId).toBe(targetId);
  });

  it('a key held FOR SHARE: the credential side takes the worker and the merge completes', async () => {
    const [merge, credential] = await run(tx => tx.$queryRaw`SELECT id FROM user_api_keys WHERE id = ${keyId} FOR SHARE`);
    expect(credential).toEqual({ status: 'fulfilled', value: undefined });
    expect(merge.status === 'rejected' ? String(merge.reason) : 'ok').toBe('ok');
    expect((await db.userApiKey.findUniqueOrThrow({ where: { id: keyId } })).revokedAt).not.toBeNull();
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldByUserId).toBe(targetId);
  });
});
