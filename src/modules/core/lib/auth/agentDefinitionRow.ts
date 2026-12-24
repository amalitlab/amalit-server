/**
 * #6715 (QMT A, QMX A; hrn:node:hadronmemory.com:specs:cor:dmo:050:13): which `system` rows hold an Agent's
 * instructions, asked of the register (`definitionManagers.liveAgentDefinitionMemoryIds`): a live Agent points at them. A platform
 * ADMIN/OWNER's role shortcut, on GraphQL and MCP, read and write, skips exactly these rows. The WRITE shortcut still
 * covers a `system` row no live Agent points at (a deleted Agent's, or one never attached), which is nobody's
 * instructions. The READ shortcut does not (hadron-internal#32, cor:acl:120:01): it follows the record gate. Every other class is never a definition.
 */
import { memoryAccessRules } from './memoryAccessRules.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

type Row = { id: string; class: string };

/** The ids among `rows` that are an Agent's instructions. Asks the register once, and not at all without a `system` row. */
export async function agentDefinitionIds(db: DbClient, rows: readonly Row[]): Promise<ReadonlySet<string>> {
  const systemIds = rows.filter((row) => row.class === 'system').map((row) => row.id);
  if (systemIds.length === 0) return new Set();
  return new Set(await memoryAccessRules().definitionManagers.liveAgentDefinitionMemoryIds({ db, memoryIds: systemIds }));
}

/** Is this row an Agent's instructions? `known` is a batch answer from {@link agentDefinitionIds}, when the caller has one. */
export async function isAgentDefinitionRow(db: DbClient, row: Row, known?: ReadonlySet<string>): Promise<boolean> {
  if (row.class !== 'system') return false;
  return (known ?? await agentDefinitionIds(db, [row])).has(row.id);
}
