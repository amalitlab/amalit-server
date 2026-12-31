import { planUserMerge } from './mergeUsersPlan.js';
import { forgetSignIns, recordSignIn, recordUndatedAsMerged } from '../../lib/signIns/records.js';
import { connectedSignIns } from '../../lib/signIns/strongSignIns.js';
import { randomBytes } from 'crypto';
import { GraphQLError } from 'graphql';
import { assertOwnerLimitSnapshotFresh, deleteOwnerLimits, logOwnerLimitChanges, type OwnerLimitChange } from '../../lib/ownerLimits/changes.js';
import { AuthoritySnapshotStale, lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { consumeUserMergeConsent, mayStartUserMerge, mergeApprovalsStillEnough, mergeConsentAlreadyApplied, strongSignInRequired } from '../../lib/userMergeConsent.js';
import { droppedCodesWhere, liveApiKeysWhere, livePasskeysFilter, openAlarmChainCount, openSignInsWhere } from '../../lib/userMergeEffects.js';
import { Prisma, type PrismaClient, type User } from '../../../../generated/prisma/index.js';
import { runUsersMerged } from '../../lib/hooks/ownerRoot.js';
import { releasePrincipal } from '../../lib/principal/mintPrincipal.js';
import { mergeBlockedBySuspension } from '../../lib/registry/signInGate.js';
import { authNeeds } from '../../needs.js';
import { isDeadlock, waitForSerializationRetry } from '../../../../shared/lib/serializableRetry.js';
import { SHORT_NAME_MAX } from '../../../../shared/lib/shortName.js';
import { lockDashboardLayouts } from '../../../../shared/lib/dashboardLayoutLock.js';

// Non-conflicting ownership, attribution, credential, and history links. An optional third element names a
// lineage column: rows that carry one stay put (see the #1897 note in mergeUsers).
/**
 * `MERGE_SOURCE_LINKED` (#8923, #9595): the source account cannot be shown to have never been connected to another server. It is
 * returned when the account is connected to one or was ever asked to connect to one, and also when this server cannot tell: it holds
 * no receipt for the account (or one from another server), or its registry settings are gone. The code and the moment it is returned
 * are the same in every case.
 */
export const MERGE_SOURCE_LINKED_MESSAGE =
  'The source account cannot be merged into another account: it is connected to another server, or was asked to connect to one, '
  + 'or this server cannot confirm that it never was (no receipt held here for it, or the registry settings are gone).';

export const DIRECT_USER_REFERENCES: ReadonlyArray<readonly [string, string] | readonly [string, string, string]> = [
  ['memories', 'user_id'],
  ['sessions', 'user_id'],
  ['usage_events', 'user_id'],
  // #5020 (section 13 item 14, cor:dmo:170:08's merge edge): the units billed to the merged-away person are billed to the survivor.
  // Re-pointing who a unit is billed to changes no cost (cor:dmo:170:06: a cost is never recomputed).
  ['usage_events', 'billable_user_id'],
  ['org_member_invitations', 'recipient_user_id'],
  ['user_invitation_activations', 'user_id'],
  ['exchange_connections', 'user_id'],
  ['connection_grants', 'granted_by_user_id'],
  ['principal_grants', 'principal_id'],
  // #5712: the unspent rows of both code tables are deleted before this runs (see the DELETEs in runMergeTxn), so what is left to
  // move here is a SPENT row with no sign-in; the `sign_in_id` clause stays as the guard for a lineaged row that is somehow still present.
  ['auth_codes', 'user_id', 'sign_in_id'],
  ['auth_handoff_codes', 'user_id', 'sign_in_id'],
  ['app_runs', 'user_id'],
  // #5077: the runs of the Apps a person owns copy that owner; they move with their Apps (mergeOwnerNamespacedUrns).
  ['app_runs', 'owner_user_id'],
  ['agent_schedules', 'user_id'],
  ['agent_webhooks', 'user_id'],
  ['assets', 'uploaded_by'],
  ['agents', 'editor_lock_user_id'],
  // #1591: the approval of record on the live node (no FK, so nothing
  // else would carry it). The revision-row copy is rewritten above.
  ['nodes', 'approved_by'],
  // #1705: a task's owner and assignee are authorization identities
  // (cor:agt:050:08/:09), so they follow the merged person.
  // agent_team_events' actor / acknowledger ids are deliberately NOT
  // here: the stream is append-only (a trigger refuses the UPDATE), and
  // an event is a sealed record of who acted at the time — the
  // automation_versions precedent (#1696).
  ['agent_tasks', 'owner_user_id'],
  ['tickers', 'owner_user_id'],
  ['agent_tasks', 'assignee_user_id'],
  // #1706: who last set an availability record (mutable rows, not the
  // append-only stream). An alarm's `chain` is sealed JSON on the stream,
  // like the actor ids above, and is not rewritten.
  ['worker_availability', 'set_by_user_id'],
  ['model_family_availability', 'set_by_user_id'],
  // #1332 (cor:dmo:160:01): a PERSON reporter is the user, never the key, so the survivor's retry
  // replays the report. Only the user id moves; run, worker, agent and App key ids stay.
  ['node_content_validation_reports', 'reporter_user_id'],
  // #3668 (S1a): the CURRENT person links of a grant row follow the survivor: holder, issuer, requester, and the
  // revoker and verifier of a row that ended or was signed. The row guard (prisma/grant-invariants.sql) allows exactly this move,
  // and only along the user_merges row this merge records before these rewrites. grant_events' actor ids are
  // deliberately NOT here: append-only history, sealed like agent_team_events above. A merge never moves a row's App.
  // #3997: secret_events.actor_user_id (append-only, a trigger refuses the UPDATE) and secret_versions.written_by_user_id (a version is
  // never edited in place, cor:sec:010:03) are the same sealed provenance: who stored a value is a fact of the time.
  // #6321: pii_access_records.actor_user_id is the same: append-only, and who used the data is a fact of the time.
  // #3998: secret_read_clients.issuer_user_id is likewise sealed; authorization uses the current grants.issuer_user_id.
  ['grants', 'user_id'],
  ['grants', 'issuer_user_id'],
  ['grants', 'requested_by_user_id'],
  ['grants', 'verified_by'],
  // #5014 (billing A6; plan section 13 item 14, Proposed in cor:dmo:170:08): a person's credit ledger entries follow the survivor,
  // keeping amount, kind, source, expiry and time. A ledger entry is never edited, so this is the one move the append-only trigger
  // allows on owner_user_id, and only along the user_merges row this merge records before these rewrites
  // (prisma/credit-ledger-invariants.sql). Not in AUDIT_USER_COLUMNS: it is the owner, not an audit actor.
  ['credit_ledger_entries', 'owner_user_id'],
  // #6737: the right to read a deleted App's personal-data access record follows its owner.
  ['pii_access_app_owners', 'owner_user_id'],
];

/**
 * Tables whose audit actor columns carry User.id values in normal writes.
 * All four audit actor column names are covered, including Organization's
 * creator: spec 048 retired auto-personal organizations, so that stamp is no
 * longer a personal-workspace discriminator.
 *
 * Values such as `app:<id>` / `github:<login>` are untouched because every
 * update below matches the source User.id exactly.
 */
export const AUDIT_USER_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  org_members: ['created_by', 'updated_by', 'deleted_by'],
  memories: ['created_by', 'updated_by', 'deleted_by'],
  nodes: ['created_by', 'updated_by', 'deleted_by'],
  edges: ['created_by', 'updated_by', 'deleted_by'],
  pending_edges: ['created_by', 'updated_by', 'deleted_by'],
  sessions: ['created_by', 'updated_by', 'deleted_by'],
  usage_events: ['created_by', 'updated_by', 'deleted_by'],
  agents: ['created_by', 'updated_by', 'deleted_by'],
  agent_memory_items: ['created_by', 'updated_by', 'deleted_by'],
  memory_licenses: ['created_by', 'updated_by', 'deleted_by'],
  memory_subscriptions: ['created_by', 'updated_by', 'deleted_by'],
  hadron_server: ['created_by', 'updated_by', 'deleted_by'],
  ai_service_configs: ['created_by', 'updated_by'],
  model_groups: ['created_by', 'updated_by'],
  server_log: ['created_by', 'updated_by'],
  memory_log: ['created_by', 'updated_by'],
  org_member_invitations: ['created_by', 'updated_by', 'deleted_by'],
  user_invitations: ['created_by', 'updated_by', 'deleted_by'],
  user_invitation_activations: ['created_by', 'updated_by', 'deleted_by'],
  node_revisions: ['created_by'],
  pending_setups: ['created_by'],
  exchange_connections: ['created_by', 'updated_by', 'deleted_by'],
  connection_grants: ['created_by', 'updated_by', 'deleted_by'],
  principal_grants: ['created_by', 'updated_by', 'deleted_by'],
  slack_connections: ['created_by', 'deleted_by'],
  telegram_connections: ['created_by', 'deleted_by'],
  mcp_servers: ['created_by', 'updated_by'],
  home_assistant_instances: ['created_by', 'updated_by'],
  apps: ['created_by', 'updated_by', 'deleted_by'],
  app_keys: ['created_by'],
  app_members: ['created_by', 'updated_by'],
  agent_org_grants: ['created_by', 'updated_by', 'revoked_by'],
  agent_imports: ['created_by'],
  agent_subscriptions: ['created_by', 'updated_by', 'revoked_by'],
  app_log: ['created_by', 'updated_by'],
  app_agents: ['created_by', 'updated_by'],
  memory_shares: ['created_by', 'updated_by'],
  memory_members: ['created_by', 'updated_by'],
  user_api_keys: ['created_by'],
  oauth_clients: ['created_by', 'updated_by', 'deleted_by'],
  auth_codes: ['created_by'],
  app_runs: ['created_by'],
  agent_schedules: ['created_by', 'updated_by', 'deleted_by'],
  ai_model_prices: ['created_by', 'updated_by', 'deleted_by'],
  // #5024: a cost correction's author follows a merge (its trigger allows exactly that move along a user_merges row).
  usage_cost_corrections: ['created_by'],
  credit_ledger_entries: ['created_by', 'updated_by', 'deleted_by'],
  agent_webhooks: ['created_by', 'updated_by', 'deleted_by'],
  // #1325 — the memory config tables.
  memory_configs: ['created_by', 'updated_by'],
  node_role_rules: ['created_by', 'updated_by'],
  memory_config_templates: ['created_by', 'updated_by', 'deleted_by'],
  channels: ['created_by', 'updated_by', 'deleted_by'],
  // #8885: who added a Channel member and who removed one; #9212: who paused one. The member rows themselves move in platform's
  // `usersMerged` handler.
  channel_members: ['added_by', 'removed_by', 'paused_by'],
  // #6332: who saved and last changed a chatbot value (the turn's person); the value's own person (`user_id`) is Slice B.
  chatbot_values: ['created_by', 'updated_by'],
  dashboard_widgets: ['created_by', 'updated_by'],
  organizations: ['created_by', 'updated_by', 'deleted_by'],
  register_entries: ['created_by', 'updated_by', 'deleted_by'],
  resend_senders: ['created_by', 'updated_by'],
  scopes: ['created_by', 'updated_by', 'deleted_by'],
  secrets: ['created_by', 'updated_by'],
  // #5009: the stamps follow the survivor; the rows themselves do not (mergeUsers deletes the source's).
  owner_limits: ['created_by', 'updated_by'],
  urn_aliases: ['created_by'],
  users: ['created_by', 'updated_by', 'deleted_by'],
  // #1416 (R204): `retired_by` is the retirer's exact User.id; it follows the survivor like every actor stamp.
  workers: ['created_by', 'updated_by', 'retired_by'],
  // #1705 — agent tasks. `assigned_by` is the assignment's audit actor.
  agent_tasks: ['created_by', 'updated_by', 'assigned_by'],
  // #1747 — tickers: who made, changed and deleted one; who subscribed a worker; who
  // changed wake settings; who gave and who revoked a grant, and the person behind each grant use.
  tickers: ['created_by', 'updated_by', 'deleted_by'],
  // #2024 — who declared, changed and removed an Agent ticker template.
  agent_ticker_templates: ['created_by', 'updated_by', 'deleted_by'],
  ticker_subscriptions: ['created_by', 'ended_by', 'via_grant_person_id', 'ended_via_grant_person_id'],
  // #5899 — who made and who ended a worker's own ticker opt-out.
  worker_ticker_exclusions: ['created_by', 'ended_by'],
  worker_wake_settings: ['updated_by'],
  app_grants: ['granted_by', 'revoked_by'],
  // #3668 (S1a): who ended a grant follows the survivor (the row guard allows it along the recorded merge).
  grants: ['revoked_by'],
  app_key_scopes: ['granted_by_user_id', 'revoked_by_user_id'],
  // #1706 — who last changed an App's stall windows.
  agent_task_stall_schedule: ['updated_by'],
};

