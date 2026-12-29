/**
 * #1880 (S4): where a gate asks the register's `sessionCredentialReach` (`core/needs.ts`). It NARROWS, after the holder's
 * own gates have answered, and only for a caller the rule says it applies to (`appliesTo`, a worker session's
 * credential in `platform`'s answer). `core` never decides that itself (Braxton, #1880 issuecomment-7938161400): for
 * every other caller, the person's own token included, the gate's answer stays as it is.
 */
import type { AccessOperation, CredentialReachAgent, CredentialReachApp } from '../../needs.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';
import { memoryAccessRules } from './memoryAccessRules.js';

/** Synchronous: does the rule narrow this caller at all? */
export function credentialIsNarrowed(caller: AuthContext): boolean {
  return memoryAccessRules().sessionCredentialReach.appliesTo(caller);
}

/** The memories of `memoryIds` the caller keeps after the rule's narrowing, in their order. */
export async function narrowToCredentialReach(
  db: DbClient,
  caller: AuthContext,
  memoryIds: readonly string[],
  operation: AccessOperation,
): Promise<string[]> {
  if (!credentialIsNarrowed(caller)) return [...memoryIds];
  if (memoryIds.length === 0) return [];
  const allowed = await memoryAccessRules().sessionCredentialReach.allows({ db, caller, memoryIds, operation });
  return memoryIds.filter((id) => allowed.has(id));
}

/** The point form: may the caller keep this one memory? */
export async function credentialReaches(db: DbClient, caller: AuthContext, memoryId: string, operation: AccessOperation): Promise<boolean> {
  if (!credentialIsNarrowed(caller)) return true;
  return (await narrowToCredentialReach(db, caller, [memoryId], operation)).length === 1;
}

/**
 * hadron-internal#202: the Apps of `apps` the caller keeps on an App read after the rule's narrowing, in their order
 * (the rule's `appsReached`; an App is judged by its owner). Every App for a caller the rule does not narrow.
 */
export async function narrowAppsToCredentialReach<A extends CredentialReachApp>(db: DbClient, caller: AuthContext, apps: readonly A[]): Promise<A[]> {
  if (!credentialIsNarrowed(caller)) return [...apps];
  if (apps.length === 0) return [];
  const kept = await memoryAccessRules().sessionCredentialReach.appsReached({ db, caller, apps });
  return apps.filter((app) => kept.has(app.id));
}

/** The point form: may the caller keep this one App on an App read? */
export async function credentialReachesApp(db: DbClient, caller: AuthContext, app: CredentialReachApp): Promise<boolean> {
  return (await narrowAppsToCredentialReach(db, caller, [app])).length === 1;
}

/**
 * hadron-internal#203: the Agents of `agents` the caller keeps on an Agent read after the rule's narrowing, in their order
 * (the rule's `agentsReached`). Every Agent for a caller the rule does not narrow. A gate asks it only for Agents its own
 * arms admitted that are not PUBLIC: a PUBLIC Agent is read by every caller, the credential's included.
 */
export async function narrowAgentsToCredentialReach<A extends CredentialReachAgent>(db: DbClient, caller: AuthContext, agents: readonly A[]): Promise<A[]> {
  if (!credentialIsNarrowed(caller)) return [...agents];
  if (agents.length === 0) return [];
  const kept = await memoryAccessRules().sessionCredentialReach.agentsReached({ db, caller, agents });
  return agents.filter((agent) => kept.has(agent.id));
}

/** The point form: may the caller keep this one Agent on an Agent read? */
export async function credentialReachesAgent(db: DbClient, caller: AuthContext, agent: CredentialReachAgent): Promise<boolean> {
  return (await narrowAgentsToCredentialReach(db, caller, [agent])).length === 1;
}

/**
 * hadron-internal#213: the organization whose organization-owned scopes the caller may read through a worker session's
 * credential: `undefined` when the rule does not narrow this caller (the holder's own gate stands), else the organization of
 * the credential's own App, or `null` when it has none (a person-owned App, or a credential or App that is gone).
 */
export async function credentialOrganizationBound(db: DbClient, caller: AuthContext): Promise<string | null | undefined> {
  if (!credentialIsNarrowed(caller)) return undefined;
  return memoryAccessRules().sessionCredentialReach.organizationReached({ db, caller });
}
