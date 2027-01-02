/**
 * amalit-server#8938 (S14, item 5) — a person whose home server is revoked asks this server to become their home. This server
 * presents the receipt and chain it stored, and the registry's operator decides. Sent only when the person asks: no job, admin or
 * App starts one; the job only asks again for what a person already asked. No name, identity id, receipt or hop goes into a log
 * line or an error.
 */
import { decodeJwt } from 'jose';
import { GraphQLError } from 'graphql';
import { RegistryClientError, verifyReceipt, type Directory } from '@amalit/registry-client';
import type { PrismaClient, RegistryReceipt } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { CopiesStale, directoryCopy, refreshDirectory } from './directoryCopy.js';
import { readReceipt, storeReceipt } from './receiptStore.js';
import { callRegistry } from './registryClient.js';

/** The directory copy a first request is judged on. */
const REQUEST_COPY_MAX_AGE_SECONDS = 60;
const STATE_COPY_MAX_AGE_SECONDS = 60 * 60;
const KEEP = ['REHOME_CLOSED', 'RECEIPT_INVALID', 'RECEIPT_STALE'] as const;

export type RehomeStatus = 'none' | 'requested' | 'review' | 'refused' | 'closed';
export type RehomeOutcome = 'requested' | 'review' | 'refused' | 'done';

export interface HomeServerState {
  holderServer: string | null;
  holderIsThisServer: boolean;
  holderRevoked: boolean;
  status: RehomeStatus;
}

const refusal = (code: 'ISLAND' | 'REHOME_NOT_NEEDED' | 'REHOME_NOT_OPEN' | 'REHOME_REFUSED', message: string) =>
  new GraphQLError(message, { extensions: { code } });

const codeOf = (error: unknown): string | null => (error instanceof RegistryClientError ? error.code : null);

const isRevoked = (directory: Directory, serverId: string) => directory.servers.find((s) => s.id === serverId)?.state === 'revoked';

const receiptOf = async (db: PrismaClient, userId: string): Promise<RegistryReceipt | null> => {
  const user = await db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { principalId: true } });
  return user?.principalId ? readReceipt(db, user.principalId) : null;
};

/** What the person may know about their home server. An island, and a server with no copy to judge on, say "not revoked". */
export async function rehomeState(db: PrismaClient, userId: string): Promise<HomeServerState> {
  const row = await receiptOf(db, userId);
  const config = activeRegistryConfig();
  const state: HomeServerState = {
    holderServer: row?.holderServer ?? null,
    holderIsThisServer: row !== null && row.holderServer === config?.serverId,
    holderRevoked: false,
    status: (row?.rehomeStatus as RehomeStatus | null) ?? 'none',
  };
  if (!row || !config) return state;
  try {
    state.holderRevoked = isRevoked(await directoryCopy(db, STATE_COPY_MAX_AGE_SECONDS), row.holderServer);
  } catch (error) {
    if (!(error instanceof CopiesStale)) throw error;
  }
  return state;
}

/** What a rehome is for: a user receipt that another, revoked server holds and that reached here over a chain. */
function replaceable(row: RegistryReceipt, serverId: string): boolean {
  if (row.holderServer === serverId || (row.hops as unknown[]).length === 0) return false;
  try {
    return decodeJwt(row.receipt).kind === 'user';
  } catch {
    return false;
  }
}

/** Writes on the row only while it holds the receipt that was sent. */
async function setStatus(db: PrismaClient, row: RegistryReceipt, rehomeStatus: Exclude<RehomeStatus, 'none'>): Promise<void> {
  // The time the person asked: asking again while it waits, and every poll, keep it.
  const waiting = row.rehomeStatus === 'requested' || row.rehomeStatus === 'review';
  await db.registryReceipt.updateMany({
    where: { principalId: row.principalId, receipt: row.receipt },
    // Never before the receipt was stored (the two clocks differ): the poll reads a later store as a receipt nobody asked about.
    data: { rehomeStatus, ...(waiting ? {} : { rehomeRequestedAt: new Date(Math.max(Date.now(), row.storedAt.getTime())) }) },
  });
}

/** Stores an issued receipt only if it verifies and names the same account with this server as holder. */
export async function takeIssued(db: PrismaClient, directory: Directory, serverId: string, row: RegistryReceipt, receipt: string): Promise<'stored' | 'mismatch' | 'replaced' | 'already'> {
  try {
    // The old side is decoded, not verified: it is this server's own stored row, never a receipt from an answer.
    const [next, old] = [await verifyReceipt(receipt, directory.registryKeys), decodeJwt(row.receipt)];
    const same = next.iss === old.iss && next.kind === 'user' && old.kind === 'user' && next.name === old.name && next.sub === old.sub
      && next.holder.server === serverId;
    if (!same) return 'mismatch';
  } catch (error) {
    log.error({ event: 'fed.rehome.unreadable', principalId: row.principalId, code: codeOf(error) ?? 'UNKNOWN' });
    return 'mismatch';
  }
  return db.$transaction(async (tx) => {
    // Locked: a link, a rename or an erasure that committed meanwhile wins, and nothing is written back.
    const [now] = await tx.$queryRaw<Array<{ receipt: string; holder_server: string }>>`
      SELECT receipt, holder_server FROM registry_receipts WHERE principal_id = ${row.principalId} FOR UPDATE`;
    // Another host stored it first: this server is the home already.
    if (now?.receipt !== row.receipt) return now?.holder_server === serverId ? 'already' : 'replaced';
    await storeReceipt(tx, { principalId: row.principalId, receipt, hops: [], holderServer: serverId });
    return 'stored';
  });
}

