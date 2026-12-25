import type { PrismaClient } from '../../../generated/prisma/index.js';
import {
  encryptString,
  decryptString,
  encryptJson,
  decryptJson,
  markCiphertext,
  isCiphertext,
  stripCiphertextPrefix,
  type EncryptionKey,
} from '../../../shared/lib/crypto.js';
import { sessionKeyCache, sessionKeyReleasedHint } from './sessionKeyCache.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/**
 * Fields on a Node that are encrypted at rest when the memory is encrypted.
 * Everything else (name, loc, description, tags, nodeType, seq, etc.) stays
 * plaintext so queries, tree displays, and structural ops keep working.
 *
 * Spec 031 — `abstract` joins this set. Rationale: the abstract is a
 * paragraph-length summary of `content`, so leaking it plaintext on an
 * encrypted memory would defeat the encryption guarantee for the most
 * informative ~2000 chars per node (the same data the RAG follow-up will
 * vectorize). Trade-off: amalit_find_nodes previews and any future RAG/preview
 * surface on encrypted memories require an active session key, the same
 * way `content` reads already do. Documented in PR-201 review round-2.
 *
 * A field added here needs its row in {@link SEALED_FIELDS}.
 */
export interface EncryptedNodeFields {
  abstract: string | null;
  content: string | null;
  data: unknown | null;
}

/** Minimal interface we need from a Memory row to make encryption decisions. */
export interface MemoryEncryptionInfo {
  id: string;
  isEncrypted: boolean;
}

/**
 * #3136 — the memory is encrypted but no active session key is available (never
 * unlocked in this process, or released by the key-cache idle TTL, #1114). This
 * used to be a bare `new Error('SESSION_EXPIRED: …')`, so every surface that
 * did not hand-wrap it into a typed `GraphQLError` (as `resolvers.comments` /
 * `teamChat` / `teamRole` / `channels` do, and `teamAttention` did before
 * #2027 S11 retired its scan) surfaced
 * `INTERNAL_SERVER_ERROR` — a caller-state refusal disguised as a server fault.
 *
 * The class is mapped once in `api/graphql/formatError.ts`, so the code
 * `SESSION_EXPIRED` reaches `extensions.code` from every GraphQL path; the
 * message keeps the `SESSION_EXPIRED:` prefix the internal re-typing catchers
 * match on (`message.startsWith('SESSION_EXPIRED')`), so they are unchanged.
 * The prose and the `sessionKeyReleasedHint()` suffix match what the wrapped
 * paths already put on the wire (fixed text; the hint names no secrets).
 */
export class SessionExpiredError extends Error {
  constructor(public readonly memoryId: string) {
    super(
      `SESSION_EXPIRED: memory ${memoryId} is encrypted but no active session key is available. ` +
        sessionKeyReleasedHint(),
    );
    this.name = 'SessionExpiredError';
  }
}

/**
 * Encrypt the `content` and `data` fields of a node payload in place. If the
 * memory is not encrypted, the payload is returned unchanged.
 *
 * Throws {@link SessionExpiredError} if the memory is encrypted but no active
 * session key is available — mapped to `extensions.code: 'SESSION_EXPIRED'` in
 * `api/graphql/formatError.ts`.
 */
export function encryptNodeFields<T extends Partial<EncryptedNodeFields>>(
  payload: T,
  memory: MemoryEncryptionInfo,
): T {
  if (!memory.isEncrypted) return payload;
  const key = sessionKeyCache.getByMemoryId(memory.id);
  if (!key) {
    throw new SessionExpiredError(memory.id);
  }
  return applyEncryption(payload, key);
}

/** Like encryptNodeFields, but the key is passed in directly. */
export function encryptNodeFieldsWithKey<T extends Partial<EncryptedNodeFields>>(
  payload: T,
  key: EncryptionKey,
): T {
  return applyEncryption(payload, key);
}

/** A marker is only an envelope when its GCM tag authenticates under this memory key. */
export function isAuthenticatedStringEnvelope(value: string | null | undefined, key: EncryptionKey): boolean {
  if (!isCiphertext(value)) return false;
  try {
    decryptString(stripCiphertextPrefix(value), key);
    return true;
  } catch {
    return false;
  }
}

export function isAuthenticatedDataEnvelope(value: unknown, key: EncryptionKey): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1 || entries[0]?.[0] !== '__enc' || typeof entries[0][1] !== 'string') return false;
  try {
    decryptJson(entries[0][1], key);
    return true;
  } catch {
    return false;
  }
}

/** How one field is sealed at rest under a memory's key. */
interface Sealing {
  /** The stored envelope, its GCM tag authenticating under `key`. */
  isSealed(value: unknown, key: EncryptionKey): boolean;
  /** The stored form of a plaintext value. */
  seal(value: unknown, key: EncryptionKey): unknown;
  /** The plaintext of a stored value; a value without the envelope's shape is returned as it is. */
  open(value: unknown, key: EncryptionKey): unknown;
}

/** A string is stored as its ciphertext behind the marker. */
const textSealing: Sealing = {
  isSealed: (value, key) => isAuthenticatedStringEnvelope(value as string | null | undefined, key),
  seal: (value, key) => markCiphertext(encryptString(value as string, key)),
  open: (value, key) => (isCiphertext(value as string) ? decryptString(stripCiphertextPrefix(value as string), key) : value),
};

