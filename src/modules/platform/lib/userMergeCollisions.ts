import { GraphQLError } from 'graphql';
import { appViewIsMemberOnly } from '../api/graphql/schema/resolvers.helpers.app.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import type { UserMergeCollision, UserMergeCollisionRow } from '../../auth/needs.js';
import { requirePersonAsThemselves } from '../../auth/lib/auth/personAsThemselves.js';
import { canReadApp, holdsContentReadIndependently, requireAgentAccess, requireReadableAgent } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { readableMemoryMergeCollisions } from '../../core/lib/userMergeCollisions.js';
import { AgentNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { eligibleReviewers } from './piiAccess/access.js';
import { managedApps } from './secrets/access.js';

/**
 * #838: platform-owned collisions plus core's; expose identifiers only through the usual record gates.
 *
 * #6915 (item 3; Victor's spec check on the issue, cor:api:010:02 "Previewing it"): every table the merge resolves by keeping
 * the target's row on a collision is listed, as `target-wins`. Each row is listed only to a caller who could already read
 * that fact on its own read surface:
 * - `app`: the App's member list (a readable App outside the member projection, #5636);
 * - `agent-subscription`: `Agent.subscriptions` (a readable Agent the caller administers);
 * - `app-security-reviewer`: `appSecurityReviewers` (whoever manages the App, cor:dmo:050:12), and only while BOTH accounts
 *   are still eligible reviewers, because that list leaves an ineligible one out;
 * - `app-memory-link`: `App.attachedMemories` (a readable App outside the member projection, and a memory the caller reads
 *   in their own right, cor:dmo:050:17 S8; `holdsContentReadIndependently` reads no deleted memory). A link collides per
 *   (App, memory), so the row carries the memory as `resourceId` and the App as `appId`.
 *
 * The row names both accounts as attachers, so it is also a roster fact: `attachedMemories` blanks the attacher where the
 * roster is withheld (`appRosterWithheld`, #2089). For every caller this path admits (a person as themselves: the preview
 * refuses keys, sessions and impersonation) that is exactly the member projection, which already drops the row: a
 * user-owned App withholds its roster from anyone but its owner and an owner-role member, and to each other person who
 * reads it the App is member-only; an organization's App withholds it only through the member projection.
 *
 * #7312 item 4 (BLIND F2 of #7298): the record gates run in batches of {@link GATE_BATCH}, so the reads in flight do not
 * grow with the collisions a pair has, and the reviewer arm reads whom the caller manages for all its Apps at once. The
 * rows listed, their fields and the error a failing read produces are unchanged.
 */
export async function readableUserMergeCollisions(ctx: AuthRequest, sourceId: string, targetId: string): Promise<UserMergeCollision[]> {
  const collisions = await ctx.db.$queryRaw<UserMergeCollisionRow[]>`
    SELECT 'app' AS kind, s.app_id AS "resourceId", 'target-wins' AS rule, NULL::text AS "appId"
      FROM app_members s JOIN app_members t ON t.app_id = s.app_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}
    UNION ALL
    SELECT 'agent-subscription', s.agent_id, 'strongest-live-subscription', NULL::text
      FROM agent_subscriptions s JOIN agent_subscriptions t ON t.agent_id = s.agent_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}
    UNION ALL
    SELECT 'app-security-reviewer', s.app_id, 'target-wins', NULL::text
      FROM app_security_reviewers s JOIN app_security_reviewers t ON t.app_id = s.app_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}
    UNION ALL
    SELECT 'app-memory-link', s.memory_id, 'target-wins', s.app_id
      FROM app_memory_links s JOIN app_memory_links t ON t.app_id = s.app_id AND t.memory_id = s.memory_id
      WHERE s.attached_by = ${sourceId} AND t.attached_by = ${targetId}`;
  const ofKind = (kind: string) => collisions.filter(c => c.kind === kind);
  const appIdsOf = (kind: string) => ofKind(kind).map(c => (kind === 'app-memory-link' ? linkAppId(c) : c.resourceId));
  const [apps, agents, memories] = await Promise.all([
    ctx.db.app.findMany({ where: { id: { in: [...appIdsOf('app'), ...appIdsOf('app-memory-link')] }, deletedAt: null } }),
    ctx.db.agent.findMany({ where: { id: { in: ofKind('agent-subscription').map(c => c.resourceId) }, deletedAt: null } }),
    readableMemoryMergeCollisions(ctx, sourceId, targetId),
  ]);
  // A member-only projection can read the App record but not its roster (#5636/#3765).
  const rosterApps = await idsWhere(apps, async app => await canReadApp(ctx, app) && !await appViewIsMemberOnly(ctx, app));
  const readableAgents = await idsWhere(agents, async agent => {
    try {
      await requireReadableAgent(ctx, agent, agent.id);
      // agentSubscriptions requires ADMIN even for a public/readable Agent.
      await requireAgentAccess(ctx, agent, 'ADMIN');
      return true;
    } catch (e) {
      if (e instanceof AgentNotFoundError || (e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN')) return false;
      throw e;
    }
  });
  const reviewedApps = await idsWhere(await settingsManagedApps(ctx, [...new Set(appIdsOf('app-security-reviewer'))]),
    async app => (await eligibleReviewers(ctx.db, app, [sourceId, targetId])).size === 2);
  const ownRightMemories = await idsWhere([...new Set(ofKind('app-memory-link').map(c => c.resourceId))].map(id => ({ id })),
    m => holdsContentReadIndependently(ctx, m.id));
  const listed = (c: UserMergeCollisionRow) => {
    switch (c.kind) {
      case 'app': return rosterApps.has(c.resourceId);
      case 'agent-subscription': return readableAgents.has(c.resourceId);
      case 'app-security-reviewer': return reviewedApps.has(c.resourceId);
      case 'app-memory-link': return c.appId !== null && rosterApps.has(c.appId) && ownRightMemories.has(c.resourceId);
      default: return false;
    }
  };
  return [
    ...collisions.filter(listed).map(({ appId, ...row }) => (appId === null ? row : { ...row, appId })),
    ...memories,
  ];
}

/**
 * #7423 F8 (cor:api:010:02 "Previewing it"): the App of an `app-memory-link` row. The query reads `app_memory_links.app_id`,
 * so a null cannot occur; if one ever does, the preview fails loudly (the caller sees the redacted internal error) rather
 * than leave out an App collision the merge would then resolve. The message names only the row's memory, no account. The
 * preview writes nothing, so a throw here leaves nothing half done.
 */
function linkAppId(row: UserMergeCollisionRow): string {
  if (row.appId === null) throw new Error(`app-memory-link collision row for memory ${row.resourceId} has no appId`);
  return row.appId;
}

/** #7312 item 4: the most record gates {@link idsWhere} runs at once. Exported for #7423 F6's absolute ceiling. */
export const GATE_BATCH = 8;

/** The ids of the rows `keep` admits, judged {@link GATE_BATCH} at a time; the first gate that throws rejects the whole read. */
async function idsWhere<T extends { id: string }>(rows: T[], keep: (row: T) => Promise<boolean>): Promise<Set<string>> {
  const kept = new Set<string>();
  for (let start = 0; start < rows.length; start += GATE_BATCH) {
    const batch = rows.slice(start, start + GATE_BATCH);
    const verdicts = await Promise.all(batch.map(keep));
    batch.forEach((row, i) => { if (verdicts[i]) kept.add(row.id); });
  }
  return kept;
}

/**
 * The gate of `appSecurityReviewers` (`requireSettingsManager`: a person acting as themselves who manages the live App,
 * cor:dmo:050:12), read for many Apps at once (#7312 item 4): the live App rows the caller manages. A caller the person gate
 * refuses manages none; any other failure rejects.
 *
 * The same gate, not a neighbour of it: `requireSettingsManager` is `requirePersonAsThemselves` then `appManager`, which is
 * `loadLiveApp` then `managesApp(ctx, app, 'secret')`. `managedApps` is the same live-App read and
 * `managesAppBatch(ctx, apps, 'secret')`, which shares `planManagesApp` with `managesApp`; its rows are `PiiApp`s.
 */
async function settingsManagedApps(ctx: AuthRequest, appIds: string[]) {
  if (appIds.length === 0) return [];
  const notAPerson = new Error('not a person acting as themselves');
  try {
    await requirePersonAsThemselves(ctx, () => notAPerson);
  } catch (e) {
    if (e === notAPerson) return [];
    throw e;
  }
  return managedApps(ctx, appIds);
}
