/**
 * amalit-server#8929 (S9, item 1) — this server's copy of the registry's directory: every server with its keys, and the registry's own
 * keys with their states. A change token is judged on the registry's keys in the copy, so how old the copy may be is a security
 * rule: after `reissue-open` an older copy still shows the exposed key as `current` (registry#1, R14).
 */
import { GraphQLError } from 'graphql';
import type { Directory } from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { callRegistry } from './registryClient.js';
import { readRegistryState, registryStateAges, saveDirectory, touchDirectoryFetched } from './registryState.js';

/** The stored copy is older than the caller allows, or there is none. */
export class CopiesStale extends GraphQLError {
  constructor() {
    super("The copy of the registry's directory is too old or missing.", { extensions: { code: 'COPIES_STALE' } });
  }
}

let inFlight: Promise<Directory> | null = null;

/**
 * Fetches the directory (with the copy's ETag: a 304 only renews the copy's age) and stores it. Throws what `callRegistry` throws. One fetch
 * runs at a time per process and concurrent callers share it: a stale copy makes every push fetch first, before any signature is read, so
 * a burst of junk requests must not become a burst of requests to the registry.
 */
export function refreshDirectory(db: PrismaClient): Promise<Directory> {
  if (!inFlight) inFlight = fetchDirectory(db).finally(() => { inFlight = null; });
  return inFlight;
}

async function fetchDirectory(db: PrismaClient): Promise<Directory> {
  const state = await readRegistryState(db);
  const held = state?.directory && state.directoryEtag ? (state.directory as unknown as Directory) : null;
  const answer = await callRegistry((c) => c.directory(held ? state!.directoryEtag! : undefined));
  if (answer.notModified) {
    if (held) {
      await touchDirectoryFetched(db);
      return held;
    }
    // A 304 for a copy this server does not hold: ask again without the tag.
    const again = await callRegistry((c) => c.directory());
    if (again.notModified) throw new CopiesStale();
    await saveDirectory(db, again.directory as unknown as Prisma.InputJsonValue, again.etag);
    return again.directory;
  }
  await saveDirectory(db, answer.directory as unknown as Prisma.InputJsonValue, answer.etag);
  return answer.directory;
}

/** The stored copy, or {@link CopiesStale} when it is older than `maxAgeSeconds` or there is none. Makes no registry call. */
export async function directoryCopy(db: PrismaClient | Prisma.TransactionClient, maxAgeSeconds: number): Promise<Directory> {
  const [state, ages] = await Promise.all([readRegistryState(db), registryStateAges(db)]);
  if (!state?.directory || ages.directoryAgeSeconds === null || ages.directoryAgeSeconds > maxAgeSeconds) throw new CopiesStale();
  return state.directory as unknown as Directory;
}

/**
 * amalit-server#9908: the stored copy with its age in seconds by the database's clock (the one that stamped it), read in ONE statement so
 * the age is the copy's own and not that of a copy a concurrent fetch stored meanwhile; null when there is none. Makes no registry call.
 */
export async function storedDirectoryWithAge(db: PrismaClient | Prisma.TransactionClient): Promise<{ directory: Directory; ageSeconds: number } | null> {
  const [row] = await db.$queryRaw<Array<{ directory: unknown; age: number | null }>>`
    SELECT directory, EXTRACT(EPOCH FROM (clock_timestamp() AT TIME ZONE 'UTC' - directory_fetched_at))::float8 AS age
    FROM registry_state WHERE id = 1 AND directory IS NOT NULL`;
  if (!row || row.age === null) return null;
  return { directory: row.directory as Directory, ageSeconds: row.age };
}

/**
 * Unsigned garbage under an unknown `kid` can make this server fetch the directory (`verifyChange` cannot read a token without its key), so
 * such fetches are limited: one in this window, for the whole process. A real rotation is retried by the registry until it gets a 204.
 */
const UNKNOWN_KID_FETCH_WINDOW_MS = 10_000;
let lastUnknownKidFetchAt: number | null = null;

/** The fresh directory, or null when a fetch for an unknown `kid` already ran in the window. Throws what `refreshDirectory` throws. */
export async function refreshForUnknownKid(db: PrismaClient): Promise<Directory | null> {
  const now = Date.now();
  if (lastUnknownKidFetchAt !== null && now - lastUnknownKidFetchAt < UNKNOWN_KID_FETCH_WINDOW_MS) return null;
  lastUnknownKidFetchAt = now;
  return refreshDirectory(db);
}

export function resetUnknownKidThrottleForTests(): void {
  lastUnknownKidFetchAt = null;
}