/**
 * A merge that lost a race with a concurrent write and must be re-run from a
 * fresh snapshot. The ones raised here: a USER template (#1369 review, Codex P2)
 * or a dashboard preset (#809; pinned by #6799) renamed after the merge planned
 * its collision renames, so a planned name is now taken. Neither rename takes the
 * owner-row lock the merge holds, so the plan can go stale; re-planning is the
 * fix, not a stronger lock.
 */
class MergeRaceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MergeRaceError';
  }
}

/**
 * How many times the SERIALIZABLE merge is re-run (three retries, four total attempts) after a serialization abort
 * (P2034) or a {@link MergeRaceError}. The body touches only the database, so
 * a bounded re-run is safe (conventions:count-then-act-serializable-txn, as in
 * deleteUserAccount).
 */
const MERGE_RETRIES = 3;

/** A unique violation from a raw statement (Prisma wraps it as P2010 / SQLSTATE 23505). */
function isUniqueViolation(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (e.code === 'P2002') return true;
  return e.code === 'P2010' && ((e.meta as { code?: string } | undefined)?.code === '23505' || /23505/.test(e.message));
}

/**
 * An abort the merge re-runs: P2034 for the transaction, or P2010 / SQLSTATE 40001 when a raw statement (the account FOR
 * UPDATE) hits it. The second form is how a concurrent execution of the same proof loses (#1770). 40P01 (a deadlock the
 * database broke, #8420 item 4) is the same kind of loss: the merge's locks are taken in a fixed order, but a writer that
 * takes the org's rows in another order (an org's deletion against a row the lock held only shared) can still make this
 * transaction the victim. The re-run judges the starter's standing, the proof and the rows again from the start, so it can
 * only reach a refusal or a merge the lock allows; the retry budget (MERGE_RETRIES) bounds it.
 */
function isRetryableAbort(e: unknown): boolean {
  // The shared predicate judges both forms of 40P01: raw (P2010) and a typed query's PrismaClientUnknownRequestError (#5798).
  if (isDeadlock(e)) return true;
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return e.code === 'P2034' || (e.code === 'P2010' && (e.meta as { code?: string } | undefined)?.code === '40001');
}