/** Presents one stored receipt and chain, and records the answer. `REHOME_CLOSED` is thrown for the caller to read. */
async function present(db: PrismaClient, directory: Directory, serverId: string, row: RegistryReceipt): Promise<RehomeOutcome> {
  let answer;
  try {
    answer = await callRegistry((c) => c.rehome({ receipt: row.receipt, hops: row.hops as string[], storedAt: row.storedAt.toISOString() }), { keep: KEEP });
  } catch (error) {
    if (codeOf(error) !== 'RECEIPT_INVALID' && codeOf(error) !== 'RECEIPT_STALE') throw error;
    await setStatus(db, row, 'refused');
    return 'refused';
  }
  if (answer.status === 'issued') {
    const taken = await takeIssued(db, directory, serverId, row, answer.receipt);
    if (taken === 'stored' || taken === 'already') return 'done';
    if (taken === 'mismatch') {
      log.error({ event: 'fed.rehome.mismatch', principalId: row.principalId });
      // Asked for and not settled: the job asks again.
      await setStatus(db, row, 'requested');
    }
    return 'requested';
  }
  const status = answer.status === 'noted' ? 'requested' : answer.status;
  await setStatus(db, row, status);
  return status;
}

/** The person's own request. The resolver holds it to a fresh sign-in and the hourly limit; `onSend` says the registry is about to be called. */
export async function requestRehome(db: PrismaClient, userId: string, onSend?: () => void): Promise<{ status: RehomeOutcome }> {
  const serverId = activeRegistryConfig()?.serverId;
  if (!serverId) throw refusal('ISLAND', 'This server has not joined a registry.');
  const row = await receiptOf(db, userId);
  const notNeeded = () => refusal('REHOME_NOT_NEEDED', 'This account has no home server to replace.');
  if (!row || !replaceable(row, serverId)) throw notNeeded();
  const directory = await directoryCopy(db, REQUEST_COPY_MAX_AGE_SECONDS).catch(async (error: unknown) => {
    if (!(error instanceof CopiesStale)) throw error;
    // A refresh that fails keeps the slot: otherwise a failing registry is asked once for every request, without limit.
    return refreshDirectory(db).catch((failed: unknown) => {
      onSend?.();
      throw failed;
    });
  });
  if (!isRevoked(directory, row.holderServer)) throw notNeeded();
  onSend?.();
  try {
    const status = await present(db, directory, serverId, row);
    log.info({ event: 'fed.rehome.requested' });
    if (status === 'refused') throw refusal('REHOME_REFUSED', 'The registry did not accept this request.');
    return { status };
  } catch (error) {
    if (codeOf(error) === 'REHOME_CLOSED') throw refusal('REHOME_NOT_OPEN', 'The registry is not moving accounts from that server now.');
    throw error;
  }
}

/** Asks again for every account a person asked for and that is not settled. Sends nothing for anyone else. */
export async function pollRehomes(db: PrismaClient): Promise<{ asked: number; done: number }> {
  const report = { asked: 0, done: 0 };
  const serverId = activeRegistryConfig()?.serverId;
  if (!serverId) return report;
  const waiting = await db.registryReceipt.findMany({ where: { rehomeStatus: { in: ['requested', 'review'] } }, orderBy: { principalId: 'asc' } });
  const live = await db.user.findMany({ where: { principalId: { in: waiting.map((row) => row.principalId) }, deletedAt: null }, select: { principalId: true } });
  const alive = new Set(live.map((user) => user.principalId));
  // A deleted account's owner is no longer asking.
  const rows = waiting.filter((row) => alive.has(row.principalId));
  if (rows.length === 0) return report;
  const directory = await refreshDirectory(db);
  let failed: { error: unknown } | null = null;
  for (const row of rows) {
    // The request's own gate, again. A row that no longer meets it holds a receipt nobody asked about: a build without the
    // request columns stores a new receipt and leaves them, so the store must not be later than the request.
    const asked = replaceable(row, serverId) && isRevoked(directory, row.holderServer)
      && row.rehomeRequestedAt !== null && row.storedAt <= row.rehomeRequestedAt;
    if (!asked) {
      await db.registryReceipt.updateMany({ where: { principalId: row.principalId, receipt: row.receipt }, data: { rehomeStatus: null, rehomeRequestedAt: null } });
      continue;
    }
    report.asked += 1;
    try {
      if (await present(db, directory, serverId, row) === 'done') report.done += 1;
    } catch (error) {
      if (codeOf(error) === 'REHOME_CLOSED') await setStatus(db, row, 'closed');
      else failed ??= { error };
    }
  }
  // One account's failure does not stop the ones after it; the pass still fails with it.
  if (failed) throw failed.error;
  return report;
}
