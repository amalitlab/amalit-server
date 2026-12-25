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
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { waitForLockWaitersBlockedBy } from '../../../shared/test/lockWait.js';
import type { Prisma } from '../../../generated/prisma/index.js';
import { lockAuthorityAnchors } from '../../auth/lib/auth/authorityAnchors.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

let sourceId: string;
let targetId: string;
let workerId: string;
let signInId: string;
let keyId: string;
let credentialId: string;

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
    data: { userId: sourceId, keyHash: `h-${n}`, keyPreview: 'abcd', oauthScopes: [], issuedVia: 'portal', originSignInId: signInId },
  })).id;
  const session = await db.session.create({ data: { id: generateId(), userId: sourceId, appId: app.id } });
  credentialId = (await db.workerSessionCredential.create({
    data: {
      sessionId: session.id, workerId, appId: app.id, holderUserId: sourceId, holdAt: null, keyHash: createHash('sha256').update(`c-${n}`).digest("hex"), keyPreview: 'wxyz',
      issuedVia: 'bind', lineageKind: 'user-api-key', lineageUserApiKeyId: keyId, lineageSignInId: signInId,
    },
  })).id;
});

/** What the re-check takes after the key: the worker FOR NO KEY UPDATE, the session and the credential FOR SHARE. */
async function workerSessionCredential(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${workerId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT s.id FROM sessions s JOIN worker_session_credentials c ON c.session_id = s.id WHERE c.id = ${credentialId} FOR SHARE OF s`;
  await tx.$queryRaw`SELECT id FROM worker_session_credentials WHERE id = ${credentialId} FOR SHARE`;
}

/**
 * The credential side: `first` takes its first lock(s) and holds them; once told (`proceed`), `rest` takes the others in the
 * re-check's order. `rest` defaults to the worker, the session and the credential.
 */
function credentialSide(first: (tx: Prisma.TransactionClient) => Promise<unknown>, rest: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let go!: () => void;
  let held!: (pid: number) => void;
  const gate = new Promise<void>(resolve => (go = resolve));
  const holding = new Promise<number>(resolve => (held = resolve));
  const done = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    await first(tx);
    held(Number(pid));
    await gate;
    await rest(tx);
  }, { timeout: 20_000 });
  return { pid: holding, proceed: go, done };
}

async function run(
  first: (tx: Prisma.TransactionClient) => Promise<unknown>,
  rest: (tx: Prisma.TransactionClient) => Promise<unknown> = workerSessionCredential,
) {
  const side = credentialSide(first, rest);
  const pid = await side.pid;
  const merge = mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
  // Attach the handlers now so neither rejection is unhandled while the other is awaited.
  const settled = Promise.allSettled([merge, side.done]);
  try {
    // Throws on timeout, so no case goes on with a merge that is not queued behind the credential side.
    await waitForLockWaitersBlockedBy(db, pid, 1, 8_000);
  } finally {
    side.proceed();
  }
  return settled;
}

/** The rejection's text, or 'ok': a deadlock (40P01) shows up in the failure message. */
const outcome = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? String(r.reason) : 'ok');

const signInShare = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM sign_ins WHERE id = ${signInId} FOR SHARE`;
const keyShare = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM user_api_keys WHERE id = ${keyId} FOR SHARE`;

describe('mergeUsers lock order against the worker credential re-check (#8086, #8113)', () => {
  it('a sign-in held FOR SHARE: the credential side takes the worker and the merge completes', async () => {
    const [merge, credential] = await run(signInShare);
    expect(outcome(credential)).toBe('ok');
    expect(outcome(merge)).toBe('ok');
    expect((await db.signIn.findUniqueOrThrow({ where: { id: signInId } })).endReason).toBe('user-merged');
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldByUserId).toBe(targetId);
  });

  it('a key held FOR SHARE: the credential side takes the worker and the merge completes', async () => {
    const [merge, credential] = await run(keyShare);
    expect(outcome(credential)).toBe('ok');
    expect(outcome(merge)).toBe('ok');
    expect((await db.userApiKey.findUniqueOrThrow({ where: { id: keyId } })).revokedAt).not.toBeNull();
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldByUserId).toBe(targetId);
  });

  it('a sign-in held, then its lineage key: the merge ends sign-ins before it revokes keys (sign-in before key)', async () => {
    const [merge, credential] = await run(signInShare, async tx => { await keyShare(tx); await workerSessionCredential(tx); });
    expect(outcome(credential)).toBe('ok');
    expect(outcome(merge)).toBe('ok');
    expect((await db.signIn.findUniqueOrThrow({ where: { id: signInId } })).endReason).toBe('user-merged');
    expect((await db.userApiKey.findUniqueOrThrow({ where: { id: keyId } })).revokedAt).not.toBeNull();
  });

  // Not a pin of the row order: documents why the reorder is defence in depth for the door that reaches the re-check. withAuthorizedTx
  // takes the holder's user anchor shared (and the users row FOR SHARE) before the re-check's first row lock, and the merge holds the
  // source's anchor exclusive for the whole transaction, so for a source-held credential the two cannot interleave rows at all.
  it('the holder\'s user anchor held shared first: the merge waits for it, then completes', async () => {
    const [merge, credential] = await run(
      async tx => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: sourceId }], 'shared');
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${sourceId} FOR SHARE`;
        await signInShare(tx);
      },
      async tx => { await keyShare(tx); await workerSessionCredential(tx); },
    );
    expect(outcome(credential)).toBe('ok');
    expect(outcome(merge)).toBe('ok');
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldByUserId).toBe(targetId);
  });
});