/** JSON is serialized, encrypted, and wrapped in a small object so Prisma's Json type still accepts it. */
const jsonSealing: Sealing = {
  isSealed: isAuthenticatedDataEnvelope,
  seal: (value, key) => {
    const ct = encryptJson(value, key);
    return ct ? { __enc: ct } : value;
  },
  open: (value, key) => {
    if (typeof value !== 'object') return value;
    const wrapped = value as { __enc?: string };
    return Object.keys(wrapped).length === 1 && typeof wrapped.__enc === 'string' ? decryptJson(wrapped.__enc, key) : value;
  },
};

/**
 * The one list of sealed fields (#7869): encrypt, decrypt and {@link hasSealedFields} all read it, so none of them can
 * miss a field. Spec 031 — `abstract` is encrypted under the same envelope as `content`.
 */
export const SEALED_FIELDS = {
  abstract: textSealing,
  content: textSealing,
  data: jsonSealing,
} satisfies Record<keyof EncryptedNodeFields, Sealing>;

const SEALED_FIELD_NAMES = Object.keys(SEALED_FIELDS) as Array<keyof EncryptedNodeFields>;

/**
 * True when any field of {@link SEALED_FIELDS} is still the stored envelope under `key`. The tag is authenticated, so
 * plaintext that only looks like an envelope is not sealed. The converse does not hold: a stored envelope that does not
 * authenticate under `key` (another key, damage) is not reported, so false is no proof that a node holds no ciphertext.
 */
export function hasSealedFields(node: Partial<EncryptedNodeFields>, key: EncryptionKey): boolean {
  return SEALED_FIELD_NAMES.some((field) => SEALED_FIELDS[field].isSealed(node[field], key));
}

function applyEncryption<T extends Partial<EncryptedNodeFields>>(
  payload: T,
  key: EncryptionKey,
): T {
  const out: Partial<EncryptedNodeFields> = { ...payload };
  for (const field of SEALED_FIELD_NAMES) {
    const value = payload[field];
    if (value === undefined || value === null) continue;
    const { isSealed, seal } = SEALED_FIELDS[field];
    if (!isSealed(value, key)) out[field] = seal(value, key) as never;
  }
  return out as T;
}

/**
 * Decrypt a node in place. Mutates the object so callers don't have to remap
 * shapes. If the memory is not encrypted, the node is returned unchanged.
 *
 * Throws SESSION_EXPIRED ({@link SessionExpiredError}) if the memory is
 * encrypted and no key is available. Callers that want a silent miss should
 * check sessionKeyCache first.
 */
export function decryptNodeFields<T extends Partial<EncryptedNodeFields>>(
  node: T,
  memory: MemoryEncryptionInfo,
): T {
  if (!memory.isEncrypted) return node;
  const key = sessionKeyCache.getByMemoryId(memory.id);
  if (!key) {
    throw new SessionExpiredError(memory.id);
  }
  return applyDecryption(node, key);
}

/** Like decryptNodeFields, but the key is passed in directly. */
export function decryptNodeFieldsWithKey<T extends Partial<EncryptedNodeFields>>(
  node: T,
  key: EncryptionKey,
): T {
  return applyDecryption(node, key);
}

function applyDecryption<T extends Partial<EncryptedNodeFields>>(
  node: T,
  key: EncryptionKey,
): T {
  const fields: Partial<EncryptedNodeFields> = node;
  for (const field of SEALED_FIELD_NAMES) {
    const value = fields[field];
    if (value !== undefined && value !== null) fields[field] = SEALED_FIELDS[field].open(value, key) as never;
  }
  return node;
}

/**
 * Fetch a memory's encryption flag from the database. Cached-ish via the
 * caller — resolvers should call this once per request per memory.
 */
export async function getMemoryEncryptionInfo(
  db: Pick<PrismaClient, 'memory'>,
  memoryId: string,
): Promise<MemoryEncryptionInfo> {
  const mem = await db.memory.findUniqueOrThrow({
    where: { id: memoryId },
    select: { id: true, isEncrypted: true },
  });
  return mem;
}

/**
 * Convenience: decrypt a batch of nodes that may belong to different
 * memories. Looks up each memory's `isEncrypted` flag once and then decrypts.
 *
 * Nodes whose memory is encrypted but has no active session key are **kept
 * as-is** (ciphertext) rather than throwing, so callers can return partial
 * results. Callers that need a hard failure should check themselves.
 */
export async function decryptNodesBatch<
  T extends Partial<EncryptedNodeFields> & { memoryId: string },
>(db: DbClient, nodes: T[]): Promise<T[]> {
  if (nodes.length === 0) return nodes;
  const memoryIds = [...new Set(nodes.map((n) => n.memoryId))];
  const memories = await db.memory.findMany({
    where: { id: { in: memoryIds } },
    select: { id: true, isEncrypted: true },
  });
  const byId = new Map(memories.map((m) => [m.id, m]));
  for (const node of nodes) {
    const mem = byId.get(node.memoryId);
    if (mem && mem.isEncrypted) {
      const key = sessionKeyCache.getByMemoryId(mem.id);
      if (key) applyDecryption(node, key);
      // no key → leave as ciphertext rather than throwing
    }
  }
  return nodes;
}
