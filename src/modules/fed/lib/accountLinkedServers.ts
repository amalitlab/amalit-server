/**
 * amalit-server#8936 (S11) — the servers an account asked links to, for the page that confirms deleting it, the API and the mail after an
 * administrator's deletion. Read from `registry_link_targets` (one row per server a link was issued to, written by `issueLink`) and
 * this server's own copy of the directory for each server's address: no registry call, and the registry is told nothing.
 *
 * The server says only what it knows: it issued a link to each of these. It does not know that the link was used, or of accounts made
 * onward from those servers. The copy's age does not matter here: an address is shown, never trusted.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { Directory } from '@amalit/registry-client';
import type { LinkedServer } from '../../auth/needs.js';
import { readRegistryState } from './registryState.js';

type Db = PrismaClient | Prisma.TransactionClient;

/** `null` for a server that is no longer in the directory copy, or when there is no copy. */
export async function accountLinkedServers(db: Db, userId: string): Promise<LinkedServer[]> {
  const targets = await db.registryLinkTarget.findMany({ where: { userId }, select: { serverId: true }, orderBy: { serverId: 'asc' } });
  if (targets.length === 0) return [];
  const directory = (await readRegistryState(db))?.directory as unknown as Directory | null | undefined;
  const urls = new Map((directory?.servers ?? []).map((s) => [s.id, s.url]));
  return targets.map((t) => ({ id: t.serverId, url: urls.get(t.serverId) ?? null }));
}
