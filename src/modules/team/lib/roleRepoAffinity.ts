import { GraphQLError } from 'graphql';
import { listAppInstallationsWithDerivedLicense } from '../../platform/lib/appAgent.js';
import { ROLES_BRANCH_PREFIX } from '../../platform/lib/auth/workerRead.js';
import { getMemoryEncryptionInfo, decryptNodeFields } from '../../core/lib/nodeCrypto.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';

export type DecryptedRoleNode = {
  id: string;
  loc: string;
  description: string | null;
  data: Record<string, unknown> | null;
  /** Optimistic-concurrency anchor for the #989 guarded write (Node.revSeq). */
  revSeq: number;
};

/**
 * Load + decrypt the Team Agent's role nodes (SESSION_EXPIRED typed for an
 * encrypted system memory without an active session key, matching the cast
 * path). Single-atom locs only — `roles:<role>:notes` sub-nodes are content,
 * not role definitions (the same filter the cast path's enumeration applies).
 */
export async function loadRoleNodes(
  ctx: Context,
  systemMemoryId: string,
): Promise<DecryptedRoleNode[]> {
  const rows = await ctx.db.node.findMany({
    // Memory-scoped by construction (findings:unscoped-loc-lookup-crosses-
    // memories): the loc match never leaves this agent's system memory.
    where: {
      memoryId: systemMemoryId,
      deletedAt: null,
      loc: { startsWith: ROLES_BRANCH_PREFIX },
    },
    orderBy: { loc: 'asc' },
  });
  const memInfo = await getMemoryEncryptionInfo(ctx.db, systemMemoryId);
  const out: DecryptedRoleNode[] = [];
  for (const row of rows) {
    const slug = row.loc.slice(ROLES_BRANCH_PREFIX.length);
    if (slug === '' || slug.includes(':')) continue;
    try {
      decryptNodeFields(row, memInfo);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('SESSION_EXPIRED')) {
        throw new GraphQLError(
          `SESSION_EXPIRED: memory ${memInfo.id} is encrypted but no active session key is available.`,
          { extensions: { code: 'SESSION_EXPIRED', memoryId: memInfo.id } },
        );
      }
      throw e;
    }
    out.push({
      id: row.id,
      loc: row.loc,
      description: row.description,
      data: (row.data as Record<string, unknown> | null) ?? null,
      revSeq: row.revSeq,
    });
  }
  return out;
}

/**
 * `data.repos` → the role's repo affinity (#1024): the repos a worker in this
 * role normally works in.
 *
 * Tolerant by construction. This is a SOFT signal a client renders as a warning
 * (hadron-cli#456), never a gate, so a malformed value degrades to "no
 * affinity" rather than failing a read of the whole roster — a role list that
 * 500s because one node has a stray key is a worse outcome than a missing
 * warning. Non-strings are dropped, entries trimmed, blanks removed, order
 * preserved, exact duplicates collapsed.
 *
 * EMPTY AND UNSET MEAN THE SAME THING: no affinity, never warn. The issue left
 * that open and the simplest contract is the honest one — a client cannot act
 * differently on the two, since "spans everything" (the coordinator) and "not
 * configured yet" both mean "do not warn", and inventing a distinction would
 * make an unconfigured team look misconfigured.
 */
