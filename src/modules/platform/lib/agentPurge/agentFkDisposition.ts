/**
 * #6630: what the Agent purge (#5839, hrn:node:hadronmemory.com:specs:cor:dmo:010:04) does with each Prisma foreign key
 * to `Agent`, keyed `Model.field` (the referencing scalar). It documents the behaviour `purge.ts` implements
 * (`blockersOf`, `removesOf`, `AGENT_PURGE_LEFT_IN_PLACE`); it grants nothing and the purge does not read it.
 * `agentFkDisposition6630.test.ts` compares it with the generated schema, so a new foreign key to `Agent` fails that test
 * until it is given a disposition here, and the purge refuses, removes or reports its rows.
 *
 * Plain id or URN columns that name an Agent with no foreign key (attribution, tickers, schedules, webhooks) are not
 * foreign keys and are not listed; the purge's own blockers and `AGENT_PURGE_LEFT_IN_PLACE` cover them.
 */

/** The referential action on the foreign key, as the schema declares it (`onDelete`). */
export type AgentFkOnDelete = 'Cascade' | 'Restrict' | 'SetNull';

/**
 * One foreign key's disposition. At least one of `blocks`, `removes`, `retained` is set; a conditional key sets two
 * (it refuses while its row is live, and is removed or left in place otherwise). `kind` is the report kind `purge.ts`
 * emits; `when` says which rows, and is `'any row'` when every row refuses.
 */
export interface AgentFkDisposition {
  onDelete: AgentFkOnDelete;
  blocks?: { kind: string; when: string };
  removes?: { kind: string; when: string };
  retained?: { when: string };
}

const SAME_CALL = 'any row, unless the referencing Agent is purged in the same call';

export const AGENT_FK_DISPOSITIONS: Readonly<Record<string, AgentFkDisposition>> = {
  // Refuse the purge.
  'Agent.extendsAgentId': { onDelete: 'Restrict', blocks: { kind: 'BASE_OF_AGENT', when: SAME_CALL } },
  'AgentImport.importedAgentId': { onDelete: 'Restrict', blocks: { kind: 'AGENT_IMPORT', when: 'any row, unless its parent Agent is purged in the same call' } },
  'Worker.agentId': { onDelete: 'Restrict', blocks: { kind: 'WORKER', when: 'any row' } },
  'AppAgent.agentId': { onDelete: 'Cascade', blocks: { kind: 'APP_INSTALL', when: 'any row' } },
  'AppRun.agentId': { onDelete: 'Cascade', blocks: { kind: 'APP_RUN', when: 'any row' } },
  'Memory.installOfAgentId': { onDelete: 'SetNull', blocks: { kind: 'INSTALL_MEMORY', when: 'any row' } },

  // Refuse while live; otherwise removed or left in place.
  'AgentOrgGrant.agentId': {
    onDelete: 'Cascade',
    blocks: { kind: 'AGENT_ORG_GRANT', when: 'not revoked' },
    removes: { kind: 'REVOKED_AGENT_ORG_GRANT', when: 'revoked' },
  },
  'Memory.userMemoryOfAgentId': {
    onDelete: 'SetNull',
    blocks: { kind: 'AGENT_MEMORY', when: 'not deleted, or an App-scoped personal or private memory' },
    retained: { when: 'soft-deleted and not App-scoped personal or private: the foreign key clears the Agent' },
  },
  'Memory.sharedMemoryOfAgentId': {
    onDelete: 'SetNull',
    blocks: { kind: 'AGENT_MEMORY', when: 'not deleted' },
    retained: { when: 'soft-deleted: the foreign key clears the Agent' },
  },
  'Session.agentId': {
    onDelete: 'SetNull',
    blocks: { kind: 'OPEN_SESSION', when: 'not ended' },
    retained: { when: 'ended: the foreign key clears the Agent' },
  },

  // Removed with the Agent (the foreign key cascades) and counted in the report.
  'AgentImport.parentAgentId': { onDelete: 'Cascade', removes: { kind: 'AGENT_IMPORT_AS_PARENT', when: 'any row' } },
  'AgentMemoryItem.agentId': { onDelete: 'Cascade', removes: { kind: 'AGENT_MEMORY_ITEM', when: 'any row' } },
  'AgentSubscription.agentId': { onDelete: 'Cascade', removes: { kind: 'AGENT_SUBSCRIPTION', when: 'any row' } },
  'AgentTickerSubscription.agentId': { onDelete: 'Cascade', removes: { kind: 'AGENT_TICKER_SUBSCRIPTION', when: 'any row' } },
  'AgentTickerTemplate.agentId': { onDelete: 'Cascade', removes: { kind: 'AGENT_TICKER_TEMPLATE', when: 'any row' } },
  'AiServiceConfig.agentId': { onDelete: 'Cascade', removes: { kind: 'AI_SERVICE_CONFIG', when: 'any row' } },
  'AppAgentCustomization.agentId': { onDelete: 'Cascade', removes: { kind: 'APP_AGENT_CUSTOMIZATION', when: 'any row' } },
  'ChannelReadState.agentId': { onDelete: 'Cascade', removes: { kind: 'CHANNEL_READ_STATE', when: 'any row' } },
  'ModelGroup.agentId': { onDelete: 'Cascade', removes: { kind: 'MODEL_GROUP', when: 'any row' } },
  'RegisterEntry.attendeeAgentId': { onDelete: 'Cascade', removes: { kind: 'REGISTER_ENTRY', when: 'any row' } },
  'Scope.agentId': { onDelete: 'Cascade', removes: { kind: 'SCOPE', when: 'any row' } },
};

/** The part of Prisma's DMMF this reads. */
interface DatamodelLike {
  models: ReadonlyArray<{ name: string; fields: ReadonlyArray<{ kind: string; type: string; relationFromFields?: readonly string[]; relationOnDelete?: string }> }>;
}

/** Every foreign key to `Agent` in the schema: the relation field that holds the referencing scalar(s). */
export function agentFkFieldsOf(datamodel: DatamodelLike): Array<{ key: string; onDelete: string | null }> {
  const out: Array<{ key: string; onDelete: string | null }> = [];
  for (const model of datamodel.models) {
    for (const field of model.fields) {
      if (field.kind !== 'object' || field.type !== 'Agent' || !field.relationFromFields?.length) continue;
      out.push({ key: `${model.name}.${field.relationFromFields.join(',')}`, onDelete: field.relationOnDelete ?? null });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Where the table and the schema disagree: a foreign key with no entry (`missing`), an entry with no foreign key
 * (`stale`), or an entry whose `onDelete` is not the schema's (`onDeleteChanged`). All empty means the table is complete.
 */
export function agentFkDispositionGaps(datamodel: DatamodelLike, table: Readonly<Record<string, AgentFkDisposition>>) {
  const fields = agentFkFieldsOf(datamodel);
  const keys = new Set(fields.map((f) => f.key));
  return {
    missing: fields.filter((f) => !(f.key in table)).map((f) => f.key),
    stale: Object.keys(table).filter((k) => !keys.has(k)).sort(),
    onDeleteChanged: fields.filter((f) => f.key in table && table[f.key].onDelete !== f.onDelete)
      .map((f) => `${f.key}: ${table[f.key].onDelete} in the table, ${f.onDelete ?? 'no action'} in the schema`),
  };
}
