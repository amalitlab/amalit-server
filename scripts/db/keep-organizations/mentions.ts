/**
 * Where a mention of a renamed URN may be rewritten, and where it may not (#7862, Delta 1). Every text and JSON column
 * of the catalog is scanned; this file names the exceptions. `rename.ts` refuses when a table or column named here is
 * not in the catalog, as `readCatalog` refuses a rule without its table, so a renamed column cannot drop out of a class
 * unseen.
 */

/**
 * Text a person signed, or that feeds a hash a person approved: a rewrite would change what they signed. A mention here
 * refuses at `plan`. The whole table, every column: a new column of one of them is covered too.
 */
export const SIGNED_TABLES: readonly string[] = [
  'grants',
  'grant_signing_requests',
  'grant_signatures',
  'grant_selection_signatures',
  'grant_signing_selections',
  'signing_requests',
  'node_signatures',
  'automation_versions',
  'user_merges',
  'user_merge_consents',
];

/**
 * Columns that pin what a person approved, by name (an automation pin carries its own hash of the approved version): a
 * rewrite would leave a pin that no longer matches. A mention here refuses at `plan`, as in a signed table.
 */
export const SIGNED_COLUMN = /(^|_)pin$/;

/**
 * Secret or opaque values, by name: a mention inside one cannot be rewritten correctly. A mention here refuses at
 * `plan`. Wide on purpose: a refusal names the column, and a wrong one costs a question; a rewrite of an opaque value
 * is silent.
 * `keep-organizations.test.ts` lists every column whose name looks opaque and that this does not catch.
 */
export const SECRET_COLUMN =
  /(_encrypted|_ciphertext|_hash|_key|_keys|_enc|_preview)$|_nonce|^wrapped_key$|fingerprint|verifier|(^|_)(token|secret|password|salt|jwt|signature)$/;
/** Secret or opaque values whose name the pattern does not catch. */
export const SECRET_COLUMNS: readonly string[] = ['assets.storage_key'];

/**
 * The stored URN of a moved Agent or memory, and its legacy form. The rename sets them through the same rewrite as
 * every mention; a legacy value that still names the old owner after it is one the matcher cannot map, and refuses.
 */
export const IDENTITY_COLUMNS: readonly string[] = [
  'agents.urn',
  'memories.urn',
  'agents.legacy_urn',
  'memories.legacy_urn',
];

/**
 * The fields of a node and of its revisions that an encrypted memory holds as ciphertext (`nodeCrypto.ts`: abstract,
 * content and data). In such a memory they are not scanned, and `plan` lists the memory under `notScanned`.
 */
export const ENCRYPTED_NODE_TABLES: readonly string[] = ['nodes', 'node_revisions'];
export const ENCRYPTED_NODE_COLUMNS: readonly string[] = ['abstract', 'content', 'data'];

/** The class of a column for the rename: what a mention in it does. `key` is any primary or foreign key column. */
export type MentionClass = 'rewrite' | 'signed' | 'secret' | 'key' | 'derived' | 'dropped';

/**
 * Text a vector was computed from (column -> the column naming its node). A rewrite in place would leave the vector of
 * the old text, so it is never rewritten: a row that names a moved URN is deleted with every vector of its node, and
 * the node is asked to embed again, as a rewritten node is (rename.ts; #8266, Otto #202419, Peter #202430).
 */
export const DROPPED_COLUMNS: Readonly<Record<string, string>> = {
  'node_embeddings.chunk_text': 'node_id',
};

/**
 * Columns the database rebuilds from a rewritten column, by a trigger `REWRITE_TRIGGERS` runs (column -> trigger). The
 * rename neither rewrites nor refuses them. A row out of step with its source changes the count when the trigger
 * rebuilds it, and one the trigger leaves still names the old URN: either fails the check after `apply`, which then
 * changes nothing (security delta F6).
 */
export const DERIVED_COLUMNS: Readonly<Record<string, string>> = {
  'chat_message_mention_keys.key': 'nodes.chat_message_mention_keys_update',
};

export function mentionClass(table: string, column: string, isKey: boolean): MentionClass {
  const name = `${table}.${column}`;
  if (IDENTITY_COLUMNS.includes(name)) return 'rewrite';
  if (DROPPED_COLUMNS[name]) return 'dropped';
  if (DERIVED_COLUMNS[name]) return 'derived';
  if (SIGNED_TABLES.includes(table) || SIGNED_COLUMN.test(column)) return 'signed';
  if (SECRET_COLUMNS.includes(name) || SECRET_COLUMN.test(column)) return 'secret';
  if (isKey) return 'key';
  return 'rewrite';
}

/**
 * What an UPDATE trigger of a rewritten table does when the rename writes a column it watches (#7862, blind F1). The
 * rename runs with user triggers off; a trigger that would fire and is not named here refuses at `plan`, so a new one
 * is judged before it can be skipped. A trigger whose column list names no column the rename writes in that table
 * cannot fire.
 * - `run`: switched on for the rename's own updates, so the database keeps its value in step.
 * - `replayed`: `applyRename` does what it does to a rewritten node, by the database's own functions.
 * - `unaffected`: what it guards or writes does not change in the copy (the reason says why).
 */
export const REWRITE_TRIGGERS: Readonly<Record<string, 'run' | 'replayed' | `unaffected: ${string}`>> = {
  'nodes.nodes_record_stored_bytes': 'run',
  'node_revisions.node_revisions_record_bytes_update': 'run',
  // A chat message's mention keys are a function of its data (chat-message-mention-key-invariants.sql): rebuilt as on
  // any write.
  'nodes.chat_message_mention_keys_update': 'run',
  'nodes.nodes_initialize_revision_content_hash': 'replayed',
  'nodes.node_content_change': 'replayed',
  'nodes.git_mirror_node_write_update':
    'unaffected: git_mirror_obligations are not kept and quiet clears every memory source',
  'nodes.git_mirror_root_page_restore_update':
    'unaffected: it clears a git mirror removal, and git_mirror_obligations are not kept',
  'nodes.boot_prompt_part_type': 'unaffected: it checks role and node_type, which the rename does not write',
  'nodes.worker_reference_fence_1162': 'unaffected: it checks worker and session ids, which the rename does not write',
  'node_revisions.worker_reference_fence_1162':
    'unaffected: it checks worker and session ids, which the rename does not write',
  'workers.worker_reference_fence_1162':
    'unaffected: it checks worker and session ids, which the rename does not write',
};