/** The template-name grammar's length cap: a template's name is a short name (`shared/lib/shortName.ts`). */
const TEMPLATE_NAME_MAX = SHORT_NAME_MAX;

/**
 * A deterministic, grammar-valid template name not in `taken`: `<name>-merged`,
 * then `<name>-merged-2`, `-3`, … The base is trimmed so the result stays
 * within the name grammar's 64 characters; a trimmed base keeps only grammar
 * characters, so the result is always a valid name (#1325 part c, Holger's
 * collision ruling 2026-09-26).
 */
export function collisionFreeTemplateName(name: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '-merged' : `-merged-${n}`;
    const candidate = name.slice(0, TEMPLATE_NAME_MAX - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Move the source's USER-owned config templates to the target (#1325 part c).
 * Audit-stamp reassignment alone would leave them owned by a tombstone.
 *
 * Holger's collision ruling (2026-09-26): preserve both. The target's template
 * keeps its name; an incoming LIVE template whose name the target already uses
 * is renamed deterministically (`collisionFreeTemplateName`). Ids, rules and
 * copied-config provenance are untouched. Uniqueness covers live rows only, so
 * soft-deleted templates move as they are. Org/App/Server-owned templates are
 * never re-owned here — only `owner_user_id` rows move.
 *
 * Race-free under the merge transaction: both user rows are held FOR UPDATE,
 * and a template create takes its owner's row FOR SHARE first
 * (`lockLiveOwner`), so neither account can gain a template mid-merge.
 */
async function mergeUserOwnedTemplates(
  tx: Prisma.TransactionClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  const [incoming, existing] = await Promise.all([
    tx.memoryConfigTemplate.findMany({
      where: { ownerUserId: sourceUserId, deletedAt: null },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    tx.memoryConfigTemplate.findMany({ where: { ownerUserId: targetUserId, deletedAt: null }, select: { name: true } }),
  ]);
  const targetNames = new Set(existing.map((t) => t.name));
  // Every live name on EITHER side is taken, so a rename can never land on a
  // source template's own name that moves later in this loop.
  const taken = new Set([...targetNames, ...incoming.map((t) => t.name)]);
  for (const t of incoming) {
    const name = targetNames.has(t.name) ? collisionFreeTemplateName(t.name, taken) : t.name;
    taken.add(name);
    try {
      await tx.$executeRaw`UPDATE memory_config_templates
        SET owner_user_id = ${targetUserId}, name = ${name}, revision = revision + 1, updated_at = (now() AT TIME ZONE 'UTC')
        WHERE id = ${t.id}`;
    } catch (e) {
      // The plan was built from this transaction's snapshot; a unique hit
      // means a concurrent write took a planned name. Re-plan, don't fail.
      if (isUniqueViolation(e)) throw new MergeRaceError(`template name '${name}' was taken concurrently`, { cause: e });
      throw e;
    }
  }
  await tx.$executeRaw`UPDATE memory_config_templates
    SET owner_user_id = ${targetUserId}, revision = revision + 1, updated_at = (now() AT TIME ZONE 'UTC')
    WHERE owner_user_id = ${sourceUserId} AND deleted_at IS NOT NULL`;
}

/** A dashboard preset's name cap (resolvers.dashboard.ts): trimmed, 1-60 characters. */
const PRESET_NAME_MAX = 60;

/**
 * A deterministic preset name not in `taken`: `<name> (merged)`, then `<name> (merged 2)`, `(merged 3)`, ...
 * The base is cut, and its trailing spaces trimmed, so the result fits the 60-character cap (#809).
 * hrn:node:hadronmemory.com:specs:cor:api:010:02 rules only "Name (merged)". The next free numbered name and the cut
 * are built behaviour that the spec still marks as proposed, not ruled.
 */
export function collisionFreePresetName(name: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (merged)' : ` (merged ${n})`;
    let base = name.slice(0, PRESET_NAME_MAX - suffix.length);
    // The cap counts UTF-16 units (resolvers.dashboard.ts), so the cut can fall inside a surrogate pair. Keeping half
    // a pair would make every merge of these two presets fail: Prisma refuses a lone surrogate, on raw statements and
    // on ORM writes, before the value reaches Postgres.
    if (/[\uD800-\uDBFF]$/.test(base)) base = base.slice(0, -1);
    const candidate = base.trimEnd() + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Move the source's dashboard to the target (#809, cor:api:010:02). Without this the rows stay on the tombstone and
 * vanish from the survivor's `dashboardWidgets` / `dashboardWidgetPresets`. Holger ruled (question QJQ, 2026-12-15):
 * the target keeps its tile layout and the source's tiles are dropped, unless the target has none; both accounts'
 * presets are kept, and a clashing source preset is renamed "Name (merged)".
 *
 * Tiles: a target with any tiles keeps its layout and the source's tiles are deleted (a merged grid is worse
 * than either original); a target with none takes the source's with their order. Both users' layouts are locked
 * (`lockDashboardLayouts`, taken at the start of the merge) and checked fresh (`assertDashboardTilesFresh`), so a
 * concurrent save cannot leave two tiles at one position (#6799).
 * Presets: every source preset moves. One whose (type, name) the target already uses is renamed
 * `collisionFreePresetName`; every name on either side counts as taken so two renames cannot meet.
 *
 * Both user rows are held FOR UPDATE by the merge transaction, but a preset create or rename does not take
 * those locks, so the plan can go stale. A unique hit on a planned name means such a concurrent write; it
 * re-plans via MergeRaceError (the merge retry) rather than failing.
 */
async function mergeDashboard(tx: Prisma.TransactionClient, sourceUserId: string, targetUserId: string): Promise<void> {
  const targetHasTiles = (await tx.dashboardWidget.count({ where: { userId: targetUserId } })) > 0;
  if (targetHasTiles) {
    await tx.dashboardWidget.deleteMany({ where: { userId: sourceUserId } });
  } else {
    await tx.$executeRaw`UPDATE dashboard_widgets
      SET user_id = ${targetUserId}, updated_at = (now() AT TIME ZONE 'UTC')
      WHERE user_id = ${sourceUserId}`;
  }

  const [incoming, existing] = await Promise.all([
    tx.dashboardWidgetPreset.findMany({
      where: { userId: sourceUserId },
      select: { id: true, type: true, name: true },
      orderBy: [{ type: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    }),
    tx.dashboardWidgetPreset.findMany({ where: { userId: targetUserId }, select: { type: true, name: true } }),
  ]);
  const key = (type: string, name: string) => `${type}\u0000${name}`;
  const targetKeys = new Set(existing.map((p) => key(p.type, p.name)));
  const taken = new Map<string, Set<string>>();
  for (const p of [...existing, ...incoming]) {
    if (!taken.has(p.type)) taken.set(p.type, new Set());
    taken.get(p.type)!.add(p.name);
  }
  for (const p of incoming) {
    const takenOfType = taken.get(p.type)!;
    const name = targetKeys.has(key(p.type, p.name)) ? collisionFreePresetName(p.name, takenOfType) : p.name;
    takenOfType.add(name);
    try {
      await tx.$executeRaw`UPDATE dashboard_widget_presets
        SET user_id = ${targetUserId}, name = ${name}, updated_at = (now() AT TIME ZONE 'UTC')
        WHERE id = ${p.id}`;
    } catch (e) {
      if (isUniqueViolation(e)) throw new MergeRaceError(`dashboard preset name '${name}' was taken concurrently`, { cause: e });
      throw e;
    }
  }
}

/**
 * #6799: the merge waits for both users' layout locks after its SERIALIZABLE snapshot was taken. A wait does not
 * refresh that snapshot, so a tile save that committed during it is invisible to the merge, which would
 * count the target as empty and move the source's tiles onto positions the saved ones hold. Compare both users' tile
 * ids on the transaction and on a second connection; any difference re-runs the merge from a fresh snapshot. The
 * locks are held, so no save can commit between this read and {@link mergeDashboard}.
 */
async function assertDashboardTilesFresh(
  tx: Prisma.TransactionClient,
  db: PrismaClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  const read = async (client: Pick<PrismaClient, 'dashboardWidget'>) =>
    (await client.dashboardWidget.findMany({
      where: { userId: { in: [sourceUserId, targetUserId] } }, select: { id: true }, orderBy: { id: 'asc' },
    })).map((w) => w.id).join(',');
  if ((await read(tx)) !== (await read(db))) throw new AuthoritySnapshotStale();
}

export interface MergeUsersArgs {
  consentProof?: string;
  sourceUserId: string;
  targetUserId: string;
  actorUserId?: string | null;
}

/**
 * Fold one User into another, with the target surviving.
 *
 * Collision rule: target wins non-combinable values. Source-only scalar
 * identities fill empty target fields; roles and ordered access grants keep
 * the strongest live entitlement so merging cannot leave an organization or
 * group memory ownerless. Source-only relationships move. The source is
 * soft-deleted after all references have moved; login-identity fields are
 * cleared so their unique values can belong to the target.
 */
export async function mergeUsers(
  db: PrismaClient,
  { sourceUserId, targetUserId, actorUserId, consentProof }: MergeUsersArgs,
): Promise<User> {
  // The sole production caller (the mergeUsers resolver) never reaches here with
  // source === target: it refuses any pair outside the consent proof with
  // MERGE_CONSENT_REQUIRED (#8392), and no proof names one account twice
  // (beginUserMergeConsent refuses that). This operation is exported, so this is
  // the same-user guard of its own: a direct or future caller can't clear every
  // unique field and then tombstone a single account by merging it into itself.
  if (sourceUserId === targetUserId) {
    throw new Error('mergeUsers: source and target must be different users');
  }
  let hadRetryableAbort = false;
  for (let attempt = 1; ; attempt++) {
    try {
      const limitChanges: OwnerLimitChange[] = [];
      const merged = await runMergeTxn(db, { sourceUserId, targetUserId, actorUserId, consentProof }, limitChanges);
      logOwnerLimitChanges(actorUserId ?? null, limitChanges);
      return merged;
    } catch (e) {
      const retryable = isRetryableAbort(e);
      hadRetryableAbort ||= retryable;
      if ((e instanceof MergeRaceError || e instanceof AuthoritySnapshotStale || retryable) && attempt <= MERGE_RETRIES) {
        await waitForSerializationRetry(attempt);
        continue;
      }
      // #1770 (cor:api:010:02): after losing a race, if the winner was a merge
      // of this very proof, say so with a typed refusal; never surface the raw
      // 40001 or the tombstoned source the re-run meets.
      if (hadRetryableAbort && consentProof && await mergeConsentAlreadyApplied(db, consentProof, sourceUserId, targetUserId, actorUserId))
        throw new GraphQLError('This merge was already applied by a concurrent request.',
          { extensions: { code: 'MERGE_ALREADY_APPLIED' } });
      throw e;
    }
  }
}

/**
 * #1706 (Diego's P2 on #1720): refuse a merge while either account is named in
 * the owner chain of an UNACKNOWLEDGED agent-task alarm.
 *
 * An alarm's `chain` is sealed when it is raised. The event is append-only
 * (prisma/agent-task-invariants.sql), so a merge cannot rewrite it. Yet the
 * chain is authorization state: `acknowledgeAlarm` admits only a party named
 * in it. Merging S into T would leave T unable to acknowledge an alarm only S
 * could, and S could no longer sign in, so nobody could stop its escalation.
 * Merge-aware identity (#1715, `user_merges`) so far covers decisions only, so
 * such a merge is still refused; `acknowledgeAlarm` could follow the chain the
 * same way (src/lib/userMerges.ts `identitiesOf`). An ACKNOWLEDGED alarm strands
 * nothing, because the acknowledgement is its one remaining act, so it does
 * not block.
 *
 * The refusal carries a COUNT only. The merging admin may not be able to read
 * the Apps those alarms belong to, so no task, App or event id is disclosed.
 *
 * RACE. The stall evaluator raises an alarm in a SERIALIZABLE transaction
 * (src/lib/agentTasks/stall.ts `raiseStallAlarm`) that reads the owner rows of
 * the chain. This guard reads `agent_team_events`, and the merge later writes
 * those owner rows. An alarm raised concurrently with a merge therefore forms
 * a read-write cycle that Postgres aborts on one side. A raise that loses
 * retries on the evaluator's next pass, and sees the merged owner. A merge
 * that loses retries (P2034) and meets the new alarm here.
 */
async function refuseUsersInOpenAlarmChains(
  tx: Prisma.TransactionClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  // #6915: the predicate is shared with the preview's count (lib/userMergeEffects.ts).
  const count = await openAlarmChainCount(tx, sourceUserId, targetUserId);
  if (count > 0) {
    throw new GraphQLError(
      `mergeUsers is refused: these accounts own ${count} unacknowledged agent-task alarm${count === 1 ? '' : 's'}, ` +
        'whose owner chains cannot follow a merge yet. Acknowledge them first, then merge.',
      { extensions: { code: 'MERGE_USER_IN_OPEN_ALARMS', alarmCount: count } },
    );
  }
}

/**
 * #1416: a SERIALIZABLE merge keeps the snapshot it took before it waited on
 * the source's authority anchor (findings:serializable-advisory-wait-keeps-old-snapshot).
 * A start, stop or retirement that committed during that wait left impersonation
 * or worker rows the merge's UPDATEs cannot see. Compare the source's actor-row
 * set on the transaction and on a second connection (READ COMMITTED, sees the
 * commit); any difference re-runs the whole merge from a fresh snapshot, inside
 * {@link MERGE_RETRIES}. The source's anchor is held, so no participating writer
 * can commit between this read and the rewrites below.
 */
async function assertSourceActorRowsFresh(
  tx: Prisma.TransactionClient,
  db: PrismaClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  const rows = Prisma.sql`
    SELECT row_key FROM (
      SELECT 'imp:' || id || ':' || coalesce(ended_at::text, '') || ':' || coalesce(ended_by, '') AS row_key
        FROM impersonation_sessions
        WHERE admin_user_id = ${sourceUserId} OR target_user_id = ${sourceUserId} OR ended_by = ${sourceUserId}
      UNION ALL
      SELECT 'worker:' || id || ':' || coalesce(retired_at::text, '') FROM workers WHERE retired_by = ${sourceUserId}
      UNION ALL
      -- #3690 PR 2 (the section 10 carry of #3792): a create that committed while this merge waited at the source's anchor left a
      -- grant row naming the source that this snapshot cannot see, and the rewrite below would skip it.
      SELECT 'grant:' || id FROM grants
        WHERE user_id = ${sourceUserId} OR issuer_user_id = ${sourceUserId} OR requested_by_user_id = ${sourceUserId}
           OR verified_by = ${sourceUserId} OR revoked_by = ${sourceUserId}
      UNION ALL
      -- #5538: issuance can commit while the merge waits for the source anchor;
      -- retry if its serializable snapshot cannot see a key that must be revoked.
      SELECT 'key:' || id || ':' || coalesce(revoked_at::text, '') FROM user_api_keys WHERE user_id = ${sourceUserId}
      UNION ALL
      -- #5712: the same for a code issued or redeemed while the merge waited (the DELETE below must see every unspent one).
      SELECT 'code:' || id || ':' || coalesce(redeemed_at::text, '') FROM auth_codes WHERE user_id = ${sourceUserId}
      UNION ALL
      SELECT 'handoff:' || id || ':' || coalesce(redeemed_at::text, '') FROM auth_handoff_codes WHERE user_id = ${sourceUserId}
      UNION ALL
      -- #6332 Slice B: a chatbot value about EITHER account written while the merge waited. A missed source value would keep
      -- naming the merged account, and a missed target value in the same place would break the move on the unique index.
      SELECT 'chatbot:' || id || ':' || updated_at::text FROM chatbot_values WHERE user_id IN (${sourceUserId}, ${targetUserId})
    ) AS source_actor_rows ORDER BY row_key`;
  const snapshot = await tx.$queryRaw<Array<{ row_key: string }>>(rows);
  const fresh = await db.$queryRaw<Array<{ row_key: string }>>(rows);
  if (snapshot.length !== fresh.length || snapshot.some((row, i) => row.row_key !== fresh[i].row_key)) {
    throw new AuthoritySnapshotStale();
  }
}

/** The single SERIALIZABLE merge transaction {@link mergeUsers} retries. */
async function runMergeTxn(
  db: PrismaClient,
  { sourceUserId, targetUserId, actorUserId, consentProof }: MergeUsersArgs,
  limitChanges: OwnerLimitChange[],
): Promise<User> {
  return db.$transaction(async (tx) => {
    // Serialize two merges involving either account. Ref resolution happens
    // in the GraphQL layer, but the rows are rechecked after the lock so a
    // concurrent soft-delete cannot be merged through. Parameterized template
    // (not $queryRawUnsafe) so the ids are bound, never interpolated.
    // #1631 PR3: the source's authority anchor (anchors before row locks, as deleteUserAccount takes them), so a
    // passkey registration can't race the live-passkey refusal below.
    // #9145: the target's anchor too, so a connection or a sign-in removal on the target (they hold its anchor, then
    // its row) is either done before the merge locks any row or waits for the merge whole. With the source's alone, a
    // connection that also locks the source row (a GitHub login taken over) could hold the target row while the merge
    // held the source row: a deadlock.
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: sourceUserId }, { kind: 'user', id: targetUserId }], 'exclusive');
    // #6799: both dashboard layouts, before the user rows (a tile save takes this lock, then the user row).
    await lockDashboardLayouts(tx, [sourceUserId, targetUserId]);
    await tx.$queryRaw`SELECT id FROM users WHERE id IN (${sourceUserId}, ${targetUserId}, ${actorUserId ?? ''}) ORDER BY id FOR UPDATE`;
    const [source, target] = await Promise.all([
      tx.user.findUnique({ where: { id: sourceUserId } }),
      tx.user.findUnique({ where: { id: targetUserId } }),
    ]);
    if (!source || source.deletedAt) throw new Error('Source user not found');
    if (!target || target.deletedAt) throw new Error('Target user not found');
    // Execution authority is independent of whether global roles transfer. amalit-server#8145 (cor:api:010:02; QYI A):
    // only whoever started the merge executes it; the proof binds its requester (consumeUserMergeConsent below), and
    // the starter must still have the standing that let it start (a holder, a platform admin, or an org admin of an
    // org both accounts are live members of), judged here under the account locks. #8395 (option A): an org-support
    // starter's org and membership rows are locked too, so that standing holds until the merge commits.
    const actorRow = actorUserId ? await tx.user.findUnique({ where: { id: actorUserId } }) : null;
    if (!actorRow || actorRow.deletedAt || !(await mayStartUserMerge(tx, actorRow, sourceUserId, targetUserId, { lock: true })))
      throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
    // A passkey's owner never changes (cor:aut:040:05), so a merge can't carry one. While the source holds a live
    // (unrevoked) passkey the merge is refused; the user revokes them first (Holger, 2026-10-21, team chat #29507).
    const livePasskeys = await tx.passkeyCredential.count({ where: livePasskeysFilter(sourceUserId) });
    if (livePasskeys > 0) {
      throw new GraphQLError('The source account still holds a passkey. Revoke its passkeys before merging.',
        { extensions: { code: 'MERGE_SOURCE_HAS_PASSKEYS', passkeyCount: livePasskeys } });
    }
    // #8923 (cor:api:010:02; QAMJ, QAMK): an account that was ever connected to another server is never merged away.
    // Judged under the account locks, before the consent is consumed, so a refusal spends no approval.
    if (source.identityId && !(await authNeeds.use('registrySourceUnlinked')(tx, sourceUserId, source.identityId, db))) {
      throw new GraphQLError(MERGE_SOURCE_LINKED_MESSAGE,
        { extensions: { code: 'MERGE_SOURCE_LINKED' } });
    }
    // amalit-server#8929 (cor:api:010:02, Decided): a suspended account is not merged, on a server whose policy is `block`. Judged on the two rows held
    // FOR UPDATE above, so a suspension that arrives between the approval and now refuses the merge; before the consent is consumed, so a
    // refusal spends no approval (it rolls the whole transaction back in any case).
    if (mergeBlockedBySuspension(source, target)) {
      throw new GraphQLError('An account the registry suspended cannot be merged.', { extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
    }
    await assertSourceActorRowsFresh(tx, db, sourceUserId, targetUserId);
    await assertOwnerLimitSnapshotFresh(tx, db, [{ userId: sourceUserId }]);
    await assertDashboardTilesFresh(tx, db, sourceUserId, targetUserId);
    const consent = await consumeUserMergeConsent(tx, consentProof, sourceUserId, targetUserId, actorUserId);
    // #9068 (cor:api:010:02, Decided): each approval judged again against its account as it is now,
    // on the rows held FOR UPDATE above. A refusal rolls the whole transaction back, the spent proof included, so
    // nothing moves and the account approves again.
    if (!(await mergeApprovalsStillEnough(tx, source, target, consent.consentReceipt))) throw strongSignInRequired();
    await refuseUsersInOpenAlarmChains(tx, sourceUserId, targetUserId);

    const plan = planUserMerge(source, target);
    const actor = actorUserId === sourceUserId ? targetUserId : (actorUserId ?? null);

    // #8923: the source's registry rows go and nothing of them moves to the target. Before its principal is released.
    await authNeeds.use('erasePersonRegistryRows')(tx, sourceUserId, source.principalId, source.identityId);

    // Release source-held unique values before assigning any of them to the
    // target. The source remains present as a tombstone after the transaction.
    // handle is NOT NULL (spec 047), so instead of nulling it we give the
    // tombstone a fresh random handle — that RELEASES the original value (so the
    // target can adopt it below) while satisfying the constraint.
    await tx.user.update({
      where: { id: sourceUserId },
      data: {
        handle: `merged-${randomBytes(8).toString('hex')}`,
        githubId: null,
        githubUsername: null,
        googleId: null,
        appleId: null,
        email: null,
        identityId: null,
        registrySuspendedAt: null,
        localSuspendedAt: null,
        emailCodeVerifiedAt: null,
        externalAppId: null,
        externalId: null,
        linkedAt: null,
      },
    });

    // #708: the source's handle was just replaced by a random placeholder, so its original name is dead.
    // Tombstone the #692 pool principal (name reserved forever; the user→principal link stays).
    if (source.principalId) await releasePrincipal(tx, source.principalId);

    await tx.user.update({
      where: { id: targetUserId },
      data: {
        ...plan.targetData,
        // #5098 (Holger, 2026-11-24, cor:api:010:02): the target's platform roles stay as they are, so a
        // merge never grants a platform role; the source's roles drop with the tombstone. `roles` is
        // deliberately absent from this update.
        updatedBy: actor,
      },
    });

    // amalit-server#9061: a sign-in the target takes over came through this merge; the source keeps no record.
    // It may also fill the target's identityProvider, which must not make the target's own unrecorded sign-in strong.
    if (target.identityProvider == null && source.identityProvider != null) {
      await recordUndatedAsMerged(tx, targetUserId, connectedSignIns(target));
    }
    for (const provider of connectedSignIns(source)) {
      if (!connectedSignIns(target).includes(provider)) await recordSignIn(tx, { userId: targetUserId, provider, via: 'merge' });
    }
    await forgetSignIns(tx, sourceUserId);

    // Re-own the source's spec-047 owner-namespaced App / Agent / Memory rows
    // onto the target: move `owner_user_id`, re-root each `@source:slug` URN to
    // `@target:slug`, and re-mint (author-derived) any slug that would collide
    // with a live target resource (#695). Runs here — after the target's handle
    // is final and the source's is released — so the re-root lands on the
    // surviving handle. `source.handle` is the ORIGINAL (author root for the
    // re-mint disambiguator); `target.handle` is NOT NULL (spec 047).
    await runUsersMerged(tx, {
      sourceUserId,
      targetUserId,
      targetHandle: target.handle ?? source.handle,
      sourceHandle: source.handle,
    });

    await mergeUserOwnedTemplates(tx, sourceUserId, targetUserId);
    await mergeDashboard(tx, sourceUserId, targetUserId);

    // #1416 (R204, cor:api:010:02). Impersonation by or of the source ends here, then the exact source id in
    // the participant and ender columns follows the survivor. Order matters: a live row is ended BEFORE its
    // participant is rewritten, so no credential minted for the source ever matches a row naming the survivor.
    // The decision time is read now, after every wait above, because CURRENT_TIMESTAMP is the transaction's
    // start: a session that expired while the merge waited is expired-unstamped history, not live. A system
    // end leaves ended_by NULL (the encoding of markImpersonationRevoked); an ended row keeps its ended_at.
    // Naive UTC text, like the columns it is compared with: a Date or timestamptz would be read in the session zone.
    const [{ decided_at: decidedAt }] = await tx.$queryRaw<Array<{ decided_at: string }>>`
      SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS decided_at`;
    await tx.$executeRaw`UPDATE impersonation_sessions SET ended_at = ${decidedAt}::timestamp
      WHERE ended_at IS NULL AND expires_at > ${decidedAt}::timestamp
        AND (admin_user_id = ${sourceUserId} OR target_user_id = ${sourceUserId})`;
    await tx.$executeRaw`UPDATE impersonation_sessions SET
        admin_user_id = CASE WHEN admin_user_id = ${sourceUserId} THEN ${targetUserId} ELSE admin_user_id END,
        target_user_id = CASE WHEN target_user_id = ${sourceUserId} THEN ${targetUserId} ELSE target_user_id END,
        ended_by = CASE WHEN ended_by = ${sourceUserId} THEN ${targetUserId} ELSE ended_by END
      WHERE admin_user_id = ${sourceUserId} OR target_user_id = ${sourceUserId} OR ended_by = ${sourceUserId}`;

    // Fixed-identifier statements use parameterized tagged `$executeRaw`
    // (review:raw-sql-mutations): the two user ids interpolate as BOUND params,
    // and every table/column name is a literal in the template — never
    // interpolated. The two identifier-driven loops at the end can't use this
    // form (Postgres binds values, not identifiers) and stay `$executeRawUnsafe`
    // with a documented safety argument (#665).

    // Composite-key / unique relationships: combine ordered entitlements,
    // remove the source collision, then retarget source-only rows. A revoked
    // OrgMember contributes no role/canInvite authority. LEAST is strongest
    // for Role (OWNER is declared first in the Postgres enum).
    await tx.$executeRaw`UPDATE org_members t SET
        role = CASE
          WHEN s.deleted_at IS NOT NULL THEN t.role
          WHEN t.deleted_at IS NOT NULL THEN s.role
          ELSE LEAST(t.role, s.role)
        END,
        can_invite = CASE
          WHEN s.deleted_at IS NOT NULL THEN t.can_invite
          WHEN t.deleted_at IS NOT NULL THEN s.can_invite
          ELSE t.can_invite OR s.can_invite
        END,
        deleted_at = CASE
          WHEN t.deleted_at IS NULL OR s.deleted_at IS NULL THEN NULL
          ELSE t.deleted_at
        END,
        deleted_by = CASE
          WHEN t.deleted_at IS NULL OR s.deleted_at IS NULL THEN NULL
          ELSE t.deleted_by
        END,
        updated_at = (now() AT TIME ZONE 'UTC')
      FROM org_members s
      WHERE t.user_id = ${targetUserId} AND s.user_id = ${sourceUserId}
        AND t.organization_id = s.organization_id`;
    await tx.$executeRaw`DELETE FROM org_members s USING org_members t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId}
        AND s.organization_id = t.organization_id`;
    await tx.$executeRaw`UPDATE org_members SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;

    // #5074: the merged-away person's own daily counters are not carried over (the survivor's stay). Their Apps, and so
    // their `app` rows, move by App id. The table has no foreign key, so nothing cascades.
    await tx.quotaCounter.deleteMany({ where: { scopeKind: 'user', scopeId: sourceUserId } });

    await tx.$executeRaw`DELETE FROM app_members s USING app_members t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId} AND s.app_id = t.app_id`;
    await tx.$executeRaw`UPDATE app_members SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;
    // #6321: a named security reviewer is the same person after the merge; eligibility is judged again at every read.
    await tx.$executeRaw`DELETE FROM app_security_reviewers s USING app_security_reviewers t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId} AND s.app_id = t.app_id`;
    await tx.$executeRaw`UPDATE app_security_reviewers SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;
    // #5185: the links the merged-away person made. A link both accounts hold is the survivor's; the rest move to the survivor.
    await tx.$executeRaw`DELETE FROM app_memory_links s USING app_memory_links t
      WHERE s.attached_by = ${sourceUserId} AND t.attached_by = ${targetUserId}
        AND s.app_id = t.app_id AND s.memory_id = t.memory_id`;
    await tx.$executeRaw`UPDATE app_memory_links SET attached_by = ${targetUserId} WHERE attached_by = ${sourceUserId}`;

    // Preserve the union's strongest live subscription. When both are active,
    // keep the earlier activation and broader expiry (NULL = perpetual).
    await tx.$executeRaw`UPDATE agent_subscriptions t SET
        activated_at = CASE
          WHEN t.activated_at IS NOT NULL AND t.revoked_at IS NULL
            AND (t.expires_at IS NULL OR t.expires_at > now())
            AND s.activated_at IS NOT NULL AND s.revoked_at IS NULL
            AND (s.expires_at IS NULL OR s.expires_at > now())
            THEN LEAST(t.activated_at, s.activated_at)
          WHEN s.activated_at IS NOT NULL AND s.revoked_at IS NULL
            AND (s.expires_at IS NULL OR s.expires_at > now())
            THEN s.activated_at
          ELSE t.activated_at
        END,
        expires_at = CASE
          WHEN t.activated_at IS NOT NULL AND t.revoked_at IS NULL
            AND (t.expires_at IS NULL OR t.expires_at > now())
            AND s.activated_at IS NOT NULL AND s.revoked_at IS NULL
            AND (s.expires_at IS NULL OR s.expires_at > now())
            THEN CASE
              WHEN t.expires_at IS NULL OR s.expires_at IS NULL THEN NULL
              ELSE GREATEST(t.expires_at, s.expires_at)
            END
          WHEN s.activated_at IS NOT NULL AND s.revoked_at IS NULL
            AND (s.expires_at IS NULL OR s.expires_at > now())
            THEN s.expires_at
          ELSE t.expires_at
        END,
        revoked_at = CASE
          WHEN (t.activated_at IS NOT NULL AND t.revoked_at IS NULL
              AND (t.expires_at IS NULL OR t.expires_at > now()))
            OR (s.activated_at IS NOT NULL AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now()))
            THEN NULL
          ELSE t.revoked_at
        END,
        revoked_by = CASE
          WHEN (t.activated_at IS NOT NULL AND t.revoked_at IS NULL
              AND (t.expires_at IS NULL OR t.expires_at > now()))
            OR (s.activated_at IS NOT NULL AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now()))
            THEN NULL
          ELSE t.revoked_by
        END,
        updated_at = now()
      FROM agent_subscriptions s
      WHERE t.user_id = ${targetUserId} AND s.user_id = ${sourceUserId} AND t.agent_id = s.agent_id`;
    await tx.$executeRaw`DELETE FROM agent_subscriptions s USING agent_subscriptions t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId} AND s.agent_id = t.agent_id`;
    await tx.$executeRaw`UPDATE agent_subscriptions SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;

    // MemoryMemberRole is declared reader < writer < owner, so GREATEST
    // preserves owner and therefore the last-owner invariant.
    await tx.$executeRaw`UPDATE memory_members t SET
        role = GREATEST(t.role, s.role), updated_at = (now() AT TIME ZONE 'UTC')
      FROM memory_members s
      WHERE t.user_id = ${targetUserId} AND s.user_id = ${sourceUserId} AND t.memory_id = s.memory_id`;
    await tx.$executeRaw`DELETE FROM memory_members s USING memory_members t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId} AND s.memory_id = t.memory_id`;
    await tx.$executeRaw`UPDATE memory_members SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;

    // #6561: one whole share survives, its role and end time together, never a mix (an implementation choice; cor:dmo:060:08
    // is silent on a merge). Only one live: that one. Both live: the longer-lasting (no end lasts longest); equal ends keep
    // the stronger role. Neither live: the target's row, as it is. "Live" is one reading of the database clock (naive UTC,
    // the share doors' clock) for the whole merge of shares. The source row wins only when it replaces the target's.
    // #6919: read as TEXT, like `decidedAt` above. A `Date` bound back with `::timestamp` is converted to the session's zone,
    // which shifts the clock by the zone's offset and misjudges which share is live.
    const [{ now: shareNow }] = await tx.$queryRaw<Array<{ now: string }>>`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS now`;
    await tx.$executeRaw`UPDATE memory_shares t SET
        role = s.role, ends_at = s.ends_at, updated_at = (now() AT TIME ZONE 'UTC')
      FROM memory_shares s
      WHERE t.grantee_id = ${targetUserId} AND s.grantee_id = ${sourceUserId} AND t.memory_id = s.memory_id
        AND (s.ends_at IS NULL OR s.ends_at > ${shareNow}::timestamp)
        AND (
          (t.ends_at IS NOT NULL AND t.ends_at <= ${shareNow}::timestamp)
          OR (s.ends_at IS NULL AND t.ends_at IS NOT NULL)
          OR (s.ends_at IS NOT NULL AND t.ends_at IS NOT NULL AND s.ends_at > t.ends_at)
          OR (s.ends_at IS NOT DISTINCT FROM t.ends_at AND s.role > t.role)
        )`;
    await tx.$executeRaw`DELETE FROM memory_shares s USING memory_shares t
      WHERE s.grantee_id = ${sourceUserId} AND t.grantee_id = ${targetUserId} AND s.memory_id = t.memory_id`;
    await tx.$executeRaw`UPDATE memory_shares SET grantee_id = ${targetUserId} WHERE grantee_id = ${sourceUserId}`;
    await tx.$executeRaw`UPDATE memory_shares SET grantor_id = ${targetUserId} WHERE grantor_id = ${sourceUserId}`;
    // A share can become self-directed when either its owner or grantee moves.
    await tx.$executeRaw`DELETE FROM memory_shares WHERE grantee_id = ${targetUserId} AND grantor_id = ${targetUserId}`;

    // #8086 LOCK ORDER: the source's sign-ins and keys are written BEFORE its workers, the order the worker session credential's
    // in-transaction re-check locks in (sign-in, key, worker, session, credential). The reverse order deadlocks (40P01) against a
    // credential write that holds the sign-in or key and waits for the worker. Keep this block above the workers update; the order is
    // pinned by platform/test/mergeUsersLockOrder8086.test.ts. It is defence in depth for the one door that reaches the re-check
    // (withAuthorizedTx, authorizedTx.ts): that door takes the holder's user anchor shared before any row lock, and this merge holds
    // the source's anchor exclusive, so a credential held by the source cannot interleave with it. The order is what would guard a
    // door that takes the sign-in or key without that anchor.

    // #1897 (Bindi P2-1, #2116): what descends from a sign-in is bound to the
    // sign-in's own user by composite FKs, and a sign-in's owner never changes,
    // so a lineage key or code cannot follow the merge. The source's sign-ins
    // end and its unspent lineage codes are dropped. All API keys stay on the
    // source, and every live one is revoked (#5538; cor:api:010:02), regardless
    // of lineage or the two accounts' roles.
    // #6915: these predicates are shared with the preview's counts (lib/userMergeEffects.ts).
    await tx.$executeRaw`UPDATE sign_ins SET ended_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), end_reason = 'user-merged'
      WHERE ${openSignInsWhere(sourceUserId)}`;
    await tx.$executeRaw`UPDATE user_api_keys SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE ${liveApiKeysWhere(sourceUserId)}`;

    // #1050 — worker HOLDS move to the surviving account. Unlike most rows
    // here there is no uniqueness to collide on (one user may hold many names),
    // so this is a plain retarget with no pre-delete pass.
    //
    // It has to be explicit for the same reason the deletion path does: the
    // source User is SOFT-deleted, so `held_by_user_id`'s ON DELETE SET NULL
    // never fires. Left out, the surviving account would be refused
    // WORKER_HELD on names held by what is, by construction, the same person
    // (PR #1052 review, Codex P1).
    await tx.$executeRaw`UPDATE workers SET held_by_user_id = ${targetUserId} WHERE held_by_user_id = ${sourceUserId}`;
    // hadron-internal#290: the record of who force-released a name moves with the account, like the hold.
    await tx.$executeRaw`UPDATE workers SET released_by_user_id = ${targetUserId} WHERE released_by_user_id = ${sourceUserId}`;

    await tx.$executeRaw`DELETE FROM pending_setups s USING pending_setups t
      WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId}`;
    await tx.$executeRaw`UPDATE pending_setups SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;

    await tx.$executeRaw`UPDATE user_invitations SET
      sender_user_id = CASE WHEN sender_user_id = ${sourceUserId} THEN ${targetUserId} ELSE sender_user_id END,
      new_user_id = CASE WHEN new_user_id = ${sourceUserId} THEN ${targetUserId} ELSE new_user_id END
      WHERE sender_user_id = ${sourceUserId} OR new_user_id = ${sourceUserId}`;
    await tx.$executeRaw`UPDATE node_revisions SET
      edited_by = CASE WHEN edited_by = ${sourceUserId} THEN ${targetUserId} ELSE edited_by END,
      approved_by = CASE WHEN approved_by = ${sourceUserId} THEN ${targetUserId} ELSE approved_by END,
      authored_by_human = CASE WHEN authored_by_human = ${sourceUserId} THEN ${targetUserId} ELSE authored_by_human END
      WHERE edited_by = ${sourceUserId} OR approved_by = ${sourceUserId} OR authored_by_human = ${sourceUserId}`;

    // The remaining two rewrites interpolate table/column IDENTIFIERS, which a
    // tagged template cannot bind (Postgres parameters are values, not
    // identifiers). They stay `$executeRawUnsafe`, and it is safe: every
    // identifier comes from a compile-time-constant allowlist in THIS file
    // (`DIRECT_USER_REFERENCES` / `AUDIT_USER_COLUMNS`) — never user input — while the
    // two user ids are still passed as bound parameters ($1 = target, $2 =
    // source), not interpolated. See #665.
    const runWithIds = (sql: string) => tx.$executeRawUnsafe(sql, targetUserId, sourceUserId);

    // #5712 (cor:api:010:02, ruling A extended): an unspent code is a key (or a login) not yet issued, so it is deleted whether or
    // not it descends from a sign-in; redeemed after the merge it would mint on the target from the source's consent. A SPENT
    // code with no sign-in keeps moving with the rest of DIRECT_USER_REFERENCES (its row is a record, not a credential).
    // Lock order: the source anchor (exclusive), the users rows, then these code rows. A redeemer takes the anchor SHARED and
    // then its code row, so it either finished before this merge (its key is revoked above) or finds no code after it.
    await tx.$executeRaw`DELETE FROM auth_codes WHERE ${droppedCodesWhere(sourceUserId)}`;
    await tx.$executeRaw`DELETE FROM auth_handoff_codes WHERE ${droppedCodesWhere(sourceUserId)}`;

    // #1336 (§10 P2-1/P2-2): a HUMAN authorship stamp names a person (no FK), so
    // it follows the survivor. `authored_by_human` is part of the node's state
    // fingerprint, so the rewrite carries the sanctioned 'refresh' marker: left
    // out, the next read sees drift and the reconcile clears the stamp. rev_seq
    // does not move. The revision-row copy is rewritten with the other
    // node_revisions actor columns above.
    // The marker is conditional (§10 P2-3): a node with unreconciled drift keeps
    // its stored hash, so the next read still reconciles it instead of the merge
    // laundering a tampered body into a clean one.
    await tx.$executeRaw`UPDATE nodes SET authored_by_human = ${targetUserId},
      revision_content_hash = CASE WHEN revision_content_hash = hadron_node_revision_state_hash(nodes)
        THEN 'refresh' ELSE revision_content_hash END
      WHERE authored_by_human = ${sourceUserId}`;

    // #1715: the merge itself, for the records a merge may not rewrite. A
    // decision's asker and deciders and a log's deciders sit inside its
    // authenticated payload, so they keep the source's id, and readers follow
    // it here to the target (src/lib/userMerges.ts). Keyed on the source, so a
    // second merge of the same account can't record a second target.
    // #1332: written BEFORE the reassignments below, because the content-validation report
    // trigger admits a reporter_user_id change only along a merge recorded here.
    // #5212 (cor:api:010:02): the record is written by the owner-owned function hadron_record_user_merge, the one writer, which checks
    // that this transaction consumed the consent for exactly this pair and retires the source (deleted_at, deleted_by) itself.
    await tx.$queryRaw`SELECT public.hadron_record_user_merge(${sourceUserId}, ${targetUserId}, ${actor}, ${consent.consentHash},
      ${JSON.stringify(consent.consentReceipt)}::jsonb)`;

    // #5009: the survivor's owner limits stay and the source's are deleted (never re-owned: one row per owner and key).
    limitChanges.push(...(await deleteOwnerLimits(tx, { userId: sourceUserId }, 'account-merge')));

    // #5607: the source's FOLDED reads. Reads older than 90 days are folded out of usage_events, but the source's
    // per-user 15-minute cells still count them, and no row is left for the usage_events reassignment below to net.
    // So, BEFORE that reassignment, each source cell before the fold boundary gives the target what the rows cannot
    // carry: the cell's reads minus a recount of the source's live reads in it. The reassignment then nets the live
    // rows as before, the source's cells reach zero and are dropped (usage_activity_cells_drop_zero), and the
    // target's history equals the sum of both. Writes are never folded, so only reads move here.
    await moveFoldedUserReads(tx, sourceUserId, targetUserId);

    // Non-conflicting ownership, attribution, credential, and history links.
    // An optional third element names a lineage column: rows that carry one stay
    // put (see the #1897 note above).
    for (const [table, column, lineage] of DIRECT_USER_REFERENCES) {
      const unlineaged = lineage ? ` AND "${lineage}" IS NULL` : '';
      await runWithIds(`UPDATE "${table}" SET "${column}" = $1 WHERE "${column}" = $2${unlineaged}`);
    }

    // Audit actor ids are identity references in several authorization and
    // creator-only paths (not merely display history), so the merged identity
    // must follow them as well.
    for (const [table, columns] of Object.entries(AUDIT_USER_COLUMNS)) {
      const assignments = columns
        .map((column) => `"${column}" = CASE WHEN "${column}" = $2 THEN $1 ELSE "${column}" END`)
        .join(', ');
      const predicate = columns.map((column) => `"${column}" = $2`).join(' OR ');
      await runWithIds(`UPDATE "${table}" SET ${assignments} WHERE ${predicate}`);
    }

    // The source was retired by hadron_record_user_merge above (#5212), before the transfers.

    return tx.user.findUniqueOrThrow({ where: { id: targetUserId } });
  }, {
    timeout: 60_000,
    maxWait: 15_000,
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  });
}

