/**
 * amalit-server#8938 (S14, item 3) — this server's side of the registry's reissue: after the registry's signing key was exposed it
 * presents what it holds, and stores the new receipts the registry issues. One step per run. Nothing is sent outside a reissue,
 * and nothing but receipts this server holds (`held`), the names it held and deleted (`gone`) and the names of stored receipts
 * whose holder is revoked (`orphaned`). No name, identity id or receipt goes into a log line or an error.
 */
import { decodeJwt } from 'jose';
import { RegistryClientError, verifyReceipt, type Directory, type ReissueHeldResult, type ReissueInput } from '@amalit/registry-client';
import type { PrismaClient, RegistryReceipt } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { withSweepLock, type SweepLockResult } from '../../../shared/lib/sweepLock.js';
import { CopiesStale, directoryCopy, refreshDirectory } from './directoryCopy.js';
import { receiptKid, storeReceipt } from './receiptStore.js';
import { callRegistry } from './registryClient.js';
import { clearReissueState, readRegistryState, setReissueDone, startReissueState } from './registryState.js';

export const REISSUE_LOCK = 'registry-reissue';
/** The most the route takes in one list. */
const BATCH = 100;
/** How old the directory copy may be for a run to act on it. */
const DIRECTORY_MAX_AGE_SECONDS = 60 * 60;
/** The whole-call answers this file reads itself. */
const KEEP = ['REISSUE_CLOSED', 'BAD_REQUEST'] as const;

/**
 * What one run did, as counts. `skipped`: no registry, or no directory copy recent enough. `idle`: no reissue. `presented` and
 * `waiting`: `done` was sent, or the registry has not judged yet. `finished`: the reissue is over.
 */
export interface ReissueReport {
  step: 'skipped' | 'idle' | 'presented' | 'waiting' | 'collected' | 'finished';
  held: number;
  gone: number;
  orphaned: number;
  issued: number;
  review: number;
  refused: number;
  mismatch: number;
  /** New receipts not stored because the row changed while the call was out. */
  replaced: number;
  lost: number;
}

const empty = (step: ReissueReport['step']): ReissueReport => ({
  step, held: 0, gone: 0, orphaned: 0, issued: 0, review: 0, refused: 0, mismatch: 0, replaced: 0, lost: 0,
});

const batches = <T>(list: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));

const present = (input: ReissueInput) => callRegistry((c) => c.reissue(input), { keep: KEEP });

const codeOf = (error: unknown): string | null => (error instanceof RegistryClientError ? error.code : null);

/** The receipts this server holds that are still signed with `oldKid`. */
async function heldUnder(db: PrismaClient, serverId: string, oldKid: string): Promise<RegistryReceipt[]> {
  const rows = await db.registryReceipt.findMany({ where: { holderServer: serverId }, orderBy: { principalId: 'asc' } });
  return rows.filter((row) => receiptKid(row.receipt) === oldKid);
}

async function setStatus(db: PrismaClient, row: RegistryReceipt, reissueStatus: string): Promise<void> {
  // Only while the receipt is the one that was sent: a link or a rename may have replaced it meanwhile.
  await db.registryReceipt.updateMany({ where: { principalId: row.principalId, receipt: row.receipt }, data: { reissueStatus } });
}

/**
 * Records a refused item. `REISSUE_CLOSED` refuses the run's phase and not the receipt: it is kept as it was. `RECEIPT_INVALID`
 * is not presented again in this run. Nothing is deleted.
 */
async function recordRefusal(db: PrismaClient, row: RegistryReceipt, code: string | undefined, report: ReissueReport): Promise<void> {
  if (code === 'REISSUE_CLOSED') return;
  report.refused += 1;
  if (code === 'RECEIPT_INVALID') log.error({ event: 'fed.reissue.receipt_invalid', principalId: row.principalId });
  await setStatus(db, row, code === 'RECEIPT_INVALID' ? 'invalid' : 'refused');
}