export function parseRepoAffinity(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * #1024 — role → repo affinity for ONE App, memoized per request.
 *
 * Deliberately NOT a call to the `teamRoles` query, which is what the first
 * version did (PR #1071 review, Codex found three defects in one decision):
 *
 * - it PAGES, so an App with more than 50 roles silently answered `[]` for
 *   every role sorting past the first page — a suppressed warning that looks
 *   exactly like "no affinity configured";
 * - it runs `locateTeamAgent`, which throws TEAM_AGENT_AMBIGUOUS for an App
 *   with several `roles:` branches — a SUPPORTED configuration — so those Apps
 *   could never use this field at all;
 * - it re-ran the whole projection per worker, so a 50-worker page reloaded and
 *   re-decrypted the same roster 50 times.
 *
 * All three came from reusing a public query for an internal lookup. This reads
 * the role nodes directly, across EVERY installed agent's system memory rather
 * than one inferred Team Agent — which is both cheaper and more correct: if any
 * installed agent defines the role, its affinity counts, and ambiguity stops
 * being an error to swallow. Ties resolve by INSTALL order, then `loc` order —
 * both explicitly ordered, since a tie-break is only deterministic if every
 * step of it is.
 *
 * Caching is per REQUEST (on `ctx`), never longer — an edit landing mid-request
 * is far less likely than a stale warning surviving a role change.
 */
export async function loadAppRepoAffinity(
  ctx: Context,
  appId: string,
  opts?: { memoize?: boolean },
): Promise<Map<string, string[]>> {
  // MEMOIZED ONLY FOR QUERIES (PR #1071 review, Codex, rounds 4-7).
  //
  // A request-scoped memo over data a request can also WRITE is stale by
  // construction, and each round of review found another writer that had to
  // invalidate it: the TeamRole mutations, then updateNode/updateNodeData, then
  // deleteNode/moveNode/restoreNodeRevision. Chasing the last writer is the
  // wrong shape — the set is open, and every miss is silent.
  //
  // The memo exists to stop a 50-worker LISTING reloading the roster 50 times,
  // and a listing is a query. A mutation pays the re-read and can never read
  // its own stale answer. That retires the whole class rather than its
  // instances, which is why the invalidation hooks are gone with it.
  type Cache = Map<string, Promise<Map<string, string[]>>>;
  const holder = ctx as Context & { repoAffinityCache?: Cache };
  const cache = opts?.memoize ? (holder.repoAffinityCache ??= new Map()) : null;
  let pending = cache?.get(appId);
  if (pending) return pending;

  pending = (async () => {
    const out = new Map<string, string[]>();
    // ORDERED, because the tie-break below depends on it. Without an explicit
    // orderBy, Prisma makes no ordering promise, so two installed agents each
    // defining the same role could answer differently between requests or
    // environments (PR #1071 review, Copilot) — and the comment below claimed a
    // determinism the query did not provide. Install order is the meaningful
    // one: the agent installed first owns the role by default.
    const installed = await listAppInstallationsWithDerivedLicense(ctx.db, appId);
    const memoryIds = [
      ...new Set(
        installed
          .map(({ agent }) => (agent && !agent.deletedAt ? agent.systemMemoryId : null))
          .filter((id): id is string => !!id),
      ),
    ];
    if (memoryIds.length === 0) return out;

    for (const memoryId of memoryIds) {
      let nodes: DecryptedRoleNode[];
      try {
        nodes = await loadRoleNodes(ctx, memoryId);
      } catch (e) {
        // ONLY the documented case: an encrypted system memory with no active
        // session key must not fail a worker read for the sake of an optional
        // warning. Everything else propagates (review:narrow-catch-blocks) — a
        // bare catch would turn a DB or runtime failure into "no affinity",
        // which is undiagnosable precisely because an empty answer is normal.
        if (!(e instanceof GraphQLError && e.extensions?.code === 'SESSION_EXPIRED')) {
          throw e;
        }
        // STOP rather than skip (PR #1071 review, Codex). Skipping an
        // unreadable memory let a LATER agent's duplicate role supply an
        // affinity the earlier, unreadable one might have overridden —
        // breaking the first-install precedence declared above and inventing a
        // false mismatch warning out of a memory nobody could read.
        //
        // Everything already in `out` came from a strictly EARLIER memory, so
        // it keeps its precedence and stays. Everything not yet set is now
        // unknowable, and unknown answers [] — never warn. A partial answer
        // that could be wrong is worse than no answer for a signal whose whole
        // job is to be trusted when it fires.
        break;
      }
      for (const node of nodes) {
        const role = node.loc.slice(ROLES_BRANCH_PREFIX.length).toLowerCase();
        // FIRST definition wins, even when its affinity is EMPTY (PR #1071
        // review, Codex). Recording only non-empty results made an empty
        // first-installed definition invisible, so a later agent's affinity
        // silently won — contradicting the install-order tie-break declared
        // just above it, and worse, the contract that empty means "no
        // affinity, never warn". The observable failure is a FALSE mismatch
        // warning: the role that deliberately spans everything gets told it is
        // in the wrong repo.
        //
        // Empty is an answer here, not the absence of one. This is the same
        // conflation the field's own doc warns about, in the loader that
        // implements it.
        if (out.has(role)) continue;
        out.set(role, parseRepoAffinity(node.data?.repos));
      }
    }
    return out;
  })();
  cache?.set(appId, pending);
  return pending;
}