/**
 * #5607: move a merged account's folded reads from its per-user rollup cells to the survivor's (see the call in
 * mergeUsers). Only cells before `usage_read_fold_state.folded_before` can hold folded reads; nothing moves while
 * nothing is folded. Must run before usage_events.user_id is reassigned, because the remainder is computed against the
 * source's live rows. The two upserts write in key order, one statement each; the target's row first.
 */
export async function moveFoldedUserReads(tx: Prisma.TransactionClient, sourceUserId: string, targetUserId: string): Promise<void> {
  await tx.$executeRaw`
    WITH boundary AS (SELECT folded_before FROM usage_read_fold_state WHERE id = 1 AND folded_before IS NOT NULL),
    remainder AS (
      SELECT c.cell, c.reads - COALESCE((
        SELECT count(*) FROM usage_events e
        WHERE e.user_id = ${sourceUserId} AND e.type = 'read' AND e.deleted_at IS NULL
          AND e.created_at >= c.cell AND e.created_at < c.cell + interval '15 minutes'
      ), 0) AS reads
      FROM usage_activity_cells c, boundary b
      WHERE c.scope_kind = 'user' AND c.scope_id = ${sourceUserId} AND c.cell < b.folded_before
    ), moved AS (
      INSERT INTO usage_activity_cells (scope_kind, scope_id, cell, reads, writes)
      SELECT 'user', ${targetUserId}, r.cell, r.reads, 0 FROM remainder r WHERE r.reads <> 0 ORDER BY r.cell
      ON CONFLICT (scope_kind, scope_id, cell) DO UPDATE SET reads = usage_activity_cells.reads + EXCLUDED.reads
      RETURNING cell
    )
    UPDATE usage_activity_cells c SET reads = c.reads - r.reads
    FROM remainder r
    WHERE c.scope_kind = 'user' AND c.scope_id = ${sourceUserId} AND c.cell = r.cell AND r.reads <> 0`;
}