async function presentAll(db: PrismaClient, directory: Directory, serverId: string, oldKid: string): Promise<ReissueReport> {
  const report = empty('presented');
  // The answer to `done` may have been lost: the registry takes no `gone` or `orphaned` after it, and says so on any call.
  if ((await present({})).done) {
    await setReissueDone(db);
    return report;
  }
  for (const rows of batches(await heldUnder(db, serverId, oldKid))) {
    const answer = await present({ held: rows.map((row) => row.receipt) });
    for (const [i, row] of rows.entries()) {
      const item = answer.held?.[i];
      if (item?.status === 'noted') await setStatus(db, row, 'noted');
      else if (item?.status === 'refused') await recordRefusal(db, row, 'code' in item ? item.code : undefined, report);
    }
    report.held += rows.length;
  }
  const gone = (await db.registryGoneName.findMany({ select: { name: true }, orderBy: { name: 'asc' } })).map((row) => row.name);
  for (const names of batches(gone)) await present({ gone: names });
  report.gone = gone.length;
  const revoked = directory.servers.filter((server) => server.state === 'revoked' && server.id !== serverId).map((server) => server.id);
  const theirs = await db.registryReceipt.findMany({ where: { holderServer: { in: revoked } }, select: { receipt: true }, orderBy: { principalId: 'asc' } });
  const orphaned = theirs.flatMap(({ receipt }) => {
    try {
      const { name } = decodeJwt(receipt);
      return typeof name === 'string' ? [name] : [];
    } catch {
      return [];
    }
  });
  for (const names of batches(orphaned)) await present({ orphaned: names });
  report.orphaned = orphaned.length;
  await present({ done: true });
  await setReissueDone(db);
  return report;
}

/** `mismatch`: the new receipt does not say what the old one said. `replaced`: the row no longer holds the receipt that was sent. */
export type Taken = 'stored' | 'mismatch' | 'replaced';

/** Stores a new receipt only if it verifies and says what the old one said, about this server as holder. Exported for its tests. */
export async function takeIssued(db: PrismaClient, directory: Directory, serverId: string, row: RegistryReceipt, receipt: string): Promise<Taken> {
  try {
    // The old side is decoded, not verified: it is this server's own stored row, never a receipt from an answer.
    const [next, old] = [await verifyReceipt(receipt, directory.registryKeys), decodeJwt(row.receipt)];
    const holder = old.holder as { server?: string; kid?: string } | undefined;
    const same = next.iss === old.iss && next.name === old.name && next.kind === old.kind && next.sub === old.sub
      && next.holder.server === serverId && holder?.server === serverId && next.holder.kid === holder.kid;
    if (!same) return 'mismatch';
  } catch (error) {
    // Neither read can be trusted past a failure, and one bad receipt must not stop the ones after it. The code, never the text.
    log.error({ event: 'fed.reissue.unreadable', principalId: row.principalId, code: codeOf(error) ?? 'UNKNOWN' });
    return 'mismatch';
  }
  return db.$transaction(async (tx) => {
    // The row as it was sent, or nothing: a receipt replaced meanwhile is newer than this answer. Locked, so that a link or a
    // rename cannot commit between the read and the write.
    const [now] = await tx.$queryRaw<Array<{ receipt: string }>>`
      SELECT receipt FROM registry_receipts WHERE principal_id = ${row.principalId} FOR UPDATE`;
    if (now?.receipt !== row.receipt) return 'replaced';
    await storeReceipt(tx, { principalId: row.principalId, receipt, hops: [], holderServer: serverId });
    await tx.registryReceipt.update({ where: { principalId: row.principalId }, data: { reissueStatus: 'issued' } });
    return 'stored';
  });
}

