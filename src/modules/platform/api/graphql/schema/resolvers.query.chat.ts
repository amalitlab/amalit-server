import { readSentByApp } from './appKeyChatTurn.js';
import { chatNotFoundError } from '../../../lib/chatNotFound.js';
import { readChatEngineStates } from '../../../lib/chatRootEngineState.js';
import { readChatCounters } from '../../../lib/chatRootCounters.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { chatChosenByAgentWhere, legacyChatHomeAgents } from '../../../lib/chatHomeAgent.js';
import { participantAppWhere } from '../../../lib/auth/appParticipation.js';
import { translateSessionExpired } from '../../../lib/channels.js';
// chatQueries — extracted from resolvers.ts Query (split step 3). No behavior change.
import {
  decryptNodeFields,
  decryptNodeFieldsWithKey,
  getMemoryEncryptionInfo,
} from '../../../../core/lib/nodeCrypto.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { chatLocFilter, pickChatNode } from '../../../lib/chatLoc.js';
import { nodesUsed, toNodeRefs } from '../../../../core/lib/nodeUse.js';
import { excludeTeamChat, excludeChannelRoots } from '../../../lib/teamChatLoc.js';
import { teamSpaceAudienceFilter } from '../../../lib/auth/teamSpace.js';
import { appsTenantRowFilter } from '../../../../core/lib/auth/appIdTenant.js';
import { groupMemberMemoryWhere } from '../../../../core/lib/auth/groupMemberMemory.js';
import { type Context, isMemoryReadableCached, pageArgs, pageEnvelope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { deriveChatTitle } from './resolvers.helpers.chat.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { pageTake } from '../../../../../shared/api/graphql/pageBounds.js';
import { chatServedPromptsById } from './resolvers.servedPrompt.js';
import { safeEntityUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { escapePrismaLikePattern } from '../../../../../shared/integrations/db/likePattern.js';

/**
 * #3223 (#2212 A3): the ONE gate and readable-chat scope behind `myChats` and `myChatsPage`. It is the #876 chat
 * surface, which authorizes on raw caller identity and bypasses `memoryAccessFilter`, so a copy of it would drift
 * exactly where that incident was. Throws for an unauthenticated caller and for impersonation (before any read);
 * answers `null` (the caller lists nothing) for an unknown Agent (#1946, no existence oracle); otherwise the `where`
 * of the chat-root rows the caller may list.
 */
async function myChatsScope(ctx: Context, agentRef: string): Promise<Prisma.NodeWhereInput | null> {
  if (!ctx.userId) throw unauthenticatedError();
  // #876 (HIGH): the chat surface authorizes on raw caller identity and
  // deliberately bypasses memoryAccessFilter (see src/lib/chatLoc.ts), so
  // neither the org narrowing nor the personal-class carve-out reaches it.
  // Under impersonation this returned the TARGET's private per-user agent
  // chats (createdBy) plus App chats from their OTHER orgs (the AppMember
  // lookups carry no organizationId filter) — decrypted transcripts, the
  // highest-sensitivity per-user data on the platform. No support case in
  // v1 justifies reading someone's private AI conversations.
  if (ctx.impersonation) throw forbiddenError();
  // 007-entity-id-or-urn: agentRef may be ID, bare URN, or prefixed URN.
  // #1946: an Agent that doesn't exist answers the same empty list as one
  // the caller has no chats with (and can't read), so the list is no
  // existence oracle. A malformed ref still surfaces as the caller's input.
  let resolvedAgentId: string;
  try {
    ({ id: resolvedAgentId } = await resolveAgentRef(ctx.db, agentRef));
  } catch (e) {
    if (e instanceof AgentNotFoundError) return null;
    throw e;
  }

  // Spec 017 — collect the memories the caller may read chats from:
  //  - the caller's own personal memory for this agent (private chats)
  //  - app-class team spaces of every App the caller is an AppMember of (shared chats)
  //  - named homes the caller reads by identity (group, personal, private), below
  //
  // The DB query is filtered by memory id; the visibility rule is
  // enforced at the query layer (no application-side post-filter).
  const readableMemoryIds: string[] = [];

  // An App member holding (internal#5) is the caller's own holding in that App; every other memory of this Agent is main's
  // rule, in three arms:
  //  - a personal or private memory the caller owns (`userId`);
  //  - the no-App knowledge memory the caller created, as the shared read gate admits it (class knowledge, no App, the
  //    creator, and not a run principal);
  //  - the session memory the caller created (class app, no owner).
  const personalMemories = await ctx.db.memory.findMany({
    where: { deletedAt: null, OR: [
      { userId: ctx.userId, appMemberHolding: true, ...(ctx.appId ? { appId: ctx.appId } : {}) },
      { appMemberHolding: false, userMemoryOfAgentId: resolvedAgentId, OR: [
        { class: { in: ['personal', 'private'] as never }, userId: ctx.userId },
        ...(isRunPrincipal(ctx) ? [] : [{ class: 'knowledge' as const, appId: null, createdBy: ctx.userId }]),
        { class: 'app' as const, userId: null, ownerUserId: null, createdBy: ctx.userId },
      ] },
    ] }, select: { id: true },
  });
  // Which encrypted holdings list, and which titles decrypt, depends on the process-local `sessionKeyCache` (keyed by memory,
  // not by credential): the owner's unlocked session on this server is what opens it. That is the model of every encrypted
  // read here, only the owner reaches this listing, and no tenant boundary is involved (blind1 F4, stated as intended).
  // An encrypted holding with no key cached for this caller lists nothing (its chat roots are opaque), and it is kept out
  // of the query itself so paging and totals never count it.
  const keylessHoldings = (await ctx.db.memory.findMany({
    where: { userId: ctx.userId, appMemberHolding: true, isEncrypted: true, deletedAt: null }, select: { id: true },
  })).map(m => m.id).filter(id => !sessionKeyCache.getByMemoryId(id));
  readableMemoryIds.push(...personalMemories.map(m => m.id).filter(id => !keylessHoldings.includes(id)));

  // #3464 slice C (amendment 3): WHICH chats of these homes belong to this Agent is the turn's own choice
  // (`chatChosenByAgentWhere`), not "the App installs the Agent": an App that no longer installs it keeps its history
  // (Q3, no licence or install reach here), and a chat another Agent answers is not listed under this one. So the Apps
  // are the caller's participation set alone, with no installation clause.
  // #3464 Q4 (cor:dmo:010:04): an App of a soft-deleted org is not-found, and so are its chats: `participantAppWhere`
  // carries org liveness for org-owned Apps and keeps user-owned Apps. The AppMember requirement stays: an
  // intersection, not a widening to the contributor or owner arms. A null set means no shared contribution; personal
  // chats above still list. `includeUninstalled` still matters with no Agent passed: it keeps an App that was itself
  // uninstalled (`App.uninstalledAt`), whose chats stay history (pinned in resolvers.myChatsInventory3464.test.ts).
  //
  // Cost (#7884): with no installation clause, `readableMemoryIds` grows with the Apps the caller is a member of (one team
  // space each, plus the personal memory), not with the Apps installing this Agent, and it is bound into `IN (…)` here and
  // in the legacy query below. Named homes go through a relation clause, not the list. Every call also runs the two legacy
  // queries below. Not measured on production-shaped data.
  const participation = await participantAppWhere(ctx.db, ctx, { includeMemberships: true, includeUninstalled: true });
  const sharedMemberships = participation ? await ctx.db.appMember.findMany({
    where: { userId: ctx.userId, app: { AND: [{ deletedAt: null }, participation] } },
    select: { app: { select: { id: true, organizationId: true } } },
  }) : [];
  if (sharedMemberships.length > 0) {
    const sharedMemories = await ctx.db.memory.findMany({
      where: {
        // hadron-internal#92: the App's tenant too, not its id alone.
        ...appsTenantRowFilter(sharedMemberships.map((m) => m.app)),
        // #1196 (@copilot round 6) — `class: 'app'` alone listed chats in
        // another user's SESSION or a Worker's casting memory, and the
        // first-message lookup below returns transcript CONTENT with no
        // further memory gate. Pre-existing rather than introduced here,
        // but it is the same missing clause this change fixes everywhere
        // else, so leaving the one instance in a file I am editing would be
        // a choice rather than an oversight. Owner-owned rows are excluded
        // outright: this resolver already refuses impersonation, and a
        // co-member has no claim on the App owner's row.
        ...teamSpaceAudienceFilter,
        ownerUserId: null,
      },
      select: { id: true },
    });
    for (const m of sharedMemories) readableMemoryIds.push(m.id);
  }

  // #5027 Ask 6 (d), cor:acl:030:01 (Holger R1/R4): a chat started in a named home (a group, a private memory, a
  // personal memory that is not this Agent's per-user holding) carries no per-Agent pointer on its memory, so it is
  // found by the Agent its root recorded (`chat_root_counters.agent_id`) inside a home the caller reads, with the same
  // identity arms as `chatLocFilter` (group: the shared MemoryMember predicate; personal/private: the owner). Impersonation
  // was refused above, so no support-session bound.
  const namedHomeMemory: Prisma.MemoryWhereInput = {
    deletedAt: null,
    ...(keylessHoldings.length ? { id: { notIn: keylessHoldings } } : {}),
    OR: [
      groupMemberMemoryWhere(ctx.userId),
      {
        class: { in: ['personal', 'private'] as never }, userId: ctx.userId,
        // internal#5: a member holding is the caller's in ONE App; under a selected App another App's holding is not listed.
        ...(ctx.appId ? { OR: [{ appMemberHolding: false }, { appId: ctx.appId }] } : {}),
      },
    ],
  };

  // The legacy arm of the choice (no recorded Agent, no pointer: the first live Agent linked by a memory item) is a
  // first-by-order over links, so it is resolved once here for the homes the caller reads, and `where` takes the
  // memories whose choice is this Agent. Only homes this Agent is linked to can have it as their choice.
  const legacyCandidates = await ctx.db.memory.findMany({
    where: {
      sharedMemoryOfAgentId: null,
      userMemoryOfAgentId: null,
      agentItems: { some: { agentId: resolvedAgentId, deletedAt: null } },
      OR: [{ id: { in: readableMemoryIds } }, namedHomeMemory],
    },
    select: { id: true },
  });
  const legacyChosen = await legacyChatHomeAgents(ctx.db, legacyCandidates.map((m) => m.id));
  // Read here, used by the chat-root query the caller runs next, with no transaction between them: a link added or removed
  // in that gap can list or drop a legacy chat for this one request, and the next request agrees with the turn again.
  const legacyMemoryIds = legacyCandidates.map((m) => m.id).filter((id) => legacyChosen.get(id)?.id === resolvedAgentId);

  // Top-level chat nodes live at loc "chats:<id>" (depth 2). Message
  // shapes — `chats:<id>:messages` (container) and
  // `chats:<id>:messages:NNN-*` (rows) — both contain ':messages', and
  // chat-root locs do not, so we can filter them out at the DB layer
  // instead of pulling every message body just to discard it.
  //
  // #1030: `chats:` is NOT an agent-chat-only namespace, which the
  // previous version of this comment asserted. Since #939 the team chat
  // lives at `chats:team` in a team App's shared app-class memory — one of
  // the very memories collected above — and it is an agent chat in no
  // respect except its address. `excludeTeamChat` keeps it out; it is
  // read through `teamChatMessages`, which renders its authors and
  // applies the team-membership gate. The exclusion matches the root
  // exactly and its subtree under ':' only, so a user's own
  // `chats:team-retro` still lists.
  //
  // Sort by Node.updatedAt (Prisma's @updatedAt) — bumped automatically
  // each time sendChatMessage / processChatResponse advances activity
  // in the counter row (#3496 explicitly bumps the root timestamp). That makes the
  // column an exact proxy for the previous "lastMessageAt || createdAt"
  // ordering, sortable at the DB layer with `take`/`skip` — no
  // application-side resort, no JS slice.
  return {
    AND: [
      { OR: [...(readableMemoryIds.length > 0 ? [{ memoryId: { in: readableMemoryIds } }] : []), { memory: namedHomeMemory }] },
      chatChosenByAgentWhere(resolvedAgentId, legacyMemoryIds),
      // A separate operand: `excludeTeamChat` carries its own `AND`, which a spread would overwrite.
      excludeTeamChat,
      // #1196: every Channel root, whatever its address (the loc rule only knew `chats:team`).
      excludeChannelRoots,
    ],
    loc: { startsWith: 'chats:' },
    NOT: { loc: { contains: ':messages' } },
    deletedAt: null,
  };
}

/** #3223: the `Chat` rows for one page of chat-root nodes, shared by `myChats` and `myChatsPage`. */

/**
 * #3229: exactly the `ChatRootRow` columns — the narrow `select` both chat-root fetches share, so neither ships full
 * `Node` rows (content, abstract, properties) that `toChatRows` never reads. If `toChatRows` ever needs a seventh
 * column it lands here only: `ChatRootRow` follows `CHAT_ROOT_SELECT`, and the #3229 select pin fails a dropped column.
 */
const CHAT_ROOT_SELECT = { id: true, loc: true, memoryId: true, data: true, createdAt: true, createdBy: true } as const satisfies Prisma.NodeSelect;

type ChatRootRow = Prisma.NodeGetPayload<{ select: typeof CHAT_ROOT_SELECT }>;

async function toChatRows(ctx: Context, tops: ChatRootRow[]) {
  const counters = await readChatCounters(ctx.db,tops,ctx.sessionId);
  const engine = await readChatEngineStates(ctx.db, tops);
  // #5027 (cor:acl:030:01, R2): every surface shows the home memory's own class and URN. One read for the page; the
  // rows were already selected through the caller's chat scope, so this discloses nothing the row did not.
  const homes = new Map((await ctx.db.memory.findMany({
    where: { id: { in: [...new Set(tops.map((t) => t.memoryId))] } },
    select: { id: true, class: true, urn: true, isEncrypted: true },
  })).map((m) => [m.id, m]));
  // First-message lookup, scoped to the visible page only (was: every
  // candidate chat). Parallelized via Promise.all.
  const firstMessageEntries = await Promise.all(
    tops.map(async (top) => {
      const firstMsg = await ctx.db.node.findFirst({
        where: {
          memoryId: top.memoryId,
          loc: { startsWith: escapePrismaLikePattern(`${top.loc}:messages:`) },
          deletedAt: null,
        },
        // #919: `seq` alone is not a total order — chats written before
        // the counter was allocated atomically hold colliding values, and
        // "the first message" must not depend on which row the planner
        // happens to return. `createdAt` then `loc` (unique per memory)
        // make the tiebreak deterministic.
        orderBy: [{ seq: 'asc' as const }, { createdAt: 'asc' as const }, { loc: 'asc' as const }],
        select: { content: true },
      });
      // An encrypted home's first message is plaintext only under the session's key; without one the chat keeps no title.
      // The flag comes from the page's one home read above (amalit-server#8859 A3), not a read per chat.
      if (firstMsg && homes.get(top.memoryId)!.isEncrypted) {
        const key = sessionKeyCache.getByMemoryId(top.memoryId);
        return [top.loc, key ? decryptNodeFieldsWithKey(firstMsg, key).content ?? null : null] as const;
      }
      return [top.loc, firstMsg?.content ?? null] as const;
    }),
  );
  const firstMessagesByChat = new Map<string, string>();
  for (const [loc, content] of firstMessageEntries) {
    if (content) firstMessagesByChat.set(loc, content);
  }

  return tops.map((node) => {
    const data = (node.data as Record<string, unknown>) ?? {};
    const title = deriveChatTitle(node, data, firstMessagesByChat.get(node.loc) ?? null);
    // Spec 017: scope comes from chat-root data.scope, denormalized
    // at chat creation. Legacy chats predating the feature have no
    // scope on disk; they're treated as 'private' (which matches
    // their storage class) until the Phase 6 backfill runs.
    const scope: 'private' | 'shared' =
      data.scope === 'shared' ? 'shared' : 'private';
    return {
      id: node.id,
      loc: node.loc,
      title,
      conversationName: (engine.get(node.id)?.conversationName as string) ?? null,
      stageName: (engine.get(node.id)?.stageName as string) ?? null,
      completedConversations: ((engine.get(node.id)?.completedConversations as Array<{ conversation: string }> | undefined) ?? []).map(entry => entry.conversation),
      messageCount: counters.get(node.id)?.messageCount ?? 0,
      createdAt: node.createdAt,
      lastMessageAt: counters.get(node.id)?.lastMessageAt ?? null,
      scope,
      homeMemoryClass: homes.get(node.memoryId)!.class,
      // Charles QA F1 on #5391: the same canonical v2 form Memory.urn emits (`hrn:mem:<root>:<slug>`), never the bare stored urn.
      homeMemoryUrn: safeEntityUrnV2('memory', homes.get(node.memoryId)!.urn),
      createdBy: node.createdBy ?? null,
      // #3957: the AI config choice stored with the chat, or null.
      aiConfigChoice: typeof data.aiConfigChoice === 'string' ? data.aiConfigChoice : null,
    };
  });
}

/**
 * #8376 (#2212 A4): the ONE gate in front of a chat transcript, shared by `chatHistory` and `chatHistoryPage` so the two
 * cannot drift (cor:acl:030:01). Refuses in this order: unauthenticated; Forbidden for an impersonated session (a
 * worker's included); chat not found when no entitled chat node matches; Forbidden when the host memory's content is
 * not readable. Answers the host memory's id.
 */
async function chatTranscriptHost(ctx: Context, chatId: string): Promise<string> {
  if (!ctx.userId) throw unauthenticatedError();
  // #876 (HIGH): same identity-scoped bypass as myChats above — chatLoc's
  // filter is keyed on createdBy / the caller's AppMember rows with no org
  // constraint, and the site gate admits on `mem.createdBy === ctx.userId`.
  // Impersonated sessions do not read chat transcripts.
  if (ctx.impersonation) throw forbiddenError();
  // #829: narrow to chats this caller is entitled to BEFORE picking one.
  // `loc` is unique per memory, so an attacker who learns a chat id could
  // plant a node at that loc; filtering by entitlement first means it can
  // neither be picked nor block the read. The site's own gate still runs.
  const chatNode = pickChatNode(
    await ctx.db.node.findMany({
      where: await chatLocFilter(ctx.db, chatId, ctx),
      select: { id: true, memoryId: true, createdBy: true },
      // Oldest wins — a planted duplicate is always newer (#829).
      orderBy: { createdAt: 'asc' as const },
      take: 2,
    }),
    chatId,
  );
  if (!chatNode) throw chatNotFoundError();
  // #1196 — the SHARED node-content gate, replacing a hand-rolled
  // per-class one. `cor:acl:030:01`: a chat has no access layer of its own;
  // read falls through the host memory's per-class rules. This resolver
  // returns node CONTENT, so the gate is `isMemoryReadableCached`, not the
  // record gate (`findings:record-vs-node-content-memory-gate` — the
  // payload decides).
  //
  // What the replaced block got wrong, in the order it mattered:
  //
  //   1. **`let canRead = isAdmin` was an UNCONDITIONAL platform bypass**,
  //      so an operator read a chat in anyone's `personal` or `private`
  //      memory. `cor:acl:010:02` makes those two strict-owner: the
  //      ADMIN/OWNER bypass does not reach them, and the shared gate's
  //      admin branch encodes exactly that carve-out by returning an
  //      explicit id list rather than "no filter".
  //   2. The app-class arm keyed on the **AppMember row alone** — the
  //      re-keying `cor:acl:010:01` names as invalidating. Participation
  //      (org CONTRIBUTOR+, the user-owned App's owner) now admits through
  //      the shared gate's App fold.
  //   3. Every arm was a restatement of a clause the shared predicate
  //      already carries — including the `userMemoryOfAgentId` one, which
  //      IS `findings:chathistory-knowledge-class-auth-gap` folded into
  //      `getAccessibleMemoryIds` as `{ userMemoryOfAgentId: { not: null },
  //      createdBy: ctx.userId }`. The `createdBy` fallback for a
  //      personal-class memory with no binding went with them: the shared
  //      clause keys on the OWNER (`Memory.userId`), which
  //      `chk_personal_visibility_user` makes NOT NULL for that class, so
  //      the fallback guarded a row the database forbids.
  if (!(await isMemoryReadableCached(ctx, chatNode.memoryId))) throw forbiddenError();
  return chatNode.memoryId;
}

/** #8376: the messages of one chat, the scope both transcript readers read and `chatHistoryPage` counts. */
function chatMessagesWhere(memoryId: string, chatId: string): Prisma.NodeWhereInput {
  return { memoryId, loc: { startsWith: escapePrismaLikePattern(`${chatId}:messages:`) }, deletedAt: null };
}

// #1116: `beforeSeq` is the backward mirror of `teamChatMessages`'
// `sinceSeq` — strictly LESS THAN, so a client pages back by passing
// the oldest seq it holds. It NARROWS the candidate set; the window
// below then returns the newest `limit` of what remains, which is the
// page immediately preceding the cursor. The two compose rather than
// competing, so paging never changes which END a window comes from.
//
// A counterless message is included by every cursor, because it is
// OLDER than every numbered one (cor:cht:050:02) — excluding it here
// would make the oldest part of a legacy transcript the one part
// paging could never reach.
function beforeSeqWhere(beforeSeq: number | null | undefined): Prisma.NodeWhereInput {
  return beforeSeq != null ? { OR: [{ seq: null }, { seq: { lt: beforeSeq } }] } : {};
}

// #1111: `limit` bounds the transcript to its MOST RECENT slice, so the
// sort is inverted and the take reversed below. An ascending sort with
// a plain `take` is a HEAD-take — it returned the oldest N, freezing a
// long chat at its opening while every later message stayed invisible.
//
// Inverting all three keys (rather than `seq` alone) is what makes this
// exactly the tail rather than an approximation of it: `loc` is unique
// per memory, so (seq, createdAt, loc) is a TOTAL order, and the reverse
// of a total order taken from the other end is precisely its last N.
//
// #919: that tiebreak also has to stay, and stay complete. `seq` is
// allocated atomically now, but chats written before that hold
// colliding values, and a tie left to the planner can order two
// members' messages differently from one read to the next.
//
// `nulls: 'last'` is load-bearing and is NOT the Postgres default:
// `Node.seq` is nullable, and PG sorts NULLs FIRST on DESC (it sorts
// them last on ASC, which is why the old head-take never met them).
// Left at the default, a chat holding enough null-seq rows would fill
// the whole window with them and push out the numbered messages —
// reproducing this very bug for legacy transcripts. A row with no
// counter predates the counter, so it sorts as the OLDEST; within that
// group `createdAt` still orders them. (Codex P2 on PR #1112.)
const CHAT_TRANSCRIPT_ORDER = [
  { seq: { sort: 'desc' as const, nulls: 'last' as const } },
  { createdAt: 'desc' as const },
  { loc: 'desc' as const },
] satisfies Prisma.NodeOrderByWithRelationInput[];

// `id` rides along for the #1061 usage attribution; the projection
// below doesn't use it (a transcript entry is addressed by loc/seq).
const CHAT_TRANSCRIPT_SELECT = {
  id: true, loc: true, content: true, data: true, seq: true, createdAt: true, memoryId: true, nodeType: true,
} as const satisfies Prisma.NodeSelect;

type ChatTranscriptRow = Prisma.NodeGetPayload<{ select: typeof CHAT_TRANSCRIPT_SELECT }>;

/**
 * #8376: the rows of one window, newest first as read, to the messages a client gets, oldest first. Both readers
 * return through here, so the decrypt, the #1061 usage record and the projection are one implementation.
 */
async function toChatMessages(ctx: Context, memoryId: string, rows: ChatTranscriptRow[]) {
  // #1111: back to ascending. The window is the newest N; the ORDER a
  // client renders is still oldest-first, so only the slice moved.
  rows.reverse();
  // Decrypt before reading `data.role` / returning `content` — for
  // encrypted memories `data` is an opaque wrapper until decrypted, so
  // role detection would otherwise always fall through to the loc
  // suffix.
  const memEncInfo = await getMemoryEncryptionInfo(ctx.db, memoryId);
  if (memEncInfo.isEncrypted) {
    for (const m of rows) translateSessionExpired(memEncInfo.id, () => decryptNodeFields(m, memEncInfo));
  }
  // #1061 — a transcript read returns each message's content, so it is one
  // read per message returned. Recorded here, AFTER the decrypt above: an
  // encrypted chat with no live session key throws SESSION_EXPIRED out of
  // `decryptNodeFields`, and the caller then receives no transcript at all
  // (PR #1062 review — Codex P2, Copilot). Impersonated callers threw
  // Forbidden further up, so nothing here can land in a support session.
  nodesUsed(ctx.db, 'read', toNodeRefs(rows), ctx);
  return rows.map((m) => {
    // Agent-agnostic role detection (Constitution Invariant #14):
    //   - Primary: data.role on the message node.
    //   - Fallback: deterministic loc suffix from message creation —
    //     assistant messages always end with `-assistant`. Summary
    //     nodes (loc suffix `${NNN}a-summary`, created by
    //     saveChatSummary) and anything else default to 'user',
    //     matching the LLM-facing history builder in sendChatMessage.
    const name = m.loc.split(':').pop() ?? '';
    const data = (m.data as { role?: unknown } | null) ?? null;
    const explicitRole = typeof data?.role === 'string' ? data.role : null;
    const role: 'user' | 'assistant' =
      explicitRole === 'assistant'
        ? 'assistant'
        : explicitRole === 'user'
          ? 'user'
          : name.endsWith('-assistant')
            ? 'assistant'
            : 'user';
    return {
      role,
      content: m.content ?? '',
      seq: m.seq,
      createdAt: m.createdAt,
      sentByApp: readSentByApp(m.data), // #7051
    };
  });
}

/**
 * #8376 (Vera's FIT on #8376, delta 1; cor:cht:050:01): whether the cursor this page offers (`beforeSeq` = its lowest
 * seq) would return at least one row the page did not. `extra` is the row read past the page (the `limit + 1` read).
 * - Count-only (`take` 0): whether this cursor has rows at all.
 * - An empty page, or one whose oldest row has no seq, offers no cursor: false, though older null-seq rows may exist
 *   (they stay readable through `chatHistory` and are counted in `total`).
 * - Otherwise the next call returns the rows below that seq and every null-seq row. The extra row decides, except for
 *   a legacy row that shares the lowest seq (#992): the cursor excludes it, so ask once for a row below it.
 */
async function transcriptHasMore(
  tx: Prisma.TransactionClient,
  cursorWhere: Prisma.NodeWhereInput,
  page: ChatTranscriptRow[],
  extra: ChatTranscriptRow | undefined,
  take: number,
): Promise<boolean> {
  if (take === 0) return extra !== undefined;
  const lowest = page.at(-1)?.seq;
  if (lowest == null || extra === undefined) return false;
  if (extra.seq == null || extra.seq < lowest) return true;
  const below = await tx.node.findFirst({ where: { AND: [cursorWhere, beforeSeqWhere(lowest)] }, select: { id: true } });
  return below !== null;
}

export const chatQueries = {
    // #2862 (cor:agt:040:03): the record-only read by chat id, for the App manager the rule names. Self-authorizing and
    // concealing exactly as `Chat.servedPrompts` is, because it IS that implementation; never a refusal, never a Chat.
    chatServedPrompts: (_: unknown, { chatId, limit, offset }: { chatId: string; limit?: number | null; offset?: number | null }, ctx: Context) =>
      chatServedPromptsById(chatId, { limit, offset }, ctx),
    myChats: async (
      _: unknown,
      { agentRef, limit, offset }: { agentRef: string; limit?: number; offset?: number },
      ctx: Context,
    ) => {
      const where = await myChatsScope(ctx, agentRef);
      if (!where) return [];
      // Unchanged since before #3223: updatedAt alone, an uncapped explicit limit. `myChatsPage` adds the id tiebreak.
      const tops = await ctx.db.node.findMany({
        where,
        orderBy: { updatedAt: 'desc' as const },
        take: limit ?? 20,
        skip: offset ?? 0,
        select: CHAT_ROOT_SELECT,
      });
      if (tops.length === 0) return [];
      return toChatRows(ctx, tops);
    },

    /**
     * #3223 (#2212 A3, cor:api:120:04): `myChats` as a page. Same gate and scope (`myChatsScope`); total counts the
     * same `where`, so it discloses nothing the items would not. Ordered by updatedAt, then id, so equal updatedAt
     * cannot duplicate or skip a chat across pages of unchanged data (offset paging promises no more: a chat updated
     * between requests can move pages). Sized by `pageArgs` (default 20, over 200 served as 200).
     */
    myChatsPage: async (
      _: unknown,
      args: { agentRef: string; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => {
      const { take, skip } = pageArgs(args);
      const where = await myChatsScope(ctx, args.agentRef);
      if (!where) return { items: [], total: 0, hasMore: false };
      const [total, tops] = await ctx.db.$transaction([
        ctx.db.node.count({ where }),
        ctx.db.node.findMany({ where, orderBy: [{ updatedAt: 'desc' as const }, { id: 'desc' as const }], take, skip, select: CHAT_ROOT_SELECT }),
      ]);
      return pageEnvelope(tops.length === 0 ? [] : await toChatRows(ctx, tops), total, skip);
    },

    chatHistory: async (
      _: unknown,
      { chatId, limit, beforeSeq }: { chatId: string; limit?: number; beforeSeq?: number | null },
      ctx: Context,
    ) => {
      const memoryId = await chatTranscriptHost(ctx, chatId);
      const rows = await ctx.db.node.findMany({
        where: { ...chatMessagesWhere(memoryId, chatId), ...beforeSeqWhere(beforeSeq) },
        orderBy: CHAT_TRANSCRIPT_ORDER,
        // Uncapped, as before #8376; `chatHistoryPage` takes the shared page bounds.
        take: limit ?? 20,
        select: CHAT_TRANSCRIPT_SELECT,
      });
      return toChatMessages(ctx, memoryId, rows);
    },

    /**
     * #8376 (#2212 A4, cor:api:120:04): `chatHistory` as a page. Same gate (`chatTranscriptHost`), window, order and
     * messages (`toChatMessages`: the decrypt, SESSION_EXPIRED and one read usage record per message returned).
     * `total` counts every message of the chat with the read's own filter, null-seq rows included and `beforeSeq`
     * ignored (a position, not a filter). `hasMore` per `transcriptHasMore`. Sized by `pageTake` (default 20, over 200
     * served as 200, 0 count-only). One repeatable-read transaction, so the count, the page and `hasMore` read one
     * snapshot.
     */
    chatHistoryPage: async (
      _: unknown,
      { chatId, limit, beforeSeq }: { chatId: string; limit?: number | null; beforeSeq?: number | null },
      ctx: Context,
    ) => {
      const take = pageTake(limit);
      const memoryId = await chatTranscriptHost(ctx, chatId);
      const chat = chatMessagesWhere(memoryId, chatId);
      const cursorWhere = { ...chat, ...beforeSeqWhere(beforeSeq) };
      const { total, rows, hasMore } = await ctx.db.$transaction(async (tx) => {
        const total = await tx.node.count({ where: chat });
        const read = await tx.node.findMany({ where: cursorWhere, orderBy: CHAT_TRANSCRIPT_ORDER, take: take + 1, select: CHAT_TRANSCRIPT_SELECT });
        const rows = read.slice(0, take);
        return { total, rows, hasMore: await transcriptHasMore(tx, cursorWhere, rows, read[take], take) };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return { items: await toChatMessages(ctx, memoryId, rows), total, hasMore };
    },
};

