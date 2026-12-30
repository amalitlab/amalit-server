/**
 * #6630: what the Agent purge (#5839, hrn:node:hadronmemory.com:specs:cor:dmo:010:04) does with each Prisma foreign key
 * to `Agent`, keyed `Model.field` (the referencing scalar). It documents the behaviour `purge.ts` implements
 * (`blockersOf`, `removesOf`, `AGENT_PURGE_LEFT_IN_PLACE`); it grants nothing and the purge does not read it.
 *
 * `agentFkDisposition6630.test.ts` proves only that the table is complete and consistent: every foreign key to `Agent`
 * in the generated schema has an entry with the schema's `onDelete`, the disposition is one that `onDelete` can carry
 * out, and each `blocks` or `removes` kind is a `blockersOf` or `removesOf` count over that model and field. It does
 * not prove the purge behaves as the entry says: the `when` text and `retained` are documentation. A new foreign key to
 * `Agent` therefore needs three things: an entry here, the purge change that refuses, removes or reports its rows, and
 * a behavioural test of that in `resolvers.purgeDeletedAgents5839.test.ts`.
 *
 * Plain id or URN columns that name an Agent with no foreign key (attribution, tickers, schedules, webhooks) are not
 * foreign keys and are not listed; the purge's own blockers and `AGENT_PURGE_LEFT_IN_PLACE` cover them.
 */

/**
 * The referential action on the foreign key, as the schema declares it (`onDelete`). Every foreign key to `Agent` must
 * declare one: Prisma's implicit default is not recorded in the DMMF, so the guard names an undeclared one as a gap.
 */
export type AgentFkOnDelete = 'Cascade' | 'Restrict' | 'SetNull' | 'NoAction' | 'SetDefault';

/**
 * One foreign key's disposition. At least one of `blocks`, `removes`, `retained` is set; a conditional key sets two
 * (it refuses while its row is live, and is removed or left in place otherwise). `kind` is the report kind `purge.ts`
 * emits for it; `when` says which rows, and is `'any row'` when the clause covers every row.
 */
export interface AgentFkDisposition {
  onDelete: AgentFkOnDelete;
  blocks?: { kind: string; when: string; clearedInSameCall?: true };
  removes?: { kind: string; when: string };
  retained?: { when: string };
}

const SAME_CALL = 'any row, unless the referencing Agent is purged in the same call';
const SAME_CALL_IMPORT = 'any row, unless its parent Agent is purged in the same call';

export const AGENT_FK_DISPOSITIONS: Readonly<Record<string, AgentFkDisposition>> = {
  // Refuse the purge.
  'Agent.extendsAgentId': { onDelete: 'Restrict', blocks: { kind: 'BASE_OF_AGENT', when: SAME_CALL, clearedInSameCall: true } },
  'AgentImport.importedAgentId': { onDelete: 'Restrict', blocks: { kind: 'AGENT_IMPORT', when: SAME_CALL_IMPORT, clearedInSameCall: true } },
  'Worker.agentId': { onDelete: 'Restrict', blocks: { kind: 'WORKER', when: 'any row' } },
  'AppAgent.agentId': { onDelete: 'Cascade', blocks: { kind: 'APP_INSTALL', when: 'any row' } },
  'AppRun.agentId': { onDelete: 'Cascade', blocks: { kind: 'APP_RUN', when: 'any row' } },
  'Memory.installOfAgentId': { onDelete: 'SetNull', blocks: { kind: 'INSTALL_MEMORY', when: 'any row' } },

  // Left in place.
  // #8827: the foreign key clears the main Agent, and the App has none; an installed Agent already refuses (APP_INSTALL).
  'App.mainAgentId': { onDelete: 'SetNull', retained: { when: 'any row' } },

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
      .map((f) => `${f.key}: ${table[f.key].onDelete} in the table, ${f.onDelete === null ? 'not declared in the schema (declare onDelete explicitly)' : `${f.onDelete} in the schema`}`),
  };
}

const ANY = 'any row';

/**
 * Where an entry states a disposition its `onDelete` cannot carry out, or a conditional one that leaves rows unaccounted
 * for. Only Cascade removes rows; only SetNull leaves them with the Agent cleared; any other action can only refuse. A
 * Cascade key with no removal, or a SetNull key with nothing retained, must refuse every row; a removal or retention
 * that covers only some rows must come with a refusal for the others. A refuse-only key (Restrict, NoAction) must refuse
 * `any row`, unless it carries `clearedInSameCall`: the purge itself removes the rows that would refuse it, in the same
 * call, before the foreign key is checked (`Agent.extendsAgentId` through `deleteOrder`, `AgentImport.importedAgentId`
 * through the same-call `agentImport.deleteMany`). Empty means every entry is consistent.
 */
export function agentFkDispositionProblems(table: Readonly<Record<string, AgentFkDisposition>>): string[] {
  const problems: string[] = [];
  for (const [key, d] of Object.entries(table)) {
    if (!d.blocks && !d.removes && !d.retained) {
      problems.push(`${key}: no disposition`);
      continue;
    }
    if (d.onDelete !== 'Cascade' && d.onDelete !== 'SetNull') {
      if (d.removes || d.retained || !d.blocks) problems.push(`${key}: onDelete ${d.onDelete} can only refuse`);
      else if (d.blocks.when !== ANY && !d.blocks.clearedInSameCall) {
        problems.push(`${key}: onDelete ${d.onDelete} can only refuse, so it must refuse every row (${d.blocks.when}), unless the purge clears the rows in the same call (clearedInSameCall)`);
      }
      continue;
    }
    if (d.removes && d.onDelete !== 'Cascade') problems.push(`${key}: removes rows, but onDelete is ${d.onDelete}, not Cascade`);
    if (d.retained && d.onDelete !== 'SetNull') problems.push(`${key}: leaves its rows, but onDelete is ${d.onDelete}, not SetNull`);
    if (d.onDelete === 'Cascade' && !d.removes && d.blocks?.when !== ANY) problems.push(`${key}: Cascade with no removal must refuse every row`);
    if (d.onDelete === 'SetNull' && !d.retained && d.blocks?.when !== ANY) problems.push(`${key}: SetNull with nothing retained must refuse every row`);
    if (d.removes && d.removes.when !== ANY && !d.blocks) problems.push(`${key}: removes only some rows (${d.removes.when}) and refuses none of the others`);
    if (d.retained && d.retained.when !== ANY && !d.blocks) problems.push(`${key}: retains only some rows (${d.retained.when}) and refuses none of the others`);
  }
  return problems;
}