async function collect(db: PrismaClient, directory: Directory, serverId: string, oldKid: string): Promise<ReissueReport> {
  const report = empty('collected');
  const waiting = (await heldUnder(db, serverId, oldKid)).filter((row) => row.reissueStatus !== 'invalid');
  let closed = 0;
  for (const rows of batches(waiting)) {
    let results: ReissueHeldResult[];
    try {
      results = (await present({ held: rows.map((row) => row.receipt) })).held ?? [];
    } catch (error) {
      // Not judged yet.
      if (codeOf(error) === 'BAD_REQUEST') return { ...report, step: 'waiting' };
      throw error;
    }
    for (const [i, row] of rows.entries()) {
      const item = results[i];
      // Until the operator has judged, the registry refuses each receipt under the old key for the phase alone.
      if (item?.status === 'refused' && 'code' in item && item.code === 'REISSUE_CLOSED') closed += 1;
      if (item?.status === 'issued') {
        const taken = await takeIssued(db, directory, serverId, row, item.receipt);
        if (taken === 'stored') report.issued += 1;
        else if (taken === 'mismatch') {
          report.mismatch += 1;
          log.error({ event: 'fed.reissue.mismatch', principalId: row.principalId });
        } else report.replaced += 1;
      } else if (item?.status === 'review') {
        report.review += 1;
        await setStatus(db, row, 'review');
      } else if (item?.status === 'refused') await recordRefusal(db, row, 'code' in item ? item.code : undefined, report);
    }
  }
  return waiting.length > 0 && closed === waiting.length ? { ...report, step: 'waiting' } : report;
}

/** The old key is revoked: what is still signed with it is lost, and the state is cleared. */
async function finish(db: PrismaClient, serverId: string, oldKid: string): Promise<ReissueReport> {
  const left = await heldUnder(db, serverId, oldKid);
  // Counted before the marking: what is still in review or refused is still under the old key, and becomes `lost` below.
  const counts = {
    issued: await db.registryReceipt.count({ where: { holderServer: serverId, reissueStatus: 'issued' } }),
    review: left.filter((row) => row.reissueStatus === 'review').length,
    refused: left.filter((row) => row.reissueStatus === 'refused' || row.reissueStatus === 'invalid').length,
  };
  for (const row of left) await setStatus(db, row, 'lost');
  await clearReissueState(db);
  log.info({ event: 'fed.reissue.finished', ...counts, lost: left.length });
  return { ...empty('finished'), ...counts, lost: left.length };
}

/** {@link runReissue} under the lock that keeps two hosts from sending the same lists together. */
export function runReissueUnderLock(db: PrismaClient): Promise<SweepLockResult<ReissueReport>> {
  return withSweepLock(REISSUE_LOCK, () => runReissue(db));
}

const keyState = (directory: Directory, kid: string) => directory.registryKeys.find((key) => key.kid === kid)?.state;

/** One step of a reissue, if one is on. Called through {@link runReissueUnderLock}. */
export async function runReissue(db: PrismaClient): Promise<ReissueReport> {
  const serverId = activeRegistryConfig()?.serverId;
  if (!serverId) return empty('skipped');
  let directory: Directory;
  try {
    directory = await directoryCopy(db, DIRECTORY_MAX_AGE_SECONDS);
  } catch (error) {
    if (error instanceof CopiesStale) return empty('skipped');
    throw error;
  }
  let state = await readRegistryState(db);
  const exposed = directory.registryKeys.find((key) => key.state === 'reissue_only')?.kid;
  if (exposed && exposed !== state?.reissueOldKid) {
    await startReissueState(db, exposed);
    log.info({ event: 'fed.reissue.started' });
    state = await readRegistryState(db);
  }
  const oldKid = state?.reissueOldKid;
  if (!oldKid) return empty('idle');
  if (keyState(directory, oldKid) === 'revoked') return finish(db, serverId, oldKid);
  try {
    return state!.reissueDoneAt ? await collect(db, directory, serverId, oldKid) : await presentAll(db, directory, serverId, oldKid);
  } catch (error) {
    if (codeOf(error) !== 'REISSUE_CLOSED') throw error;
    // The registry has no open reissue. The receipts are lost only once the directory says the old key is revoked.
    const fresh = await refreshDirectory(db);
    return keyState(fresh, oldKid) === 'revoked' ? finish(db, serverId, oldKid) : empty('waiting');
  }
}
