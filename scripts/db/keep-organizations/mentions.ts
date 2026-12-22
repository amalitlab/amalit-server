/**
 * Where a mention of a renamed URN may be rewritten, and where it may not (#7862, Delta 1). Every text and JSON column of
 * the catalog is scanned; this file names the exceptions. `rename.ts` refuses when a table or column named here is not in
 * the catalog, as `readCatalog` refuses a rule without its table, so a renamed column cannot drop out of a class unseen.
 */

/**
 * Text a person signed, or that feeds a hash a person approved: a rewrite would change what they signed. A mention here
 * refuses at `plan`. The whole table, every column: a new column of one of them is covered too.
 */
export const SIGNED_TABLES: readonly string[] = [
  'grants', 'grant_signing_requests', 'grant_signatures', 'grant_selection_signatures', 'grant_signing_selections',
  'signing_requests', 'node_signatures', 'automation_versions', 'user_merges', 'user_merge_consents',
];

/** Secret or opaque values, by name: a mention inside one cannot be rewritten correctly. A mention here refuses at `plan`. */
export const SECRET_COLUMN = /(_encrypted|_ciphertext|_hash|_key)$|_nonce|^wrapped_key$|^fingerprint/;
/** Secret or opaque values whose name the pattern does not catch. */
export const SECRET_COLUMNS: readonly string[] = ['assets.storage_key'];

/**
 * The stored URN of a moved Agent or memory, and its legacy form. The rename sets them through the same rewrite as every
 * mention; a legacy value that still names the old owner after it is one the matcher cannot map, and refuses.
 */
export const IDENTITY_COLUMNS: readonly string[] = ['agents.urn', 'memories.urn', 'agents.legacy_urn', 'memories.legacy_urn'];

/**
 * The fields of a node and of its revisions that an encrypted memory holds as ciphertext (`nodeCrypto.ts`: abstract,
 * content and data). In such a memory they are not scanned, and `plan` lists the memory under `notScanned`.
 */
export const ENCRYPTED_NODE_TABLES: readonly string[] = ['nodes', 'node_revisions'];
export const ENCRYPTED_NODE_COLUMNS: readonly string[] = ['abstract', 'content', 'data'];

/** The class of a column for the rename: what a mention in it does. `key` is any primary or foreign key column. */
export type MentionClass = 'rewrite' | 'signed' | 'secret' | 'key';

export function mentionClass(table: string, column: string, isKey: boolean): MentionClass {
  const name = `${table}.${column}`;
  if (IDENTITY_COLUMNS.includes(name)) return 'rewrite';
  if (SIGNED_TABLES.includes(table)) return 'signed';
  if (SECRET_COLUMNS.includes(name) || SECRET_COLUMN.test(column)) return 'secret';
  if (isKey) return 'key';
  return 'rewrite';
}
