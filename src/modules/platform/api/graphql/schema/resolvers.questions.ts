/**
 * #1641 S1 — the question doors and reads (plan of record:
 * `hrn:node:hadronmemory.com:hadron-server:design:decision-nodes`, r4; §n
 * below are its sections; spec placement `cor:dmo:140`, not yet authored).
 *
 * The ONLY way a question or a question log is written. Each state change is
 * its own operation (§7) — there is no generic create/update pair — and every
 * one re-renders the question's `content` from its structured payload, so the
 * approval hash covers exactly what a decider sees (§5.2).
 *
 * S1 ships: createQuestionLog, setQuestionLogDeciders, askQuestion,
 * amendQuestion, withdrawQuestion, purgeUnansweredQuestion, and the reads
 * questionLog / question / questions (incl. awaitingMe) / verifyQuestion.
 * Answering, superseding and decider approval are S2; the signed tier is S3
 * (#1614 S2b), so an authorizing question can be asked but never DECIDED yet
 * (Q11).
 *
 * Gates (§6.1): a log is created and its deciders changed by memory MANAGE
 * or an owner-role member of the memory's App (Holger, team chat #7790);
 * a question is asked and amended (before an answer) by memory WRITERS,
 * agents included; after an answer only a decider amends; withdrawal is the
 * asker's or a decider's; purge is a platform admin's, of a never-answered
 * question only. Reads use the log memory's read gate. Every write re-runs
 * its gate under the memory's authority anchors (`withAuthorizedMemoryTx`).
 *
 * Lock order (§7): authority anchors → the log row (ask, purge, deciders) →
 * the question row. Never a log lock taken while a question row is held.
 */
import { isUserHolding, userHoldingCreatorMayRead } from '../../../../core/lib/auth/userHolding.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { createHash } from 'crypto';
import { canWriteToMemory } from '../../../../core/mcp/access-control.js';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import type { Context, ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import {
  canReadApp,
  concealUnreadableDenial,
  getAccessibleMemoryIds,
  isMemoryReadableCached,
  isPlatformAdmin,
  requireMemoryManageAccess,
  requireMemoryWriteAccess,
  requireCallerIdentity,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';
import { resolveNodeRef } from '../../../../core/lib/entityRef/nodeRef.js';
import { findOrCreateAppMemberHolding } from '../../../lib/appMemberHolding.js';
import { lockAppMemberHolding, lockAppMemberHoldingUser } from '../../../../core/lib/appMemberHolding.js';
import { isPrivateQuestionPlace, mayReadPrivateQuestion } from '../../../lib/questions/privateQuestionAsker.js';
import { refusedBySessionApp } from '../../../../core/lib/auth/sessionAppRefusal.js';
import { resolveNodeUrnField } from '../../../../core/api/graphql/schema/resolvers.typeFields.js';
import { withAuthorizedMemoryTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { identitiesOf, mergeLinksFrom, survivorOf, survivorsOf } from '../../../../auth/lib/userMerges.js';
import { canSeeUserPersonalFieldsMany } from '../../../../auth/lib/auth/userVisibility.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { writeNodeCore } from '../../../../core/api/graphql/schema/resolvers.mutation.node.js';
import { loadCommentActor, type CommentActorRef } from '../../../../core/api/graphql/schema/resolvers.comments.js';
import { mayNameUsers } from '../../../../core/api/graphql/schema/actorRefGate.js';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { isId as isIdShape } from '../../../../../shared/lib/entityRef/shape.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import { resolveReadableWorkerRef } from './resolvers.worker.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { EntityNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { portalUrlForUrn } from '../../../../../shared/lib/portalUrl.js';
import { currentActor, currentActorAmbiguity } from '../../../../../shared/lib/requestActor.js';
import { appendTaskEvent, eventActor } from '../../../lib/agentTasks/events.js';
import { resolveTaskRef } from '../../../lib/projNeedsCalls.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { managesApp, ownerRoleOfPerson } from '../../../lib/auth/appManagement.js';
import { validateLocOrThrow } from '../../../../core/lib/validateLocOrThrow.js';
import { acquireLockSet, ancestorLocs } from '../../../../core/lib/nodeSubtreeLock.js';
import { lockEdgeEndpointMemories } from '../../../../core/lib/edgeEndpointLock.js';
import { mapDeadlockToWriteConflict } from '../../../../core/lib/memoryLockConflict.js';
import { deletePendingEdgesTargetingNodes } from '../../../../core/lib/pendingEdgePromotion.js';
import { hardDeleteThreadsOfTargets } from '../../../../core/lib/comments/lifecycle.js';
import { NODE_APPROVAL_ROW_SELECT, approvalRecordOf, loadApprovedSnapshots } from '../../../../core/lib/nodeApproval.js';
import { ensureCurrentNodeRevisionInTransaction, revisionStateHashRefreshMarker } from '../../../../core/lib/nodeRevisionSnapshot.js';
import {
  QUESTION_FAMILY_WHERE,
  QUESTION_LOG_ROLE,
  QUESTION_ROLE,
  questionContainedError,
  questionError,
} from '../../../lib/questions/index.js';
import {
  QUESTION_CODEC,
  QUESTION_LOG_CODEC,
  LEGACY_DECISION_CODEC,
  LONG_TEXT_MAX,
  MAX_ANSWERS,
  MAX_DECIDERS,
  SHORT_TEXT_MAX,
  amendInputSchema,
  askInputSchema,
  checkQuestion,
  currentAnswer,
  everAnswered,
  questionDataSchema,
  questionLogDataSchema,
  invalidQuestion,
  optionKey as optionKeySchema,
  optionsOf,
  parseOrRefuse,
  refuseMalformedCitations,
  type AnswerEntry,
  type QuestionActor,
  type QuestionData,
  type QuestionLogData,
  type QuestionRef,
} from '../../../lib/questions/codec.js';
import {
  CURRENT_QUESTION_RENDERER,
  canonicalQuestionJson,
  questionName,
  renderQuestion,
  renderQuestionAbstract,
  renderQuestionLog,
} from '../../../lib/questions/render.js';
import { evaluateQuestion, type QuestionEvaluation, type QuestionNodeRow, type QuestionState } from '../../../lib/questions/evaluate.js';
import { firstDeciders } from '../../../lib/questions/firstDeciders.js';
import { isAppParticipant } from '../../../lib/auth/appParticipantRead.js';
import { resolveAppSharedMemoryId } from './resolvers.helpers.app.js';
import { appDefaultDecidersOfMemory, appIdOfMemory, effectiveDefaultDeciders, isAppMemberOfMemory, MAX_APP_DECIDERS } from '../../../lib/questions/appDeciders.js';
import { DEFAULT_QUESTION_PREFIX, QUESTION_PREFIX_RE, questionCode, questionLoc, parseQuestionCitation } from '../../../lib/questions/codes.js';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { escapePrismaLikePattern } from '../../../../../shared/integrations/db/likePattern.js';

type Tx = Prisma.TransactionClient;

/** A list above this many questions refuses rather than paging on unevaluated hints (§5.5). */
export const QUESTION_LIST_EVALUATION_CAP = 5_000;
/** #4428 — `questionLogs` answers at most this many logs and refuses beyond it rather than truncating. */
export const QUESTION_LOGS_LIST_CAP = 200;

/**
 * #6390 — the longest `questions(search:)` term, in Unicode code points after trimming (an emoji is one, not two
 * UTF-16 units). A longer one is BAD_USER_INPUT. No spec names the bound (Vera's FIT on #6390: tunable).
 */
export const QUESTION_SEARCH_MAX_LENGTH = 200;

/**
 * #6390 — fold text for a case-insensitive match: each code point on its own, lower-, upper- then lower-cased.
 * - Per code point, so no context rule applies (Greek final sigma: `ΟΣ` folds to `οσ`, as `Σ` and `ς` fold to `σ`).
 * - Through upper case, so a letter whose upper case expands matches its expansion (`ß` folds to `ss`).
 * - Lower case first, so a capital whose lower case expands on the way up lands on the same text (`ẞ` → `ß` → `ss`).
 * For every code point c, fold(c) = fold(upper(c)) = fold(lower(c)) and fold is idempotent (pinned over all of Unicode).
 * This is "equal up to case", not Unicode's CaseFolding table: it also joins letters that table keeps apart, such as
 * dotless `ı` with `i` (both upper-case to `I`). That only widens a match, over candidates the caller may already read.
 */
export const foldQuestionSearch = (text: string): string =>
  Array.from(text, (c) => c.toLowerCase().toUpperCase().toLowerCase()).join('');

/** True when `text` holds more than `max` code points; stops at the first one past the bound. */
function longerThanCodePoints(text: string, max: number): boolean {
  let n = 0;
  for (const _ of text) if (++n > max) return true;
  return false;
}

/**
 * #6390 — the `questions(search:)` term: trimmed at both ends and folded (`foldQuestionSearch`).
 * Null (no search) when absent, empty or whitespace only; over QUESTION_SEARCH_MAX_LENGTH code points is refused.
 */
function questionSearchTerm(search: string | null | undefined): string | null {
  const term = search?.trim() ?? '';
  if (term === '') return null;
  if (longerThanCodePoints(term, QUESTION_SEARCH_MAX_LENGTH)) {
    throw new GraphQLError(`search is longer than ${QUESTION_SEARCH_MAX_LENGTH} characters.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return foldQuestionSearch(term);
}

/** The code and title a Question returns (its `code` and `title` field resolvers read these). */
const questionCodeOf = (v: QuestionView): string => v.shown?.code ?? v.row.loc.slice(v.row.loc.lastIndexOf(':') + 1);
const questionTitleOf = (v: QuestionView): string => v.shown?.title ?? v.row.name;

/** The cap a list reads, behind one property so a test can lower it (#4428 acceptance 10). */
export const questionListBounds = { cap: (): number => QUESTION_LIST_EVALUATION_CAP, logCap: (): number => QUESTION_LOGS_LIST_CAP };

/** Reasons ride in `NodeRevision.revLabel`, so they share its cap. */
const REASON_MAX = 500;

/**
 * #4569 — a revision label cut to at most `max` UTF-16 units, never inside a surrogate pair: a lone half cannot be
 * stored, so a cut through an emoji refused a valid reason as "an unpaired UTF-16 surrogate".
 */
function clipLabel(label: string, max = REASON_MAX): string {
  if (label.length <= max) return label;
  const cut = label.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// ─── Rows ────────────────────────────────────────────────────────────────────

const QUESTION_ROW_SELECT = {
  ...NODE_APPROVAL_ROW_SELECT,
  data: true,
  role: true,
  seq: true,
  deletedAt: true,
} as const satisfies Prisma.NodeSelect;

type QuestionRow = Prisma.NodeGetPayload<{ select: typeof QUESTION_ROW_SELECT }>;

const LOG_ROW_SELECT = {
  id: true, memoryId: true, loc: true, name: true, role: true, data: true, revSeq: true, deletedAt: true,
} as const satisfies Prisma.NodeSelect;

type LogRow = Prisma.NodeGetPayload<{ select: typeof LOG_ROW_SELECT }>;

/** The evaluated question a `Question` field resolver reads. */
export interface QuestionView {
  row: QuestionRow;
  evaluation: QuestionEvaluation;
  /** What the card shows: the authenticated block, else the cache, else nothing (TAMPERED / UNVERIFIABLE). */
  shown: QuestionData | null;
  /**
   * #4428 — who the question is routed to, worked out at read and never stored: the explicit assignee
   * (followed through account merges), else the current holder of the worker that asked, else null.
   * Set by `attachEffectiveAssignees` on the read paths; undefined on a view a write holds.
   */
  effectiveAssigneeId?: string | null;
  /** The account `effectiveAssigneeId` was followed from (the stored assignee, else the worker's holder), before any merge. */
  effectiveAssigneeFromId?: string | null;
}

/** The log a `QuestionLog` field resolver reads. */
export interface QuestionLogView {
  row: LogRow;
  data: QuestionLogData;
}

/** #9576: the App's one list of default question deciders, as `setAppQuestionDeciders` and `appQuestionDeciders` return it. */
export interface AppQuestionDecidersView {
  appId: string;
  deciderIds: string[];
}

// ─── Principals and gates ────────────────────────────────────────────────────

/** The authenticated actor of this request, server-taken (§7 provenance). */
function actorOf(ctx: ContextBase): QuestionActor {
  return { userId: ctx.userId ?? null, workerId: currentActor().workerId, appId: ctx.appId ?? null };
}

/** Questions are never written under impersonation (a support session is read-only for them). */
function refuseImpersonation(ctx: Context): void {
  if (ctx.impersonation) {
    throw questionError('QUESTION_IMPERSONATION_REFUSED', 'Questions cannot be written under impersonation.');
  }
}

/**
 * #1715 — every stored id that now means the caller: their own, plus every
 * account merged into theirs (`user_merges`, transitively). Stored ids are
 * never rewritten by a merge, so each "is the caller named here?" gate asks it
 * of this set. Read on `ctx.db`, which is the transaction's client for a gate
 * re-checked inside one; memoized per request (a txCtx drops the memo).
 */
function callerIdentities(ctx: ContextBase): Promise<Set<string>> {
  if (!ctx.userId) return Promise.resolve(new Set());
  return (ctx.mergedIdentityCache ??= identitiesOf(ctx.db, ctx.userId));
}

/** #1715 — the account each id now is, for a NEW write that names users (stored records are never rewritten). */
const survivors = (db: Tx | Context['db'], ids: readonly string[]) => survivorsOf(db, ids);

/** §6.1 — the caller is one of the question's deciders: a user principal, never an App key or impersonation. */
async function isDecider(ctx: Context, d: Pick<QuestionData, 'deciders'>): Promise<boolean> {
  if (ctx.impersonation || !ctx.userId) return false;
  const ids = await callerIdentities(ctx);
  return d.deciders.some((id) => ids.has(id));
}

/**
 * The outcome of {@link checkActingDecider}: either the caller may act as a decider, or the typed refusal to throw.
 * `cause` lets a door that words its own refusal say why (#4569); the code is the same for every cause but impersonation.
 */
type DeciderCheck =
  | { ok: true }
  | { ok: false; code: 'QUESTION_NOT_DECIDER' | 'QUESTION_IMPERSONATION_REFUSED'; cause: 'impersonation' | 'not-a-person' | 'not-a-decider'; message: string };

/** One fixed message for the three checks that read the question, the log and the caller's access, so the refusal names none of them. */
const NOT_A_DECIDER_NOW = 'Only one of this question\'s deciders, acting as themselves, can do that.';
/** #4569: served for every decider act (answer, take back, amend, withdraw, approve) and every caller that is not a person acting as themselves. */
const NOT_A_PERSON = 'Only a person acting as themselves can act as a decider: not a worker or agent session, an App key or a run. Sign in as yourself, in a session bound to no worker.';

/**
 * Whether a person is behind the request and acts as themselves: not a worker or agent session, an App key or a run (#9678, the one
 * predicate {@link checkActingDecider} and `setAppQuestionDeciders` share). `appKeyId`, not `appId`, decides: a person's own
 * active-App selection sets `appId` too (appKeyCaller).
 */
function actsAsPerson(ctx: ContextBase): boolean {
  if (!ctx.userId || ctx.appKeyId || isRunPrincipal(ctx)) return false;
  const actor = currentActor();
  return actor.workerId == null && actor.agentId == null && currentActorAmbiguity() == null;
}

/**
 * The reads {@link checkActingDecider} makes about the log and the memory, behind one seam so the read side can share
 * them across the rows of a page (#4569, {@link viewerLogReadsOf}) while every door reads them live in its transaction.
 */
interface DeciderReads {
  /** The account `id` now is, through the merge-aware survivors. */
  survivorOf(id: string): Promise<string>;
  /** The App's default deciders (else the log's own) and the log's eligible deciders, as the accounts they now are. */
  logDeciders(): Promise<ReadonlySet<string>>;
  /** #9576: whether `id` (already a survivor) is a live member of the log's App now: the arm of a member a question was addressed to. */
  isAppMember(id: string): Promise<boolean>;
  /** Whether the caller can write the log's memory as themselves, with no platform-role bypass. */
  mayWriteAsSelf(): Promise<boolean>;
}

/** The reads on `ctx.db` (a door's `txCtx`, so the transaction's client), none of them kept. */
function directDeciderReads(ctx: ContextBase, log: Pick<QuestionLogData, 'defaultDeciders' | 'eligibleDeciders'>, memoryId: string): DeciderReads {
  return {
    survivorOf: async (id) => (await survivors(ctx.db, [id]))[0],
    logDeciders: async () => {
      const appList = await appDefaultDecidersOfMemory(ctx.db, memoryId);
      // #9642 (QAQW a): in a member's private-question log only the App's list are default deciders, never the log's own seed (the member):
      // the member decides an ordinary private question as the member it was addressed to, and an authorizing one only while on the App's list.
      if (await isPrivateQuestionMemory(ctx.db, memoryId)) return new Set(await survivors(ctx.db, appList));
      return new Set(await survivors(ctx.db, [...effectiveDefaultDeciders(appList, log.defaultDeciders), ...log.eligibleDeciders]));
    },
    isAppMember: (id) => isAppMemberOfMemory(ctx.db, memoryId, id),
    // The same predicate assertDecidersEligible applies, as that user.
    mayWriteAsSelf: () => canWriteToMemory(ctx.db, { workerCredential: null, userId: ctx.userId as string, roles: [] }, memoryId),
  };
}

/**
 * Whether the decider `named` on a question still stands: among the log's default or eligible deciders now, or (#9576, cor:dmo:140:05, S13)
 * a member the question was addressed to. That member decides this one question while they are still a member (and, in the
 * caller, still able to write); an authorizing question is never addressed to one, so it never takes this arm. So a REMOVED default decider who is
 * the assignee still decides that one non-authorizing question (#9576 part A: a question addressed to a member is the member's to answer,
 * whether or not they are a default decider), and only while they are an App member who can write the log; the pins are in
 * resolvers.questionRemovedDefaultDecider9678.test.ts. Shared by
 * {@link checkActingDecider} and the `awaitingMe` list, so a question is listed for exactly the people the answer door admits on this ground.
 */
async function namedDeciderStands(named: string, question: Pick<QuestionData, 'assignee' | 'authorizes'>, reads: DeciderReads): Promise<boolean> {
  const now = await reads.survivorOf(named);
  if ((await reads.logDeciders()).has(now)) return true;
  const addressed = !question.authorizes && question.assignee != null && (await reads.survivorOf(question.assignee)) === now;
  return addressed && (await reads.isAppMember(now));
}

/**
 * #4427 (cor:dmo:140:05) — whether the caller may act as a decider of `question` right now: the ONE gate
 * for every act reserved for a decider (answer, take an answer back, approve, and the decider arms of amend
 * and withdraw). Never a worker, an Agent, an App key or a run; never under impersonation; and the person
 * must still be named by the question, still be among the log's default or eligible deciders (through
 * the merge-aware survivors), and be able to write the log's memory NOW as themselves with no role bypass.
 * Read-only. A door passes {@link directDeciderReads} on its `txCtx`; `viewerMayAnswer` passes its page's shared reads.
 */
async function checkActingDecider(ctx: ContextBase, question: Pick<QuestionData, 'deciders' | 'assignee' | 'authorizes'>, reads: DeciderReads): Promise<DeciderCheck> {
  const refuse = (cause: 'not-a-person' | 'not-a-decider', message: string): DeciderCheck => ({ ok: false, code: 'QUESTION_NOT_DECIDER', cause, message });
  if (ctx.impersonation) return { ok: false, code: 'QUESTION_IMPERSONATION_REFUSED', cause: 'impersonation', message: 'Questions cannot be written under impersonation.' };
  // A person is behind the request, and no App key or headless run stands in for them. `appKeyId`, not
  // `appId`, decides: a person's own active-App selection sets `appId` too (appKeyCaller).
  if (!actsAsPerson(ctx)) return refuse('not-a-person', NOT_A_PERSON);
  const ids = await callerIdentities(ctx);
  const named = question.deciders.find((id) => ids.has(id));
  if (!named) return refuse('not-a-decider', NOT_A_DECIDER_NOW);
  if (!(await namedDeciderStands(named, question, reads))) return refuse('not-a-decider', NOT_A_DECIDER_NOW);
  if (!(await reads.mayWriteAsSelf())) return refuse('not-a-decider', NOT_A_DECIDER_NOW);
  return { ok: true };
}

/**
 * #4569 (cor:dmo:140:09) — the refusal of amend or withdraw on an answered question, which only a decider may do: it says
 * whether the caller is not acting as a person or is not one of its deciders. The code stays QUESTION_NOT_DECIDER.
 */
function answeredActRefusal(code: string, act: 'amend' | 'withdraw', check: DeciderCheck): string {
  const refusal = `${code} has an answer, so only one of its deciders may ${act} it`;
  return !check.ok && check.cause === 'not-a-person'
    ? `${refusal}, acting as themselves: not a worker or agent session, an App key or a run.`
    : `${refusal}.`;
}

/** The parent loc a question sits under: its log's loc (the question's loc minus its last segment). */
function parentLocOf(loc: string): string {
  return loc.slice(0, loc.lastIndexOf(':'));
}

/** `inner`, with each read started at most once and shared as a promise (a rejection is shared too). */
function sharedDeciderReads(inner: DeciderReads): DeciderReads {
  const survivorsById = new Map<string, Promise<string>>();
  let deciders: Promise<ReadonlySet<string>> | undefined;
  let mayWrite: Promise<boolean> | undefined;
  return {
    survivorOf: (id) => {
      let found = survivorsById.get(id);
      if (!found) survivorsById.set(id, (found = inner.survivorOf(id)));
      return found;
    },
    logDeciders: () => (deciders ??= inner.logDeciders()),
    isAppMember: (id) => inner.isAppMember(id),
    mayWriteAsSelf: () => (mayWrite ??= inner.mayWriteAsSelf()),
  };
}

const viewerLogReadTicks = new WeakMap<Context, Map<string, Promise<DeciderReads | null>>>();

/**
 * #4569 — `viewerMayAnswer` read the log, its deciders' survivors and the caller's write access once per QUESTION, so a
 * list page paid one set per row. Here the calls for one log share one set: keyed by the Context OBJECT and the log's
 * place (memory id and parent loc), each read started at most once and shared as a promise. The sharing lasts only
 * until the next microtask checkpoint: the map is dropped there, so it covers the calls made synchronously together,
 * which is how graphql-js starts the field resolvers of a list's rows, and a later read in the same request (after a
 * mutation, say) reads again. Resolves to null when the log is gone or its payload does not parse ("no", not a null in
 * the non-null field); a database error rejects every call that shares the read.
 */
function viewerLogReadsOf(ctx: Context, question: { memoryId: string; loc: string }): Promise<DeciderReads | null> {
  let tick = viewerLogReadTicks.get(ctx);
  if (!tick) {
    const fresh = new Map<string, Promise<DeciderReads | null>>();
    tick = fresh;
    viewerLogReadTicks.set(ctx, fresh);
    queueMicrotask(() => { if (viewerLogReadTicks.get(ctx) === fresh) viewerLogReadTicks.delete(ctx); });
  }
  const key = `${question.memoryId}\u0000${parentLocOf(question.loc)}`;
  const shared = tick.get(key);
  if (shared) return shared;
  const reads = logOfQuestion(ctx.db, question).then((found) => {
    const parsed = found ? questionLogDataSchema.safeParse(found.data) : null;
    return parsed?.success ? sharedDeciderReads(directDeciderReads(ctx, parsed.data, question.memoryId)) : null;
  });
  tick.set(key, reads);
  return reads;
}

/**
 * Whether the caller asked the question: the same worker, the same user, or the same bare App key.
 * The worker arm needs a person behind the request (Rook's P3-3 on #1690, the #1713 interim): a
 * pure App key may bind any session of its App, so its worker id alone proves nothing.
 */
async function isAsker(ctx: ContextBase, d: Pick<QuestionData, 'askedBy'>): Promise<boolean> {
  return isAskerWith(ctx, askerNeedsIdentities(ctx, d) ? await callerIdentities(ctx) : new Set(), d);
}

/** Whether judging {@link isAskerWith} on this row needs the caller's identities: a user-named asker the worker arm does not already settle. */
function askerNeedsIdentities(ctx: ContextBase, d: Pick<QuestionData, 'askedBy'>): boolean {
  if (ctx.userId && d.askedBy.workerId && d.askedBy.workerId === actorOf(ctx).workerId) return false;
  return !!d.askedBy.userId && !!ctx.userId;
}

/** {@link isAsker} with the caller's identities already resolved (a list judges many rows against one set). */
function isAskerWith(ctx: ContextBase, identities: ReadonlySet<string>, d: Pick<QuestionData, 'askedBy'>): boolean {
  const actor = actorOf(ctx);
  if (ctx.userId && d.askedBy.workerId && d.askedBy.workerId === actor.workerId) return true;
  // #1880 (QMC): all workers of one holder share the user, so for a worker session's credential only the worker arm counts.
  if (ctx.workerCredential) return false;
  if (d.askedBy.userId && ctx.userId && identities.has(d.askedBy.userId)) return true;
  return !d.askedBy.userId && !ctx.userId && !!d.askedBy.appId && d.askedBy.appId === ctx.appId;
}

function validateReason(reason: string): string {
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > REASON_MAX) {
    invalidQuestion([{ pointer: '/reason', message: `a reason is required, at most ${REASON_MAX} characters` }]);
  }
  return reason;
}

/** The write gate, typed (§6.1: memory writers, agents included). */
async function requireQuestionWrite(ctx: ContextBase, memoryId: string): Promise<void> {
  try {
    await requireMemoryWriteAccess(ctx, memoryId);
  } catch (error) {
    if (isAuthorizationDenial(error)) {
      throw questionError('QUESTION_FORBIDDEN', 'Asking or changing a question needs write access to its memory.');
    }
    throw error;
  }
}

/** Is the caller an `owner`-role member of the live, installed App this memory belongs to? */
async function isOwnerRoleAppMember(
  ctx: ContextBase,
  memory: { class: string; appId: string | null },
): Promise<boolean> {
  if (memory.class === 'personal' || memory.class === 'private') return false;
  if (!memory.appId || !ctx.userId || ctx.impersonation) return false;
  const member = await ctx.db.appMember.findFirst({
    // hadron-internal#125: the same owner-role condition as managesApp, so an owner row of someone outside the App's organization counts for nothing.
    where: { appId: memory.appId, ...ownerRoleOfPerson(ctx.userId), app: { deletedAt: null, uninstalledAt: null } },
    select: { userId: true },
  });
  return member !== null;
}

/**
 * The log transactions' `afterLock`: hold the caller's membership row in the
 * memory's App, and the App row, FOR SHARE before the in-transaction gate
 * re-check (#1690 review: Rook P3-1, Chip's QA P2). Without it an owner-role
 * member demoted (`ensureAppMember`) or an App uninstalled while this write
 * waits on its locks commits first, and the log is written under authority
 * already revoked. Same shape as the task gate's (`inTaskWriteTx`). A caller
 * with no such row locks nothing, and the gate decides on its other arms.
 */
function holdAppOwnerRow(ctx: Context, memoryId: string) {
  return async (tx: Tx): Promise<void> => {
    if (!ctx.userId) return;
    await tx.$queryRaw`
      SELECT 1 FROM app_members m
      JOIN memories mem ON mem.app_id = m.app_id
      JOIN apps a ON a.id = m.app_id
      WHERE mem.id = ${memoryId} AND m.user_id = ${ctx.userId}
      FOR SHARE OF m, a`;
  };
}

// ─── The outer entry protocol (#1777, D1777-entry) ───────────────────────────

/**
 * Attempts an owner makes before it answers `NODE_WRITE_CONFLICT`: the entry protocol's own finite bound, chosen here and
 * not spec law (cor:dmo:140:02 forbids only a code issued twice or reused, which no attempt can do: a drifted attempt rolls
 * back whole). It is NOT the wrapper's three-attempt ownership-drift loop, which retries `AuthorityScopeChanged` only.
 */
const QUESTION_ENTRY_MAX_ATTEMPTS = 4;

/** What an owner declares before its transaction starts: the address keys P of its writes, and (ask only) the candidate loc they were planned for. */
interface EntryPlan {
  /** The locs whose `(memoryId, loc)` advisory keys the owner's writes take; empty when the target is already gone and the locked read will refuse. */
  keys: readonly string[];
  /** askQuestion: the loc of the question the plan was made for; the locked allocation must still name it. */
  candidate?: string;
  /** askQuestion by App (#9675): the log the plan found at `questions`. */
  logId?: string;
  /** askQuestion by App (#9675): the plan found no log at `questions`; the ask makes it, in its own transaction. */
  createsLog?: true;
}

/** Thrown by an owner's body, after its rows are locked and before its first write, when the locked rows are no longer what its plan declared. */
class QuestionEntryDrift extends Error {}

function entryDrift(): never {
  throw new QuestionEntryDrift('question entry plan drifted');
}

/**
 * Every Question owner enters through here. Its COMPLETE advisory plan is taken in `afterAnchors`, which runs after the
 * authority anchors and before ANY row lock: the channel-host key C, then the address keys P of the writes it will make, in the
 * one resolved-key order (`acquireLockSet`). Only then do the wrapper's owner/actor/memory rows and the owner's own log and
 * question rows follow, so no outer owner ever takes C or P beneath M or N (findings:authorized-tx-advisory-keys-before-rows).
 * C is an advisory key, not a row fence: the rows are still locked and every post-wait check still runs.
 *
 * `plan` reads the world WITHOUT reserving anything. The body proves, under its row locks and before its first write, that the
 * locked rows are the planned ones, or throws {@link entryDrift}: the whole attempt (counter, code, revision, event, deferred
 * effect) rolls back and the next one plans afresh in a new transaction, up to {@link QUESTION_ENTRY_MAX_ATTEMPTS}. Exhaustion
 * is the existing retryable `NODE_WRITE_CONFLICT` (the stale-revision refusal's code), never a new one. A deadlock victim is the
 * existing `MEMORY_WRITE_CONFLICT` (#1753). Only drift is retried: a missing, forbidden or invalid state is refused at once.
 */
async function withQuestionEntry<T>(
  ctx: Context,
  memoryId: string,
  plan: () => Promise<EntryPlan>,
  authorize: (txCtx: ContextBase) => Promise<void>,
  write: (tx: Tx, txCtx: ContextBase, planned: EntryPlan) => Promise<T>,
  options: { afterLock?: (tx: Tx) => Promise<void>; timeout?: number; advisory?: (tx: Tx, planned: EntryPlan) => Promise<void> } = {},
): Promise<T> {
  const { advisory, ...passOn } = options;
  return mapDeadlockToWriteConflict(memoryId, async () => {
    for (let attempt = 0; attempt < QUESTION_ENTRY_MAX_ATTEMPTS; attempt++) {
      const planned = await plan();
      try {
        return await withAuthorizedMemoryTx(ctx, memoryId, [], authorize, (tx, txCtx) => write(tx, txCtx, planned), {
          ...passOn,
          afterAnchors: async (tx) => {
            await lockEdgeEndpointMemories(tx, [memoryId]);
            await acquireLockSet(tx, planned.keys.map((loc) => ({ memoryId, loc })));
            await advisory?.(tx, planned); // #9675: advisory only, before every row lock, like the keys above
          },
        });
      } catch (error) {
        if (error instanceof QuestionEntryDrift) continue;
        throw error;
      }
    }
    throw new GraphQLError(
      'NODE_WRITE_CONFLICT: the question log kept changing while this waited. Reload and retry.',
      { extensions: { code: 'NODE_WRITE_CONFLICT' } },
    );
  });
}

/**
 * {@link lockLogShared} at the planned loc, for a door whose plan holds only the QUESTION's own key. A move of the whole log takes the
 * log's key and its ancestors', never a descendant's, so it can land after {@link requirePlannedQuestionLoc}'s read and before the log's
 * row lock; the log then refuses as missing at the planned loc. That refusal is judged again here: if the question's loc changed, it is
 * drift (plan again); a log that is really missing is still refused.
 */
async function lockPlannedLogShared(tx: Tx, target: { id: string; memoryId: string }, planned: EntryPlan, ref: string): ReturnType<typeof lockLogShared> {
  try {
    return await lockLogShared(tx, { memoryId: target.memoryId, loc: planned.keys[0] }, ref);
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions?.code === 'QUESTION_LOG_NOT_FOUND') await requirePlannedQuestionLoc(tx, target, planned);
    throw error;
  }
}

/**
 * Before the log is locked by the PLANNED loc: a log that moved took its questions' locs with it, so the planned loc may hold no
 * log at all and the locked read would refuse as a missing log instead of retrying. Read the question's loc now; a changed loc is
 * drift (plan again), a node that is gone is left to the locked read's own refusal.
 */
async function requirePlannedQuestionLoc(tx: Tx, target: { id: string }, planned: EntryPlan): Promise<void> {
  const now = await tx.node.findUnique({ where: { id: target.id }, select: { loc: true } });
  if (now && now.loc !== planned.keys[0]) entryDrift();
}

/** The live loc of a node the owner resolved earlier, read without a lock for the plan; a node that is gone keeps its resolved loc and is refused under the lock. */
async function plannedLoc(ctx: Context, target: { id: string; loc: string }): Promise<string> {
  const row = await ctx.db.node.findUnique({ where: { id: target.id }, select: { loc: true } });
  return row?.loc ?? target.loc;
}

/**
 * The log gate, typed (§6.1): memory MANAGE, which admits platform admins, or
 * an `owner`-role member of the App the memory belongs to. The second arm is
 * Holger's ruling replacing the strict one (team chat #7790, Ada #7821): an
 * owner-role AppMember has the same rights as `App.ownerUserId`, so whoever
 * manages the App sets who decides in its memories (cor:acl:010:01).
 * Identity-scoped, so never under impersonation, and never for a personal or
 * private memory (cor:acl:010:02). With `concealRef`, a caller who cannot even
 * open the memory's record is answered as if it did not exist (#1316) —
 * decided on the raw denial, before it is typed.
 */
async function requireLogManage(ctx: ContextBase, memoryId: string, concealRef?: string): Promise<void> {
  const memory = await ctx.db.memory.findUniqueOrThrow({
    where: { id: memoryId },
    select: { id: true, class: true, userId: true, organizationId: true, ownerUserId: true, appId: true, userMemoryOfAgentId: true, createdBy: true },
  });
  const gate = async () => {
    // hadron-internal#88: a chat holding's log is its creator's alone; no App-owner arm reaches it first.
    if (isUserHolding(memory) && !userHoldingCreatorMayRead(ctx, memory)) throw authorizationDenied();
    if (await isOwnerRoleAppMember(ctx, memory)) return;
    await requireMemoryManageAccess(ctx, memory);
  };
  try {
    if (concealRef === undefined) await gate();
    else await concealUnreadableDenial(ctx, memoryId, concealRef, gate);
  } catch (error) {
    if (isAuthorizationDenial(error)) {
      throw questionError('QUESTION_FORBIDDEN', "Creating a question log or changing its deciders needs management rights on the memory.");
    }
    throw error;
  }
}

// #5168: neither miss quotes or relays the caller's ref (their own text, possibly a pasted secret).
const questionMissing = (_ref: string) => questionError('QUESTION_NOT_FOUND', 'Question not found');
const logMissing = (_ref: string) => questionError('QUESTION_LOG_NOT_FOUND', 'Question log not found');

/** Resolve a ref to a live, readable node of `role`, or the typed miss (no existence oracle). */
async function resolveGovernedNode(
  ctx: Context,
  ref: string,
  role: string,
  missing: (ref: string) => GraphQLError,
): Promise<{ id: string; memoryId: string; loc: string }> {
  let id: string;
  try {
    ({ id } = await resolveNodeRefForCaller(ctx, ref));
  } catch (error) {
    if (error instanceof NodeNotFoundError) throw missing(ref);
    throw error;
  }
  const node = await ctx.db.node.findUnique({ where: { id }, select: { id: true, memoryId: true, loc: true, role: true, deletedAt: true } });
  if (!node || node.deletedAt || node.role !== role || !(await isMemoryReadableCached(ctx, node.memoryId))) throw missing(ref);
  return node;
}

/** #9642: a question the caller reaches: through the memory's read gate, or (`asker`) as the asker of a private question. */
interface QuestionTarget { id: string; memoryId: string; loc: string; asker: boolean }

/** #9642: the node a ref names with no read gate, for the private-question arm alone, which judges it at once; any miss is null. */
async function nodeIdNamedBy(ctx: Context, ref: string): Promise<string | null> {
  try {
    return (await resolveNodeRef(ctx.db, ref)).id;
  } catch (error) {
    if (error instanceof NodeNotFoundError || refNamesNothing(error, { ambiguousNamesNothing: true })) return null;
    throw error;
  }
}

/**
 * #9642 (Xabat's conditions 1, 3): resolve a question for a question operation. A caller who may read its memory reaches it as
 * before; otherwise the ONE predicate {@link mayReadPrivateQuestion} decides whether they are the asker of this private question.
 * Anyone else gets the same QUESTION_NOT_FOUND as for a question that does not exist.
 */
async function resolveQuestionForCaller(ctx: Context, ref: string): Promise<QuestionTarget> {
  try {
    return { ...(await resolveGovernedNode(ctx, ref, QUESTION_ROLE, questionMissing)), asker: false };
  } catch (error) {
    if (!(error instanceof GraphQLError && error.extensions.code === 'QUESTION_NOT_FOUND')) throw error;
  }
  const id = await nodeIdNamedBy(ctx, ref);
  if (id == null || !(await mayReadPrivateQuestion(ctx, id))) throw questionMissing(ref);
  const node = await ctx.db.node.findUnique({ where: { id }, select: { id: true, memoryId: true, loc: true } });
  if (!node) throw questionMissing(ref);
  return { ...node, asker: true };
}

/** #9642: the asker's gate, as a refusal: a caller who is no longer the asker gets the answer of a missing question. */
async function requirePrivateAsker(ctx: ContextBase, nodeId: string, ref: string): Promise<void> {
  if (!(await mayReadPrivateQuestion(ctx, nodeId))) throw questionMissing(ref);
}

/** The write gate of a door on `target`: the memory's writers, or (asker arm) the private question's asker. */
function questionTargetGate(target: QuestionTarget, ref: string): (c: ContextBase) => Promise<void> {
  return target.asker ? (c) => requirePrivateAsker(c, target.id, ref) : (c) => requireQuestionWrite(c, target.memoryId);
}

/** The `writeNodeCore` options that let the asker of a private question write it: the door's own gate stands in for the memory's. */
function askerWriteOptions(target: QuestionTarget, ref: string) {
  return target.asker
    ? { doorWriteGate: { kind: 'question' as const, target: { memoryId: target.memoryId, loc: target.loc, nodeId: target.id }, authorize: (c: ContextBase) => requirePrivateAsker(c, target.id, ref) } }
    : {};
}

/** #9642: whether the memory is where private questions live (a member's personal memory in an App). */
async function isPrivateQuestionMemory(db: Pick<Tx, 'memory'>, memoryId: string): Promise<boolean> {
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { class: true, appMemberHolding: true, appId: true } });
  return !!memory && isPrivateQuestionPlace(memory);
}

/**
 * #9739 (c): the member whose private questions the memory holds, or null for any other memory, read once per memory and request:
 * a page of questions reads each memory once, not once per question, and the next request reads it again. Keyed by the
 * request's context object, which GraphQL and MCP build anew per request (as `memoryReadCache`; pinned by
 * resolvers.privateAskPart2_9739.test.ts, #9933). Read-only surfaces only (the `private` field and a log's shown deciders); a write
 * judges the place inside its own transaction.
 *
 * A context whose `db` is a transaction (#9933): the transaction's context is a copy (`{ ...ctx, db: tx }`, as `withoutRequestCaches`
 * makes one), a new object with an entry of its own, so it neither reads nor writes the request's entry and its entry is collected with
 * it. A context whose `db` is swapped in place is no copy, so an entry also remembers the client it read through: a different `db`
 * starts an empty entry, and an answer read inside a transaction is never reused past it.
 */
const privateMemberReads = new WeakMap<object, { db: unknown; reads: Map<string, Promise<string | null>> }>();
function privateQuestionMemberOf(ctx: ContextBase, memoryId: string): Promise<string | null> {
  let entry = privateMemberReads.get(ctx);
  if (!entry || entry.db !== ctx.db) { entry = { db: ctx.db, reads: new Map() }; privateMemberReads.set(ctx, entry); }
  const { reads } = entry;
  let read = reads.get(memoryId);
  if (!read) {
    // A personal memory always has its user (chk_personal_visibility_user), so null here means "not a private place".
    read = ctx.db.memory.findUnique({ where: { id: memoryId }, select: { class: true, appMemberHolding: true, appId: true, userId: true } })
      .then((memory) => (memory && isPrivateQuestionPlace(memory) ? memory.userId : null));
    reads.set(memoryId, read);
    // A rejection is not an answer: drop it so a one-shot fault is not replayed for the rest of the request (as isMemoryReadableCached).
    read.catch(() => { if (reads.get(memoryId) === read) reads.delete(memoryId); });
  }
  return read;
}

/**
 * #9739 (a), cor:dmo:140:05: a private log shows its member alone as its default deciders; any other log, the App's one list when
 * it has one, else its own (#9576). Only what the log shows: who may answer is judged by the answer check, unchanged.
 */
async function shownDefaultDeciders(ctx: ContextBase, v: QuestionLogView): Promise<string[]> {
  const member = await privateQuestionMemberOf(ctx, v.row.memoryId);
  if (member) return [member];
  return effectiveDefaultDeciders(await appDefaultDecidersOfMemory(ctx.db, v.row.memoryId), v.data.defaultDeciders);
}

/**
 * #9576 (cor:dmo:140:05; Holger's QAQA to QAQC): the ONE check for addressing a question to a member, run by `askQuestion`, which
 * GraphQL, MCP, the CLI's `--assignee` and the portal all call. Refused, each with its own code and a message that names nobody:
 * a question that grants an authorization, for a member who is not a default decider (a standing rule, Holger's QAQW a: only the
 * default deciders decide it, or an agent could choose who authorizes its own request); a user who is not a live member of the App (so a
 * worker, an Agent, an App key, a person outside the App and a memory with no App all land here, with no oracle between them); a
 * member who cannot write the log's memory (QAQC: the ask is refused, and says why).
 */
async function requireAddressable(txCtx: ContextBase, memoryId: string, userId: string, authorizes: boolean, defaults: readonly string[]): Promise<void> {
  if (defaults.includes(userId)) return; // a default decider is no further member: judged by the decider check that follows
  if (authorizes) {
    throw questionError('QUESTION_AUTHORIZING_NOT_ADDRESSABLE', 'A question that authorizes something can only be decided by the App\'s default deciders: it cannot be addressed to a further member.');
  }
  const notAddressable = () => questionError('QUESTION_ASSIGNEE_NOT_MEMBER', ASSIGNEE_NOT_ADDRESSABLE);
  if (!(await isAppMemberOfMemory(txCtx.db, memoryId, userId))) throw notAddressable();
  if (!(await canWriteToMemory(txCtx.db, { workerCredential: null, userId, roles: [] }, memoryId))) {
    // #9678 (5): "a member who cannot write" is told apart from "not a member" only to a caller who manages the App's membership;
    // to any other log writer the two answer alike, so a user id cannot be probed for membership.
    if (!(await callerManagesAppOfMemory(txCtx, memoryId))) throw notAddressable();
    throw questionError('QUESTION_ASSIGNEE_CANNOT_WRITE', 'That member cannot write the question log\'s memory, so they cannot decide a question there: a decider is a user who can write it.');
  }
}

/** The one refusal a log writer who does not manage the App gets for an assignee who is not a member or cannot write the log (#9678, 5). */
const ASSIGNEE_NOT_ADDRESSABLE = 'A question can be addressed only to a member of the App who can write the question log\'s memory.';

/** Whether the caller manages the App of `memoryId` (the memberships' manager, as `setAppQuestionDeciders` judges it); false for a memory with no App. */
async function callerManagesAppOfMemory(txCtx: ContextBase, memoryId: string): Promise<boolean> {
  const appId = await appIdOfMemory(txCtx.db, memoryId);
  if (!appId) return false;
  const app = await txCtx.db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { id: true, organizationId: true, ownerUserId: true } });
  return !!app && managesApp(txCtx as Parameters<typeof managesApp>[0], app);
}

/**
 * #3161 / cor:dmo:130:09: each named decider is a live user who can write the log's memory
 * now. Reuse the canonical write gate as that user, with no platform-admin role bypass,
 * on the door's `txCtx`, whose `db` is the transaction's client (never the pooled client or a request's cached read map).
 */
async function assertDecidersEligible(txCtx: ContextBase, memoryId: string, userIds: readonly string[]): Promise<void> {
  for (const userId of userIds) {
    const user = await txCtx.db.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
    const writable = user && !user.deletedAt &&
      await canWriteToMemory(txCtx.db, { workerCredential: null, userId, roles: [] }, memoryId);
    if (!writable) {
      throw questionError(
        'QUESTION_DECIDER_NOT_ELIGIBLE',
        `User ${userId} cannot be a decider here: a decider is a user who can write the question log's memory.`,
        { userId },
      );
    }
  }
}

/** Whether two lists name the same people, whatever their order. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}

function uniqueIds(ids: readonly string[], pointer: string): string[] {
  const out = [...new Set(ids)];
  if (out.length !== ids.length) invalidQuestion([{ pointer, message: 'a user is listed twice' }]);
  if (out.length > MAX_DECIDERS) invalidQuestion([{ pointer, message: `at most ${MAX_DECIDERS} users` }]);
  return out;
}

/**
 * Where a question log may live (§3.4, Q5): not a system memory, an anonymous per-user one, an encrypted one or a git-mirrored one.
 * Read under the memory's FOR SHARE anchor, which a mirror attach and an encryption (each FOR UPDATE on this row) wait on, so
 * neither can land between this read and the commit (§3.2, §5.4). Shared by `createQuestionLog` and the first ask by App (#9675).
 */
async function assertMemoryHoldsLog(tx: Tx, memoryId: string): Promise<void> {
  const memory = await tx.memory.findUniqueOrThrow({
    where: { id: memoryId },
    select: { isEncrypted: true, source: true, class: true, userId: true, userMemoryOfAgentId: true },
  });
  // Rook's §10 P2 on #1690: an agent's definition memory is not a
  // question home (§3.4 uses personal and App memories), and
  // restoreRevision rewrites a system memory wholesale: it would
  // resurrect a withdrawn question as OPEN and erase later ones.
  if (memory.class === 'system') throw questionError('QUESTION_LOG_SYSTEM_MEMORY', 'A question log cannot live in a system memory (an agent\'s definition, which a snapshot restore rewrites).', { memoryId });
  // Rook's P3-1: an anonymous per-user memory is encrypted wholesale on
  // its promotion (linkMemoryToUser), a path outside the §5.4 pairing.
  if (memory.userMemoryOfAgentId && !memory.userId) throw questionError('QUESTION_LOG_ANONYMOUS_MEMORY', 'A question log cannot live in an anonymous memory (its promotion may encrypt every node).', { memoryId });
  if (memory.isEncrypted) throw questionError('QUESTION_LOG_ENCRYPTED', 'A question log cannot live in an encrypted memory (a question is verified by re-rendering its plaintext).', { memoryId });
  if (memory.source) throw questionError('QUESTION_LOG_MIRRORED', 'A question log cannot live in a git-mirrored memory (a mirror could forge questions).', { memoryId });
}

/**
 * #9675 (cor:dmo:140:01, :05; QARK = a): the first ask by App, when the App has no log at `questions`: make the log "Questions"
 * there, and the App's list of default deciders if it has none, in the transaction of the question. Under the App row FOR NO KEY UPDATE
 * (`setAppQuestionDeciders` takes the App row FOR UPDATE, which conflicts with it), so two first asks, or a first ask and a manager's list, never write two lists;
 * the address key on `questions` already made two first asks wait, and the one that waited finds the log and plans again.
 *
 * The asker is gated by the caller's write check (whoever can write the shared memory), not the manager gate of `createQuestionLog`:
 * that is the point of the issue. What the asker cannot do is choose who decides: the list is read from the App's own rows.
 */
async function createFirstLogOfApp(
  tx: Tx,
  txCtx: ContextBase,
  ctx: Context,
  home: AskAppHome,
  effects: Array<() => void>,
): Promise<{ row: LogRow; data: QuestionLogData }> {
  const { memoryId } = home;
  // The App row FOR NO KEY UPDATE first, directly (#9723 items 4, 11: not FOR SHARE and an update later, which is a lock upgrade, and
  // two askers holding FOR SHARE would each wait on the other's upgrade; #9860: not FOR UPDATE, see below). An uninstall (FOR UPDATE on
  // this row) commits before this or after it, and the read below refuses an uninstalled App. A demotion that finished before this ask
  // is seen by the owners read; one that runs at the same moment may go either way, and no fence is claimed for it (item 5, Victor's
  // ruling on cor:dmo:140:01: the list is the owners as the first ask finds them, and a later demotion does not edit it). Every other
  // holder of the App row except a FOR KEY SHARE holder (below) conflicts with FOR NO KEY UPDATE, so the fence against them is the one FOR
  // UPDATE gave: the FOR SHARE holders (`holdAppOwnerRow`), the FOR UPDATE holders (an uninstall, `setAppQuestionDeciders`), and the other
  // FOR NO KEY UPDATE holders (`workerName.ts`, `resolvers.helpers.agentInstall.ts` twice, `grants/agentInstallDeparture.ts`); this list is
  // the holders as of writing, not a promise about later ones. It is not FOR UPDATE because that also
  // conflicts with FOR KEY SHARE, which every insert of a row with a foreign key to `apps` holds to commit: a first ask would wait behind
  // those inserts and block them. FOR NO KEY UPDATE leaves them alone (the key of the row does not change; `app.update` below takes this
  // same lock, so there is no upgrade), which has a price: an insert of an owner or a member (an `app_members` row) is not ordered
  // against this ask's owners read, as a demotion is not (above): the list is the owners as the ask finds them. The question for a cycle
  // is the reverse of "who waits for the ask": an insert that no longer waits for this ask (its FOR KEY SHARE does not conflict), and
  // then takes a conflicting FOR SHARE or FOR UPDATE on this same App row while this ask waits on that insert's transaction. The review
  // of #9866 found no such path in this ask's lock set (the seat's finding, in https://github.com/amalitlab/amalit-server/pull/9866, read
  // from the code, not a proof).
  await tx.$queryRaw`SELECT 1 FROM apps WHERE id = ${home.appId} FOR NO KEY UPDATE`;
  const app = await tx.app.findFirst({
    where: { id: home.appId, deletedAt: null, uninstalledAt: null },
    select: { id: true, organizationId: true, ownerUserId: true, createdBy: true, questionDefaultDeciders: true },
  });
  if (!app) throw logMissing(home.appId);
  // #9723 item 8: `home.memoryId` was picked before this transaction. A pick that moved since (a worklog root made in another team
  // space, a team space added or removed) is not written to: the attempt rolls back whole and the caller asks again, re-resolving.
  if ((await resolveAppSharedMemoryId(tx, app.id)) !== memoryId) entryDrift();
  // Someone made the log while this waited: plan again and ask in it.
  const there = await tx.node.findFirst({ where: { memoryId, loc: APP_QUESTIONS_LOC, deletedAt: null }, select: { role: true } });
  if (there?.role === QUESTION_LOG_ROLE) entryDrift();
  await assertMemoryHoldsLog(tx, memoryId);
  const occupied = await tx.node.findFirst({
    where: { memoryId, OR: [{ loc: APP_QUESTIONS_LOC }, { loc: { startsWith: escapePrismaLikePattern(`${APP_QUESTIONS_LOC}:`) } }] },
    select: { loc: true },
  });
  if (occupied) {
    throw questionError('QUESTION_LOG_EXISTS', `"${occupied.loc}" already holds a node (or a deleted one) at or under "${APP_QUESTIONS_LOC}"; the first question needs it empty to make its log.`, { loc: occupied.loc });
  }
  // A stored list with nobody alive in it is no list (the same as an empty one), so the first ask replaces it and the audit keeps it as `before`.
  const stored = await survivors(tx, app.questionDefaultDeciders);
  const anyoneAlive = stored.length > 0 && (await tx.user.count({ where: { id: { in: stored }, deletedAt: null } })) > 0;
  let defaults = anyoneAlive ? stored : [];
  if (defaults.length === 0) {
    defaults = await firstDeciders(tx, app, (userId) => canWriteToMemory(txCtx.db, { workerCredential: null, userId, roles: [] }, memoryId));
    if (defaults.length === 0) {
      throw questionError('QUESTION_NO_DECIDERS', 'This App has no default deciders, and none could be chosen to start with: no owner of the App (for an organization\'s App, none with the owner role, and no creator who is still a member) can write its shared memory. Ask a manager of this App to choose them (setAppQuestionDeciders) before a question can be asked.');
    }
    await tx.app.update({ where: { id: app.id }, data: { questionDefaultDeciders: defaults } });
    // No actor: nobody chose this list (the asker did not), and `before` is what the App stored, even a list whose people are all gone.
    await tx.appQuestionDeciderAudit.create({
      data: {
        id: generateId(), appId: app.id, actorId: null, op: 'auto', before: app.questionDefaultDeciders, after: defaults,
        reason: 'Set automatically with the first question asked in the App (#9675): the owner of a person\'s App, or the owner-role members of an organization\'s App.',
      },
    });
  }
  await assertDecidersEligible(txCtx, memoryId, defaults);
  const data: QuestionLogData = questionLogDataSchema.parse({
    codec: QUESTION_LOG_CODEC, kind: 'question.log', prefix: DEFAULT_QUESTION_PREFIX, lastCode: 0,
    defaultDeciders: defaults, eligibleDeciders: [], purges: [],
    lastAction: { op: 'create', by: actorOf(ctx), at: new Date().toISOString(), reason: null },
  });
  const name = 'Questions';
  const node = await writeNodeCore(
    {
      memoryId, loc: APP_QUESTIONS_LOC, name, role: QUESTION_LOG_ROLE, nodeType: 'info',
      ...logContentOf(name, data),
      description: null, contentType: null, alias: null, tags: [], llmModel: null, aiAgent: null,
      isLink: false, objectType: null, edges: [],
    },
    txCtx,
    'create',
    { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' }, ownsKind: 'question', governedContext: 'node-write', transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) } },
  );
  const row = await tx.node.findUniqueOrThrow({ where: { id: (node as { id: string }).id }, select: LOG_ROW_SELECT });
  return { row, data };
}

// ─── Log helpers ─────────────────────────────────────────────────────────────

function parseLogData(row: LogRow): QuestionLogData {
  const parsed = questionLogDataSchema.safeParse(row.data);
  // A log is written only by its doors; an unparseable one is a server fault, loudly.
  if (!parsed.success) throw new Error(`question log ${row.id} has an invalid payload`);
  return parsed.data;
}

/**
 * Lock the log row (`FOR NO KEY UPDATE`, the allocator lock) and re-read it
 * live, in `memoryId`. With `expectedRevision` (a door that revises the log),
 * the token is checked first and drift reconciled after, as for a question
 * ({@link lockQuestion}).
 */
async function lockLog(tx: Tx, logId: string, memoryId: string, ref: string, expectedRevision?: number): Promise<{ row: LogRow; data: QuestionLogData }> {
  // The channel-host key before the first row lock, as createLog takes it: the drift
  // reconcile below writes a revision that may name a worker (F(W)), and writeNodeCore
  // asks for this key only after, which closes a cycle through the root-seq key (#2805).
  await lockEdgeEndpointMemories(tx, [memoryId]);
  await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${logId} FOR NO KEY UPDATE`;
  const seen = await tx.node.findUnique({ where: { id: logId }, select: LOG_ROW_SELECT });
  if (!seen || seen.deletedAt || seen.memoryId !== memoryId || seen.role !== QUESTION_LOG_ROLE) throw logMissing(ref);
  if (expectedRevision !== undefined) requireRevision(seen, expectedRevision, 'log');
  // Every path, not only the OCC one (Rook's P3-2 on #1690): the counter write
  // that follows asks for a fingerprint refresh, which would otherwise absorb
  // any earlier unrevisioned change to the log, defaultDeciders included,
  // with no revision recording it (Q6).
  await ensureCurrentNodeRevisionInTransaction(tx, logId, { expectedMemoryId: memoryId });
  const row = await tx.node.findUniqueOrThrow({ where: { id: logId }, select: LOG_ROW_SELECT });
  return { row, data: parseLogData(row) };
}

/** The log a question belongs to: its parent loc. */
async function logOfQuestion(db: Pick<Tx, 'node'>, question: { memoryId: string; loc: string }): Promise<LogRow | null> {
  const cut = question.loc.lastIndexOf(':');
  if (cut <= 0) return null;
  const row = await db.node.findUnique({
    where: { loc_memoryId: { loc: question.loc.slice(0, cut), memoryId: question.memoryId } },
    select: LOG_ROW_SELECT,
  });
  return row && !row.deletedAt && row.role === QUESTION_LOG_ROLE ? row : null;
}

/**
 * #4427 — the question's log, locked `FOR SHARE` and read live, for a door that judges a decider against it
 * (answer, take back, and the decider arms of amend and withdraw). Lock order, the file's rule: the
 * edge-endpoint key, then the LOG row, then the QUESTION row ({@link lockQuestion}), never the reverse. A
 * concurrent change of the log's deciders (`FOR NO KEY UPDATE`) therefore waits for the act, or the act
 * sees the new list; a decider removed a moment ago cannot slip an answer in.
 */
async function lockLogShared(tx: Tx, target: { memoryId: string; loc: string }, ref: string): Promise<{ row: LogRow; data: QuestionLogData }> {
  const found = await logOfQuestion(tx, target);
  if (!found) throw logMissing(ref);
  await lockEdgeEndpointMemories(tx, [target.memoryId]);
  await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${found.id} FOR SHARE`;
  const row = await tx.node.findUnique({ where: { id: found.id }, select: LOG_ROW_SELECT });
  // The parent was found by loc BEFORE the lock; a log moved or replaced in between must not pass on its id alone,
  // so the row is checked at the loc the question's own loc names, under the lock.
  if (!row || row.deletedAt || row.memoryId !== target.memoryId || row.role !== QUESTION_LOG_ROLE || row.loc !== parentLocOf(target.loc)) throw logMissing(ref);
  return { row, data: parseLogData(row) };
}

/**
 * The locked question must still sit under the locked log: its parent loc is the log's loc. {@link lockLogShared}
 * found the log by the question's loc BEFORE the question row was locked, so this closes the gap for every door that
 * judges a decider against the log (answer, take back, amend, withdraw).
 */
function requireInLog(question: { loc: string }, log: { row: { loc: string } }, ref: string): void {
  if (parentLocOf(question.loc) !== log.row.loc) throw logMissing(ref);
}

function logContentOf(name: string, data: QuestionLogData) {
  return {
    content: renderQuestionLog(name, data),
    abstract: `Decision log: codes ${data.prefix}A, ${data.prefix}B, … issued in sequence, never reused.`,
    data: data as unknown as Record<string, unknown>,
    properties: { prefix: data.prefix } as Record<string, unknown>,
  };
}

// ─── Question helpers ────────────────────────────────────────────────────────

/**
 * Lock the question row, check the caller's OCC token against the revision
 * they read, then reconcile any unrevisioned drift as its own revision
 * (#1323) and re-read. The door's write then guards on the reconciled
 * revision: left to `writeNodeCore`, the reconcile would move `revSeq` past
 * its compare-and-swap and roll back with the refusal, so a question with
 * harmless drift could never be changed again. Drift that alters what the
 * question renders evaluates TAMPERED and is refused by the caller.
 */
async function lockQuestion(tx: Tx, id: string, memoryId: string, ref: string, expectedRevision?: number): Promise<QuestionRow> {
  await lockEdgeEndpointMemories(tx, [memoryId]); // before any row lock or fence write, as lockLog (#2805)
  await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR UPDATE`;
  const seen = await tx.node.findUnique({ where: { id }, select: { memoryId: true, role: true, deletedAt: true, revSeq: true } });
  if (!seen || seen.deletedAt || seen.memoryId !== memoryId || seen.role !== QUESTION_ROLE) throw questionMissing(ref);
  if (expectedRevision !== undefined) requireRevision(seen, expectedRevision, 'question');
  await ensureCurrentNodeRevisionInTransaction(tx, id, { expectedMemoryId: memoryId });
  return tx.node.findUniqueOrThrow({ where: { id }, select: QUESTION_ROW_SELECT });
}

/** #9678: `what` names the node the revision is of, so a stale log revision does not say "question". */
function requireRevision(row: { revSeq: number }, expectedRevision: number, what: 'log' | 'question'): void {
  if (row.revSeq !== expectedRevision) {
    throw new GraphQLError(
      `NODE_WRITE_CONFLICT: the ${what} is at revision ${row.revSeq}, not ${expectedRevision}. Reload and retry.`,
      { extensions: { code: 'NODE_WRITE_CONFLICT', currentRevision: row.revSeq } },
    );
  }
}

async function evaluateRows(db: Pick<Tx, 'nodeRevision'>, rows: QuestionRow[]): Promise<QuestionView[]> {
  // Question logs never live in encrypted memories (§5.4), so every field is plaintext.
  const snapshots = await loadApprovedSnapshots(db as Tx, rows);
  // #1715: each approver's merge-aware identities, once per distinct approver.
  const approvers = [...new Set(rows.map((r) => r.approvedBy).filter((id): id is string => id != null))];
  const identities = new Map(await Promise.all(approvers.map(async (id) => [id, await identitiesOf(db as Tx, id)] as const)));
  return rows.map((row) => {
    const snaps = snapshots.get(row.id);
    const evaluation = evaluateQuestion(
      row as QuestionNodeRow,
      snaps ? snaps.map((snap) => ({ title: snap.name, abstract: snap.abstract, content: snap.content })) : null,
      row.approvedBy ? identities.get(row.approvedBy) : undefined,
    );
    const cached = evaluation.question ? null : questionDataSchema.safeParse(row.data);
    return { row, evaluation, shown: evaluation.question ?? (cached?.success ? cached.data : null) };
  });
}

/** The states no door writes to: corrupt evidence, and withdrawn. One set, read by {@link requireWritable} and `viewerMayAnswer`. */
const BLOCKED_STATES: ReadonlySet<string> = new Set(['TAMPERED', 'UNVERIFIABLE', 'WITHDRAWN']);

/**
 * Refuse a door write on a question whose state forbids it: corrupt evidence
 * first (§5.5 precedence), then the terminal states.
 */
function requireWritable(view: QuestionView): QuestionData {
  const { state, question } = view.evaluation;
  if (!question || BLOCKED_STATES.has(state)) {
    if (question && state === 'WITHDRAWN') throw questionError('QUESTION_WITHDRAWN', `${question.code} was withdrawn.`, { questionCode: question.code });
    throw questionError(
      'QUESTION_INVALID',
      `This question is ${state} and cannot be changed through the question operations; run verifyQuestion for the findings.`,
      { state },
    );
  }
  return question;
}

/**
 * #4429 (S5) — the gate `approveNode` runs inside the approval transaction on a question, on the already locked row.
 * A question is approved by one of its deciders only: the same {@link checkActingDecider} the answer doors use, on a question
 * that has an answer to approve. Refusals are typed (`QUESTION_WITHDRAWN`, `QUESTION_INVALID` for a state no door writes to,
 * `QUESTION_NOT_DECIDER`, `QUESTION_IMPERSONATION_REFUSED`, `QUESTION_NOT_ANSWERED`) and nothing is stamped. Any tier may be
 * approved (spec cor:dmo:140:05); the evaluation decides what the approval counts for (cor:dmo:140:08).
 *
 * Lock order: the question row is already held by the approval, so this reads the log with a plain read and never locks it
 * ("a log lock is never taken while a question row is held").
 */
export function questionApprovalGate(txCtx: ContextBase): (tx: Tx, node: { id: string; memoryId: string }) => Promise<void> {
  return async (tx, node) => {
    const row = await tx.node.findUniqueOrThrow({ where: { id: node.id }, select: QUESTION_ROW_SELECT });
    const [view] = await evaluateRows(tx, [row]);
    const current = requireWritable(view);
    const log = await logOfQuestion(tx, row);
    if (!log) throw logMissing(node.id);
    const check = await checkActingDecider(txCtx, current, directDeciderReads(txCtx, parseLogData(log), node.memoryId));
    if (!check.ok) throw questionError(check.code, check.message, { questionCode: current.code });
    if (view.evaluation.state === 'OPEN') {
      throw questionError('QUESTION_NOT_ANSWERED', `${current.code} has no standing answer to approve.`, { questionCode: current.code });
    }
  };
}

/** The derived, never-authoritative property projection for filters (§5.3). */
function propertiesOf(d: QuestionData): Record<string, unknown> {
  const standing = currentAnswer(d);
  return {
    code: d.code, n: d.n, status: d.status, answered: standing != null, priority: d.priority, tier: d.tier,
    authorizes: d.authorizes, askedAt: d.askedAt, answeredAt: standing?.at ?? null, deciders: d.deciders,
    assignee: d.assignee, askedByUserId: d.askedBy.userId, askedByWorkerId: d.askedBy.workerId, askedByAppId: d.askedBy.appId,
  };
}

/** The card hint (§6.3): never read by a relying consumer. */
function statusHint(d: QuestionData): QuestionData['status'] {
  if (d.withdrawn) return 'withdrawn';
  return currentAnswer(d) ? 'answered' : 'open';
}

/** Every rendered field of a question node, from its payload (§5.2). */
function renderedFields(d: QuestionData) {
  return {
    name: questionName(d),
    abstract: renderQuestionAbstract(d),
    content: renderQuestion(d),
    data: d as unknown as Record<string, unknown>,
    properties: propertiesOf(d),
  };
}

/** Re-validate a payload a door built, so a door bug fails loudly rather than persisting. */
async function finalize(tx: Tx, d: QuestionData): Promise<QuestionData> {
  const parsed = questionDataSchema.parse(d);
  // #4525: deciders are stored as survivors AT ASK TIME and never rewritten, so a later merge can leave one merged away.
  // The assignee is a survivor, so compare identities, not raw ids (as byDecider does, #1715).
  const ids = parsed.assignee == null ? [] : [...parsed.deciders, parsed.assignee];
  const links = await mergeLinksFrom(tx, ids);
  checkQuestion(parsed, '', (a, b) => survivorOf(links, a) === survivorOf(links, b));
  return parsed;
}

/** Highest question number ever issued under the log: the counter, or a question child above it. */
async function highWaterN(tx: Pick<Tx, 'node'>, log: LogRow, data: QuestionLogData): Promise<number> {
  const top = await tx.node.findFirst({
    where: { memoryId: log.memoryId, loc: { startsWith: escapePrismaLikePattern(`${log.loc}:`) }, role: QUESTION_ROLE },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  return Math.max(data.lastCode, top?.seq ?? 0, ...data.purges.map((p) => p.n));
}

/**
 * #4426 / blind review P1: the old format reserved an answer, an answer history
 * and an `archival` flag, so "no answer operation existed" is not proof of an
 * empty history. A legacy node is purgeable only when its payload is readable and
 * shows none of them; anything else counts as possibly answered.
 */
function legacyMayHoldAnswers(data: unknown): boolean {
  if (data == null || typeof data !== 'object') return true;
  const rec = data as { archival?: unknown; status?: unknown; parts?: unknown };
  if (rec.archival !== false) return true;
  if (rec.status !== 'open' && rec.status !== 'withdrawn') return true;
  if (!Array.isArray(rec.parts) || rec.parts.length === 0) return true;
  return rec.parts.some((part: unknown) => {
    if (part == null || typeof part !== 'object') return true;
    const p = part as { answer?: unknown; answerHistory?: unknown };
    return p.answer !== null || !Array.isArray(p.answerHistory) || p.answerHistory.length > 0;
  });
}

/**
 * GraphQL values to the codec's, on an input's top level: enums (`URGENT`,
 * `SIGNED`) lower-cased, and the `DateTime` scalar's parsed value (a Date) as
 * an ISO 8601 UTC string.
 */
function lowerEnums(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  for (const key of ['priority', 'tier'] as const) {
    if (typeof out[key] === 'string') out[key] = (out[key] as string).toLowerCase();
  }
  if (out.neededBy instanceof Date) {
    out.neededBy = Number.isNaN(out.neededBy.getTime()) ? 'invalid' : out.neededBy.toISOString();
  }
  return out;
}

const TIER_RANK = { answered: 0, approved: 1, signed: 2 } as const;

function toTier(v: string | null | undefined): QuestionData['tier'] | null {
  return v == null ? null : (v.toLowerCase() as QuestionData['tier']);
}
function toPriority(v: string | null | undefined): QuestionData['priority'] | null {
  return v == null ? null : (v.toLowerCase() as QuestionData['priority']);
}

// ─── Doors ───────────────────────────────────────────────────────────────────

type AskArgs = { logRef?: string | null; appRef?: string | null; input: Record<string, unknown> };

/** #9675: where an ask by App puts its log: the loc a question log has in an App's shared memory (the portal and the CLI look here). */
const APP_QUESTIONS_LOC = 'questions';

/** #9642 with #9675: the refusal of a private ask by App (a private ask names the App's shared log). */
const PRIVATE_ASK_BY_APP = [{ pointer: '/private', message: 'a private ask names the App\'s shared log with logRef' }];

/** #9675: the App and its shared memory an ask by App goes to. */
interface AskAppHome { appId: string; memoryId: string }

/**
 * #9675: the advisory lock on one App's question deciders, taken BEFORE any row lock by the two doors that write the App's list: a
 * first ask that makes the log and the list (`afterAnchors` of its entry; an ask in a log that exists takes nothing) and
 * `setAppQuestionDeciders`. One order everywhere (advisory, then the
 * anchors and rows), so the two never wait on each other's rows; they serialize here instead.
 */
async function lockAppDeciders(tx: Pick<Tx, '$executeRaw'>, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app-question-deciders:${appId}`}, 0))`;
}

function requireLogId(planned: EntryPlan): string {
  if (!planned.logId) entryDrift(); // the plan named no log and no creation: plan again
  return planned.logId as string;
}

/**
 * #9675 (cor:dmo:140:01): the shared memory of the App an ask by App names. A caller who cannot read it, or who cannot even see the
 * App, is answered as for a log that does not exist (no oracle between an unknown App and one they have no part in); one who takes
 * part in an App with no shared memory is told so.
 */
async function resolveAskAppHome(ctx: Context, appRef: string): Promise<AskAppHome> {
  let appId: string;
  try {
    appId = (await resolveAppRef(ctx.db, appRef)).id;
  } catch (error) {
    if (isAppRefResolutionFailure(error)) throw logMissing(appRef);
    throw error;
  }
  const app = await ctx.db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { id: true, organizationId: true, ownerUserId: true } });
  if (!app) throw logMissing(appRef);
  // The App's shared memory is the ONE `App.sharedMemory` names (the one holding the worklog root, else the oldest team space),
  // whoever asks. Taking "the first one the caller can read" would let two callers land in two memories and make two logs "Questions".
  const memoryId = await resolveAppSharedMemoryId(ctx.db, app.id);
  if (memoryId && (await isMemoryReadableCached(ctx, memoryId))) return { appId: app.id, memoryId };
  if (!memoryId && (await isAppParticipant(ctx, app))) {
    throw questionError('QUESTION_APP_NO_SHARED_MEMORY', 'This App has no shared memory to hold its questions. Ask in an existing log with logRef, or ask a manager of the App to give it a shared memory.');
  }
  throw logMissing(appRef);
}

/**
 * #9675: which log an ask by App goes to, read without a lock for the plan. The log at `questions` when there is one; none at all
 * (and no other log in the memory) means the ask makes it. Anything else is refused and names the logs, because a different log has
 * other deciders and another purpose: the asker must not land a question there by accident.
 */
async function planAskByApp(db: Context['db'], home: AskAppHome): Promise<EntryPlan> {
  const { memoryId } = home;
  const there = await db.node.findUnique({ where: { loc_memoryId: { loc: APP_QUESTIONS_LOC, memoryId } }, select: { id: true, role: true, deletedAt: true } });
  if (there && !there.deletedAt && there.role === QUESTION_LOG_ROLE) {
    const seen = await db.node.findUnique({ where: { id: there.id }, select: LOG_ROW_SELECT });
    if (!seen) return { keys: [], logId: there.id };
    const seenData = parseLogData(seen);
    const candidate = questionLoc(seen.loc, questionCode(seenData.prefix, (await highWaterN(db, seen, seenData)) + 1));
    return { keys: ancestorLocs(candidate), candidate, logId: there.id };
  }
  if (there) {
    throw questionError('QUESTION_LOG_EXISTS', there.deletedAt
      ? `"${APP_QUESTIONS_LOC}" in the App's shared memory holds a deleted node (a deleted log included), so the first question cannot make its log there. A manager must clear it or name a log.`
      : `"${APP_QUESTIONS_LOC}" in the App's shared memory holds something that is not a question log, so the first question cannot make its log there. A manager must move it or name a log.`, { loc: APP_QUESTIONS_LOC });
  }
  const others = await db.node.findMany({ where: { memoryId, role: QUESTION_LOG_ROLE, deletedAt: null }, select: { loc: true, name: true }, orderBy: { loc: 'asc' }, take: 20 });
  if (others.length > 0) {
    throw questionError('QUESTION_LOG_AMBIGUOUS', `The App has no question log at "${APP_QUESTIONS_LOC}", but it has other logs: ${others.map((l) => `"${l.name}" (${l.loc})`).join(', ')}. Name the one to ask in (logRef).`, { logs: others });
  }
  return { keys: [APP_QUESTIONS_LOC], candidate: questionLoc(APP_QUESTIONS_LOC, questionCode(DEFAULT_QUESTION_PREFIX, 1)), createsLog: true };
}

/** #4431: the one answer to every unusable `taskRef`, so the refusal never says whether, or where, a task exists. */
const TASK_REF_MESSAGE = 'taskRef must be an open task assigned to the asking worker, in the App this memory belongs to';
const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'started']);

/**
 * #4431 (Questions S7, cor:agt:050:35) — the task a question blocks, by id or handle, as the stored
 * `taskId`. Accepted only when the request acts as a worker, the task is open (pending or started) and assigned to that
 * worker, and the task's App is the App of the log's memory; anything else (including a task that does not exist, or a
 * caller with no worker) is the same QUESTION_INVALID at /taskRef. Judged inside the ask's transaction, before any write.
 */
/** #4431: the task row under `FOR SHARE`, read after the lock is granted (READ COMMITTED: a fresh snapshot). Null when absent. */
async function lockTaskShared(tx: Tx, taskId: string): Promise<{ id: string; appId: string; status: string; assigneeWorkerId: string | null } | null> {
  const [row] = await tx.$queryRaw<Array<{ id: string; appId: string; status: string; assigneeWorkerId: string | null }>>`
    SELECT id, app_id AS "appId", status, assignee_worker_id AS "assigneeWorkerId" FROM agent_tasks WHERE id = ${taskId} FOR SHARE`;
  return row ?? null;
}

async function linkedTaskId(txCtx: ContextBase, tx: Tx, memoryId: string, taskRef: unknown): Promise<string> {
  const refuse = (): never => invalidQuestion([{ pointer: '/taskRef', message: TASK_REF_MESSAGE }]);
  const workerId = currentActor().workerId;
  if (!workerId || typeof taskRef !== 'string' || taskRef.trim() === '') return refuse();
  const memory = await tx.memory.findUnique({ where: { id: memoryId }, select: { appId: true } });
  if (!memory?.appId) return refuse();
  const taskId = await resolveTaskRef({ ...txCtx, db: tx }, taskRef, memory.appId);
  if (!taskId) return refuse();
  // Beckett P2 on #4644: judged under a share lock on the task row, held to commit, so a concurrent finish, cancel or
  // reassignment (which update the row) either commits first and is seen here, or waits for this ask. The last lock
  // the ask takes before its writes; no task writer locks a question node, so the order cannot invert.
  const task = await lockTaskShared(tx, taskId);
  if (!task || task.appId !== memory.appId || task.assigneeWorkerId !== workerId || !OPEN_TASK_STATUSES.has(task.status)) return refuse();
  return taskId;
}

// ─── Private questions (#9642) ───────────────────────────────────────────────

/** Where a member's private questions live in their personal memory in the App (Holger's QAQA: "under \"questions\""). */
export const PRIVATE_QUESTION_LOG_LOC = 'questions';

const privateUnavailable = () => questionError('QUESTION_PRIVATE_UNAVAILABLE', 'This member\'s personal memory in the App cannot hold a private question now; ask in the App\'s shared log, or ask them to set it up.');
const privateEncrypted = () => questionError('QUESTION_LOG_ENCRYPTED', 'This member\'s personal memory in the App is encrypted, and a question never lives in an encrypted memory (it is verified by re-rendering its plaintext): ask in the App\'s shared log.');

/**
 * #9642: the refusal `QUESTION_PRIVATE_ASKER_REFUSED` of a private ask by a caller that is no member of the App or worker acting for
 * one. Every shape it answers (#9870, BLIND F4):
 * - {@link refusePrivateAskerShape}, before anything is read: no signed-in user behind the request, an App key, a run, a connection
 *   bound to several actors that named none (an ambiguous actor) and an Agent session (an agent with no worker);
 * - `askPrivateQuestion`, once the shared log's App is known: a session of another App (#9074, SECOND F1).
 * The text names the shapes a client can recognise and leaves out the ambiguous actor and the no-user case, which no honest client sends.
 */
const privateAskerRefused = () => questionError('QUESTION_PRIVATE_ASKER_REFUSED', 'Only a member of the App, or a worker acting for one, can ask a member privately: not an App key, a run, an Agent session or a session of another App.');

/**
 * #9642 (Xabat's condition 6, the issue's proposed details): an App key, a run and an Agent session cannot ask privately: none is a
 * team member's worker. Refused before anything is read or made, with no memory, log or question.
 */
function refusePrivateAskerShape(ctx: ContextBase): void {
  const actor = currentActor();
  if (!ctx.userId || ctx.appKeyId || isRunPrincipal(ctx) || currentActorAmbiguity() != null || (actor.agentId != null && actor.workerId == null)) {
    throw questionError('QUESTION_PRIVATE_ASKER_REFUSED', 'Only a member of the App, or a worker acting for one, can ask a member privately: not an App key, a run or an Agent session.');
  }
}

/**
 * #9642: the asker of a private question is a member of the App (the person, or the person a worker works for), as the asker's
 * read predicate requires on every read: someone who may write the shared log without being a member (an organization writer)
 * could ask, and then never read, the question. Refused as the write gate refuses, before anything is made.
 */
async function requireAskerIsMember(c: ContextBase, sharedMemoryId: string): Promise<void> {
  if (!c.userId || !(await isAppMemberOfMemory(c.db, sharedMemoryId, c.userId))) {
    throw questionError('QUESTION_FORBIDDEN', 'Asking a member privately needs membership of the App.');
  }
}

/**
 * #9642: the right to write this private ask into the member's personal memory, judged on every run of the door's gate: the caller
 * may still ask in the App's shared log (the same write gate a shared ask takes), the member is still a member of the App, and the
 * memory, once there is one (`holdingId`), is still their live, unencrypted personal memory in that App.
 *
 * #9739 (3): no session-App term here. The ask refuses a session of another App before anything is read (`askPrivateQuestion`), and
 * the session and the App are fixed for the request, so a second check in the transaction could never refuse what the first let by.
 */
async function requirePrivateAskRight(c: ContextBase, args: { sharedMemoryId: string; holdingId: string | null; memberId: string; appId: string }): Promise<void> {
  await requireQuestionWrite(c, args.sharedMemoryId);
  await requireAskerIsMember(c, args.sharedMemoryId);
  if (!(await isAppMemberOfMemory(c.db, args.sharedMemoryId, args.memberId))) {
    throw questionError('QUESTION_ASSIGNEE_NOT_MEMBER', 'A question can be addressed only to a person who is a member of the App.');
  }
  if (args.holdingId == null) return;
  const holding = await c.db.memory.findUnique({ where: { id: args.holdingId }, select: { userId: true, appId: true, class: true, appMemberHolding: true, deletedAt: true, isEncrypted: true } });
  if (!holding || holding.deletedAt || holding.userId !== args.memberId || holding.appId !== args.appId || !holding.appMemberHolding) throw privateUnavailable();
  // Encryption first: an encrypted holding is `private`, not `personal`, and the asker is told why (acceptance 6).
  if (holding.isEncrypted) throw privateEncrypted();
  if (!isPrivateQuestionPlace(holding)) throw privateUnavailable();
}

/** #9739 (1): a first private ask found that a concurrent one made the member's holding first; it asks into that holding instead. */
class HoldingMadeMeanwhile extends Error {}

/** What a private ask writes, judged and resolved before any write: everything {@link writePrivateAsk} needs. */
interface PrivateAsk {
  ctx: Context; ref: string; input: ReturnType<typeof parseOrRefuse<typeof askInputSchema>>;
  authorizes: boolean; tier: QuestionData['tier']; options: QuestionData['options']; actor: QuestionActor;
  sharedMemoryId: string; memberId: string; appId: string;
}

/**
 * The plan of the first question in a holding with no log yet: the log's own key, and its first code. FROZEN, one object for every
 * call (#9870, BLIND F3): it depends on nothing of the ask (the log's loc and the default prefix are constants), and the entry
 * helpers only read a plan (`withQuestionEntry` maps its keys, `writePrivateAsk` reads its candidate), so sharing it cannot leak one
 * ask's state into another; the freeze makes a later write to it throw instead of changing every first ask.
 */
const FIRST_PRIVATE_PLAN: EntryPlan = Object.freeze({
  keys: Object.freeze([PRIVATE_QUESTION_LOG_LOC]),
  candidate: questionLoc(PRIVATE_QUESTION_LOG_LOC, questionCode(DEFAULT_QUESTION_PREFIX, 1)),
});

/**
 * #9642 (part B of #9576; QAQA, QAQV a, QAQW a): ask ONE member of the App privately. The question goes into the log at
 * {@link PRIVATE_QUESTION_LOG_LOC} in the member's personal memory in the App; the memory and the log are made when missing (one of
 * each, whatever the number of first asks at once: the holding's own locks, then the log's address key). The member is the only
 * decider and the assignee. Who may ask: whoever may ask in the App's shared log, `sharedLog`, already checked by the caller.
 *
 * #9739 (1): the member's memory, when missing, is made in the same transaction as the question, so a refused ask (an input the
 * question's own check refuses, or access that ended while the ask waited) leaves no empty memory behind.
 */
async function askPrivateQuestion(
  ctx: Context,
  a: {
    sharedLog: { id: string; memoryId: string }; ref: string; input: ReturnType<typeof parseOrRefuse<typeof askInputSchema>>; taskRef: unknown;
    authorizes: boolean; tier: QuestionData['tier']; options: QuestionData['options']; actor: QuestionActor;
  },
): Promise<QuestionView> {
  const { input } = a;
  if (input.deciders != null) invalidQuestion([{ pointer: '/deciders', message: 'a private question is decided by the one member it asks; name them as assignee' }]);
  if (input.assignee == null) invalidQuestion([{ pointer: '/assignee', message: 'a private question names the one member it asks' }]);
  // A task is team-visible: its events and wakes would name a private question. A private ask blocks no task.
  if (a.taskRef != null) invalidQuestion([{ pointer: '/taskRef', message: 'a private question cannot block a task' }]);
  const notMember = () => questionError('QUESTION_ASSIGNEE_NOT_MEMBER', 'A question can be addressed only to a person who is a member of the App.');
  // Who may ask privately: whoever may ask in the shared log, judged before anything about the member is looked at.
  await requireQuestionWrite(ctx, a.sharedLog.memoryId);
  await requireAskerIsMember(ctx, a.sharedLog.memoryId);
  const sharedMemory = await ctx.db.memory.findUnique({ where: { id: a.sharedLog.memoryId }, select: { appId: true } });
  const appId = sharedMemory?.appId;
  if (!appId) throw notMember();
  // #9074: a session of another App asks nothing into a member's memory of this one (SECOND F1).
  if (refusedBySessionApp(ctx, { appId })) throw privateAskerRefused();
  const memberId = (await survivors(ctx.db, [await assigneeWriteId(ctx.db, input.assignee as string)]))[0];
  if (!(await isAppMemberOfMemory(ctx.db, a.sharedLog.memoryId, memberId))) throw notMember();
  // QAQW a: only a default decider decides an authorizing question, and in a member's memory that is the App's list alone (never a
  // shared log's own list, which does not reach there): the answer is judged against the same list (directDeciderReads).
  const defaults = await survivors(ctx.db, await appDefaultDecidersOfMemory(ctx.db, a.sharedLog.memoryId));
  if (a.authorizes && !defaults.includes(memberId)) {
    throw questionError('QUESTION_AUTHORIZING_NOT_ADDRESSABLE', 'A question that authorizes something can only be decided by the App\'s default deciders: it cannot be addressed to a further member.');
  }

  const ask: PrivateAsk = { ctx, ref: a.ref, input, authorizes: a.authorizes, tier: a.tier, options: a.options, actor: a.actor, sharedMemoryId: a.sharedLog.memoryId, memberId, appId };
  const effects: Array<() => void> = [];
  const holdingWhere = { appId, userId: memberId, appMemberHolding: true, deletedAt: null };
  let holding = await ctx.db.memory.findFirst({ where: holdingWhere, select: { id: true, isEncrypted: true, class: true } });
  if (!holding) {
    const id = await askIntoNewHolding(ask, effects);
    if (id != null) {
      for (const effect of effects) effect();
      return loadQuestionView(ctx, id);
    }
    holding = await ctx.db.memory.findFirst({ where: holdingWhere, select: { id: true, isEncrypted: true, class: true } });
    if (!holding) throw privateUnavailable();
  }
  // An encrypted holding is refused, and says why; nothing in it is read.
  if (holding.isEncrypted) throw privateEncrypted();
  if (holding.class !== 'personal') throw privateUnavailable();
  const holdingId = holding.id;

  const id = await withQuestionEntry(ctx, holdingId, async () => {
    const seen = await ctx.db.node.findUnique({ where: { loc_memoryId: { loc: PRIVATE_QUESTION_LOG_LOC, memoryId: holdingId } }, select: LOG_ROW_SELECT });
    if (!seen || seen.deletedAt || seen.role !== QUESTION_LOG_ROLE) return FIRST_PRIVATE_PLAN;
    const seenData = parseLogData(seen);
    const candidate = questionLoc(seen.loc, questionCode(seenData.prefix, (await highWaterN(ctx.db, seen, seenData)) + 1));
    return { keys: ancestorLocs(candidate), candidate };
  }, (txCtx) => requirePrivateAskRight(txCtx, { ...ask, holdingId }), (tx, txCtx, planned) => writePrivateAsk(ask, tx, txCtx, holdingId, planned, effects), { timeout: 60_000 });
  for (const effect of effects) effect();
  return loadQuestionView(ctx, id);
}

/**
 * #9739 (1): the first private ask of a member with no memory in the App. One transaction, under the shared log's memory anchors
 * (as a shared ask takes them) and the member's user anchor, with the holding's provisioning locks taken before any row lock: the
 * right is judged in it, then the holding, the log and the question are made in it, so any refusal leaves nothing. Null when a
 * concurrent first ask made the holding while this one waited on those locks: the caller then asks into that holding.
 *
 * The holding is new and uncommitted, so no other transaction can reach its rows or its loc keys: the loc keys a later ask takes
 * before its row locks (`withQuestionEntry`) have no competitor here.
 */
async function askIntoNewHolding(ask: PrivateAsk, effects: Array<() => void>): Promise<string | null> {
  const { ctx, appId, memberId } = ask;
  const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { mainAgentId: true } });
  if (!app?.mainAgentId) throw privateUnavailable();
  const agentId = app.mainAgentId;
  try {
    return await mapDeadlockToWriteConflict(ask.sharedMemoryId, () => withAuthorizedMemoryTx(
      ctx,
      ask.sharedMemoryId,
      [{ kind: 'user', id: memberId }],
      (txCtx) => requirePrivateAskRight(txCtx, { ...ask, holdingId: null }),
      async (tx, txCtx) => {
        if (await tx.memory.findFirst({ where: { appId, userId: memberId, appMemberHolding: true, deletedAt: null }, select: { id: true } })) {
          throw new HoldingMadeMeanwhile();
        }
        let holding: { id: string; isEncrypted: boolean; class: string };
        try {
          holding = await findOrCreateAppMemberHolding(tx, { appId, userId: memberId, agentId });
        } catch (error) {
          // A holding awaiting its operator split, or a refused provisioning: nothing about it is said to the asker.
          if (error instanceof GraphQLError) throw privateUnavailable();
          throw error;
        }
        if (holding.isEncrypted) throw privateEncrypted();
        if (holding.class !== 'personal') throw privateUnavailable();
        return writePrivateAsk(ask, tx, txCtx, holding.id, FIRST_PRIVATE_PLAN, effects);
      },
      {
        // Advisory only, before every row lock (#2245), in the order `findOrCreateAppMemberHolding` takes them again.
        afterAnchors: async (tx) => {
          await lockAppMemberHoldingUser(tx, memberId);
          await lockAppMemberHolding(tx, appId, memberId);
        },
        timeout: 60_000,
      },
    ));
  } catch (error) {
    if (error instanceof HoldingMadeMeanwhile) return null;
    throw error;
  }
}

/**
 * The write of a private ask into the member's holding `holdingId`, inside the ask's transaction: the log (made when missing) and
 * the question, each through the door's own write gate ({@link requirePrivateAskRight}). Returns the question's node id.
 */
async function writePrivateAsk(ask: PrivateAsk, tx: Tx, txCtx: ContextBase, holdingId: string, planned: EntryPlan, effects: Array<() => void>): Promise<string> {
  const { ctx, input, memberId } = ask;
  const right = { ...ask, holdingId };
  const gateFor = (loc: string) => ({ kind: 'question' as const, target: { memoryId: holdingId, loc }, authorize: (c: ContextBase) => requirePrivateAskRight(c, right) });
  // Under the memory's FOR SHARE anchor, which an encryption or a mirror attach waits on (§3.2, §5.4).
  const memory = await tx.memory.findUniqueOrThrow({ where: { id: holdingId }, select: { isEncrypted: true, source: true } });
  if (memory.isEncrypted) throw privateEncrypted();
  if (memory.source) throw privateUnavailable();
  const at = await tx.node.findUnique({ where: { loc_memoryId: { loc: PRIVATE_QUESTION_LOG_LOC, memoryId: holdingId } }, select: LOG_ROW_SELECT });
  let logRow: LogRow;
  let logData: QuestionLogData;
  if (at && !at.deletedAt && at.role === QUESTION_LOG_ROLE) {
    ({ row: logRow, data: logData } = await lockLog(tx, at.id, holdingId, ask.ref));
  } else {
    // The place holds something else, or a deleted node, or something under it: refused, saying nothing of what is there.
    if (at) throw privateUnavailable();
    const under = await tx.node.findFirst({ where: { memoryId: holdingId, loc: { startsWith: escapePrismaLikePattern(`${PRIVATE_QUESTION_LOG_LOC}:`) } }, select: { id: true } });
    if (under) throw privateUnavailable();
    logData = questionLogDataSchema.parse({
      codec: QUESTION_LOG_CODEC, kind: 'question.log', prefix: DEFAULT_QUESTION_PREFIX, lastCode: 0,
      defaultDeciders: [memberId], eligibleDeciders: [], purges: [],
      lastAction: { op: 'create', by: ask.actor, at: new Date().toISOString(), reason: null },
    });
    const created = await writeNodeCore(
      {
        memoryId: holdingId, loc: PRIVATE_QUESTION_LOG_LOC, name: 'Questions', role: QUESTION_LOG_ROLE, nodeType: 'info',
        ...logContentOf('Questions', logData),
        description: null, contentType: null, alias: null, tags: [], llmModel: null, aiAgent: null, isLink: false, objectType: null, edges: [],
      },
      txCtx,
      'create',
      { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' }, ownsKind: 'question', governedContext: 'node-write', doorWriteGate: gateFor(PRIVATE_QUESTION_LOG_LOC), transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) } },
    );
    logRow = await tx.node.findUniqueOrThrow({ where: { id: (created as { id: string }).id }, select: LOG_ROW_SELECT });
  }
  await assertDecidersEligible(txCtx, holdingId, [memberId]);
  const n = (await highWaterN(tx, logRow, logData)) + 1;
  const code = questionCode(logData.prefix, n);
  const loc = questionLoc(logRow.loc, code);
  const lockedKeys = ancestorLocs(loc);
  if (loc !== planned.candidate && !(lockedKeys.length === planned.keys.length && lockedKeys.every((key) => planned.keys.includes(key)))) entryDrift();
  if (await tx.node.findUnique({ where: { loc_memoryId: { loc, memoryId: holdingId } }, select: { id: true } })) throw privateUnavailable();
  const data = await finalize(tx, {
    codec: QUESTION_CODEC, renderer: CURRENT_QUESTION_RENDERER, kind: 'question',
    logId: logRow.id, code, n,
    title: input.title, background: input.background ?? null, whyNow: input.whyNow ?? null,
    priority: input.priority ?? 'normal', tier: ask.tier, authorizes: ask.authorizes,
    grant: (input.grant ?? null) as QuestionData['grant'],
    deciders: [memberId], assignee: memberId, askedBy: ask.actor, askedAt: new Date().toISOString(),
    neededBy: input.neededBy ?? null, defaultAction: input.defaultAction ?? null, taskId: null,
    blocks: input.blocks ?? [], sources: input.sources ?? [],
    specsTouched: input.specsTouched ?? [], specsMustChange: input.specsMustChange ?? [],
    options: ask.options,
    recommendation: input.recommendation ? { key: input.recommendation.key, by: ask.actor, reason: input.recommendation.reason } : null,
    noRecommendation: input.noRecommendation ?? null,
    answers: [], status: 'open', withdrawn: null,
  });
  const node = await writeNodeCore(
    {
      memoryId: holdingId, loc, role: QUESTION_ROLE, nodeType: 'info', seq: n,
      ...renderedFields(data),
      description: null, contentType: null, alias: null, tags: [], llmModel: null, aiAgent: null, isLink: false, objectType: null, edges: [],
    },
    txCtx,
    'create',
    { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' }, ownsKind: 'question', governedContext: 'node-write', doorWriteGate: gateFor(loc), transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) } },
  );
  // #9739 part 3 (cor:dmo:140:05): who held the worker when it asked, read from the worker row in THIS transaction, never from the request, so
  // that a later holder does not read the question (`mayReadPrivateQuestion`). No holder, no row: the question then opens to the member only.
  const questionId = (node as { id: string }).id;
  if (ask.actor.workerId != null) {
    const worker = await tx.worker.findUnique({ where: { id: ask.actor.workerId }, select: { heldByUserId: true } });
    if (worker?.heldByUserId) await tx.privateQuestionHolder.create({ data: { nodeId: questionId, holderUserId: worker.heldByUserId } });
  }
  const counted: QuestionLogData = { ...logData, lastCode: n };
  await tx.node.update({
    where: { id: logRow.id },
    data: { data: counted as unknown as Prisma.InputJsonValue, content: renderQuestionLog(logRow.name, counted), revisionContentHash: revisionStateHashRefreshMarker() },
  });
  return questionId;
}

export const questionMutations = {
  /**
   * §3.3, §7 — create a question log: memory MANAGE or an App owner (`requireLogManage`); refused in an encrypted
   * (Q5) or git-mirrored memory, at a loc that holds anything, or inside a
   * question's or log's subtree.
   */
  createQuestionLog: async (
    _: unknown,
    args: { memoryRef: string; loc: string; name?: string | null; prefix?: string | null; defaultDeciders?: string[] | null; eligibleDeciders?: string[] | null },
    ctx: Context,
  ): Promise<QuestionLogView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const { id: memoryId } = await resolveMemoryRef(ctx.db, args.memoryRef);
    validateLocOrThrow(args.loc, 'loc');
    const prefix = args.prefix ?? DEFAULT_QUESTION_PREFIX;
    if (!QUESTION_PREFIX_RE.test(prefix)) invalidQuestion([{ pointer: '/prefix', message: 'a prefix is one to three upper-case letters' }]);
    const name = (args.name ?? '').trim() || 'Questions';
    if (name.length > 300 || name.includes('\n')) invalidQuestion([{ pointer: '/name', message: 'a single line of at most 300 characters' }]);
    // #9678 (5): the manage check first, so a caller who may not manage the memory learns nothing of whether its App has a list.
    await requireLogManage(ctx, memoryId, args.memoryRef);
    // #9576: left out, the log takes the App's list, so the log "Questions" of an App is one call with no deciders to name.
    const defaults = uniqueIds(args.defaultDeciders ?? await appDefaultDecidersOfMemory(ctx.db, memoryId), '/defaultDeciders');
    if (defaults.length === 0) invalidQuestion([{ pointer: '/defaultDeciders', message: 'name at least one decider (the App has no list of default deciders to take)' }]);
    const eligible = uniqueIds((args.eligibleDeciders ?? []).filter((u) => !defaults.includes(u)), '/eligibleDeciders');

    const effects: Array<() => void> = [];
    const view = await withQuestionEntry(ctx, memoryId, async () => ({ keys: [...ancestorLocs(args.loc), args.loc] }), (txCtx) => requireLogManage(txCtx, memoryId), async (tx, txCtx) => {
      // Under the memory's FOR SHARE anchor, which a mirror attach and an
      // encryption (each FOR UPDATE on this row) wait on, so neither can land
      // between this read and the commit (§3.2, §5.4).
      await assertMemoryHoldsLog(tx, memoryId);
      // C and the address keys (the ancestors and the loc itself) were taken at entry, before the first row lock (#1777).
      const occupied = await tx.node.findFirst({
        where: { memoryId, OR: [{ loc: args.loc }, { loc: { startsWith: escapePrismaLikePattern(`${args.loc}:`) } }] },
        select: { loc: true },
      });
      if (occupied) {
        throw questionError('QUESTION_LOG_EXISTS', `"${args.loc}" already holds a node (or a deleted one) at or under it; a question log needs an empty loc.`, { loc: occupied.loc });
      }
      const ancestors = ancestorLocs(args.loc);
      const container = ancestors.length === 0 ? null : await tx.node.findFirst({
        where: { memoryId, loc: { in: ancestors }, ...QUESTION_FAMILY_WHERE }, select: { loc: true },
      });
      if (container) throw questionContainedError('Creating a question log here', [container.loc]);
      // #1715: name who each decider is now, never a merged-away account.
      const nowDefaults = await survivors(tx, defaults);
      const appList = await appDefaultDecidersOfMemory(tx, memoryId);
      if (appList.length > 0 && !sameIds(nowDefaults, await survivors(tx, appList))) {
        throw questionError('QUESTION_DECIDERS_ARE_APP_WIDE', 'The default deciders are one list for the whole App: change them with setAppQuestionDeciders, not on a log.');
      }
      const nowEligible = (await survivors(tx, eligible)).filter((u) => !nowDefaults.includes(u));
      await assertDecidersEligible(txCtx, memoryId, [...nowDefaults, ...nowEligible]);

      const data: QuestionLogData = questionLogDataSchema.parse({
        codec: QUESTION_LOG_CODEC, kind: 'question.log', prefix, lastCode: 0,
        defaultDeciders: nowDefaults, eligibleDeciders: nowEligible, purges: [],
        lastAction: { op: 'create', by: actorOf(ctx), at: new Date().toISOString(), reason: null },
      });
      const node = await writeNodeCore(
        {
          memoryId, loc: args.loc, name, role: QUESTION_LOG_ROLE, nodeType: 'info',
          ...logContentOf(name, data),
          description: null, contentType: null, alias: null, tags: [], llmModel: null, aiAgent: null,
          isLink: false, objectType: null, edges: [],
        },
        txCtx,
        'create',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' }, ownsKind: 'question', governedContext: 'node-write', transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) } },
      );
      const row = await tx.node.findUniqueOrThrow({ where: { id: (node as { id: string }).id }, select: LOG_ROW_SELECT });
      return { row, data };
    }, { timeout: 60_000, afterLock: holdAppOwnerRow(ctx, memoryId) });
    for (const effect of effects) effect();
    return view;
  },

  /**
   * §6.1, Q6 — replace a log's default (and other eligible) deciders, as an
   * audited revision of the log. Existing questions keep their frozen sets.
   */
  setQuestionLogDeciders: async (
    _: unknown,
    args: { logRef: string; defaultDeciders: string[]; eligibleDeciders?: string[] | null; expectedRevision: number; reason: string },
    ctx: Context,
  ): Promise<QuestionLogView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = validateReason(args.reason);
    const defaults = uniqueIds(args.defaultDeciders, '/defaultDeciders');
    if (defaults.length === 0) invalidQuestion([{ pointer: '/defaultDeciders', message: 'name at least one decider' }]);
    const log = await resolveGovernedNode(ctx, args.logRef, QUESTION_LOG_ROLE, logMissing);
    await requireLogManage(ctx, log.memoryId);
    const effects: Array<() => void> = [];
    const view = await withQuestionEntry(ctx, log.memoryId, async () => ({ keys: [await plannedLoc(ctx, log)] }), (txCtx) => requireLogManage(txCtx, log.memoryId), async (tx, txCtx, planned) => {
      const { row, data: prior } = await lockLog(tx, log.id, log.memoryId, args.logRef, args.expectedRevision);
      if (planned.keys[0] !== row.loc) entryDrift(); // the log moved after the plan: its address key was not taken
      // #9576 (QAQA): once the App has its one list, a log has no default deciders of its own; naming the same people is no change.
      const appList = await appDefaultDecidersOfMemory(tx, log.memoryId);
      if (appList.length > 0 && !sameIds(await survivors(tx, defaults), await survivors(tx, appList))) {
        throw questionError('QUESTION_DECIDERS_ARE_APP_WIDE', 'The default deciders are one list for the whole App: change them with setAppQuestionDeciders, not on a log.');
      }
      const keepEligible = args.eligibleDeciders == null ? prior.eligibleDeciders : args.eligibleDeciders;
      const listed = uniqueIds(keepEligible.filter((u) => !defaults.includes(u)), '/eligibleDeciders');
      // #1715: a new revision names who each decider is now (a kept set may
      // still name a merged-away account).
      const nowDefaults = await survivors(tx, defaults);
      const eligible = (await survivors(tx, listed)).filter((u) => !nowDefaults.includes(u));
      await assertDecidersEligible(txCtx, log.memoryId, [...nowDefaults, ...eligible]);
      const data: QuestionLogData = questionLogDataSchema.parse({
        ...prior,
        defaultDeciders: nowDefaults,
        eligibleDeciders: eligible,
        lastAction: { op: 'set-deciders', by: actorOf(ctx), at: new Date().toISOString(), reason },
      });
      await writeNodeCore(
        { memoryId: log.memoryId, loc: row.loc, ...logContentOf(row.name, data), reason },
        txCtx,
        'update',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
          targetNodeId: row.id, guardRevSeq: row.revSeq, ownsKind: 'question', governedContext: 'node-write',
          transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) },
        },
      );
      return { row: await tx.node.findUniqueOrThrow({ where: { id: row.id }, select: LOG_ROW_SELECT }), data };
    }, { timeout: 60_000, afterLock: holdAppOwnerRow(ctx, log.memoryId) });
    for (const effect of effects) effect();
    return view;
  },

  /**
   * #9576 (cor:dmo:140:01, QAQA): replace the App's ONE list of default deciders, 1 to 20 live people, as a recorded change (one
   * `AppQuestionDeciderAudit` row naming who changed what and why). Whoever manages the App may (the same people who change a
   * log's list), never under impersonation. Questions already asked keep their frozen deciders; the change applies to the ones
   * asked afterwards. A refusal for a caller who may not manage the App is the same whether or not the App exists.
   */
  setAppQuestionDeciders: async (_: unknown, args: { appRef: string; deciders: string[]; reason: string }, ctx: Context): Promise<AppQuestionDecidersView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    // #9678 (8): the App's list is a person's decision, as the answer is: not a worker or agent session, an App key or a run.
    if (!actsAsPerson(ctx)) throw questionError('QUESTION_FORBIDDEN', 'Changing the App\'s default deciders is done by a person acting as themselves: not a worker or agent session, an App key or a run.');
    const reason = validateReason(args.reason);
    const ids = uniqueIds(args.deciders, '/deciders');
    if (ids.length === 0) invalidQuestion([{ pointer: '/deciders', message: 'name at least one decider' }]);
    const forbidden = () => questionError('QUESTION_FORBIDDEN', 'Changing the App\'s default deciders needs management rights on the App.');
    let appId: string;
    try {
      appId = (await resolveAppRef(ctx.db, args.appRef)).id;
    } catch (error) {
      if (isAppRefResolutionFailure(error)) throw forbidden();
      throw error;
    }
    return ctx.db.$transaction(async (tx) => {
      await lockAppDeciders(tx, appId); // #9675: before any row lock, as the first ask that makes the list does
      // The App row first, then the check: a demotion or an uninstall that lands while this waits is judged by what it finds.
      await tx.$queryRaw`SELECT 1 FROM apps WHERE id = ${appId} FOR UPDATE`;
      const app = await tx.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { id: true, organizationId: true, ownerUserId: true, questionDefaultDeciders: true } });
      if (!app || !(await managesApp({ ...ctx, db: tx } as Parameters<typeof managesApp>[0], app))) throw forbidden();
      // #1715: name who each decider is now, never a merged-away account; a merge that leaves one person twice is one entry.
      const now = [...new Set(await survivors(tx, ids))];
      for (const userId of now) {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
        if (!user || user.deletedAt) throw questionError('QUESTION_DECIDER_NOT_ELIGIBLE', `User ${userId} cannot be a decider: not a live user.`, { userId });
      }
      await tx.app.update({ where: { id: app.id }, data: { questionDefaultDeciders: now } });
      await tx.appQuestionDeciderAudit.create({
        data: { id: generateId(), appId: app.id, actorId: ctx.userId as string, op: 'set', before: app.questionDefaultDeciders, after: now, reason },
      });
      return { appId: app.id, deciderIds: now };
    }, { timeout: 30_000 });
  },

  /**
   * #9576 (cor:dmo:140:01, QAQA: "There is no 'Questions for Holger', just 'Questions'."): rename a question log, as a revision of the
   * log naming who did it and why. The loc, the prefix, the codes and every question stay as they are, so an old link and an old
   * code open the same question. Whoever may change a log's deciders may rename it.
   */
  renameQuestionLog: async (
    _: unknown,
    args: { logRef: string; name: string; expectedRevision: number; reason: string },
    ctx: Context,
  ): Promise<QuestionLogView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = validateReason(args.reason);
    const name = (args.name ?? '').trim();
    if (name.length === 0 || name.length > 300 || name.includes('\n')) invalidQuestion([{ pointer: '/name', message: 'a single line of one to 300 characters' }]);
    const log = await resolveGovernedNode(ctx, args.logRef, QUESTION_LOG_ROLE, logMissing);
    await requireLogManage(ctx, log.memoryId);
    const effects: Array<() => void> = [];
    const view = await withQuestionEntry(ctx, log.memoryId, async () => ({ keys: [await plannedLoc(ctx, log)] }), (txCtx) => requireLogManage(txCtx, log.memoryId), async (tx, txCtx, planned) => {
      const { row, data: prior } = await lockLog(tx, log.id, log.memoryId, args.logRef, args.expectedRevision);
      if (planned.keys[0] !== row.loc) entryDrift();
      const data: QuestionLogData = questionLogDataSchema.parse({
        ...prior,
        lastAction: { op: 'rename', by: actorOf(ctx), at: new Date().toISOString(), reason },
      });
      await writeNodeCore(
        { memoryId: log.memoryId, loc: row.loc, name, ...logContentOf(name, data), reason },
        txCtx,
        'update',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
          targetNodeId: row.id, guardRevSeq: row.revSeq, ownsKind: 'question', governedContext: 'node-write',
          transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) },
        },
      );
      return { row: await tx.node.findUniqueOrThrow({ where: { id: row.id }, select: LOG_ROW_SELECT }), data };
    }, { timeout: 60_000, afterLock: holdAppOwnerRow(ctx, log.memoryId) });
    for (const effect of effects) effect();
    return view;
  },

  /**
   * §4, §7 — ask a question: allocate the next code under the log lock, write
   * the payload and its rendering as revision 1. Memory writers, agents
   * included. `authorizes: true` forces the signed tier (§6.2).
   */
  askQuestion: async (_: unknown, args: AskArgs, ctx: Context): Promise<QuestionView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    // #4431: `taskRef` is an input of the door, not of the stored payload (which holds the resolved `taskId`).
    // #9642: `private` is one too: it decides WHERE the question is written, and the place says it afterwards.
    const { taskRef, private: askPrivately, ...rawInput } = (args.input ?? {}) as Record<string, unknown>;
    if (askPrivately != null && typeof askPrivately !== 'boolean') invalidQuestion([{ pointer: '/private', message: 'must be a boolean' }]);
    if (askPrivately === true) refusePrivateAskerShape(ctx); // condition 6: an App key, a run or an Agent session, before anything is read or made
    refuseMalformedCitations(rawInput); // #7478: before any read
    const input = parseOrRefuse(askInputSchema, lowerEnums(rawInput));
    // #9675: exactly one of the two names where the question goes.
    if ((args.logRef == null) === (args.appRef == null)) invalidQuestion([{ pointer: '', message: 'give exactly one of logRef and appRef' }]);
    // #9642 with #9675: a private ask names the App's shared log (logRef); it does not make one, so appRef is not its door.
    if (askPrivately === true && args.appRef != null) invalidQuestion(PRIVATE_ASK_BY_APP);
    const ref = (args.logRef ?? args.appRef) as string;
    const home = args.appRef == null ? null : await resolveAskAppHome(ctx, args.appRef);
    const log = home ? null : await resolveGovernedNode(ctx, args.logRef as string, QUESTION_LOG_ROLE, logMissing);
    const memoryId = (home ?? log as { memoryId: string }).memoryId;
    await requireQuestionWrite(ctx, memoryId);
    // #9642: a log of private questions (in a member's personal memory in the App) takes only private asks, which name the App's shared
    // log; and a private ask names a shared log, never a member's private one, whose writer is not who may ask in the App.
    if (log && (await isPrivateQuestionMemory(ctx.db, memoryId))) {
      invalidQuestion([{ pointer: '/private', message: 'a log of private questions takes only a private ask, through the App\'s shared log' }]);
    }
    // #5751: `grant` keeps a top-level `__proto__` through the parse (jsonObjectInput); refused after the write gate.
    assertNoReservedJsonKey({ grant: input.grant });
    const authorizes = input.authorizes ?? false;
    const tier = input.tier ?? (authorizes ? 'signed' : 'answered');
    if (authorizes && tier !== 'signed') {
      throw questionError('QUESTION_TIER_TOO_LOW', 'A question that authorizes something must be at the signed tier.', { tier });
    }
    if (!authorizes && input.grant != null) invalidQuestion([{ pointer: '/grant', message: 'a grant needs authorizes: true' }]);
    const actor = actorOf(ctx);
    const options = optionsOf(input, '/options') ?? [];
    if (askPrivately === true) {
      // #9723 item 13: `log` is null only for an ask by App, which the check above refused; narrowing here makes a lost check a compile error.
      if (!log) return invalidQuestion(PRIVATE_ASK_BY_APP);
      return askPrivateQuestion(ctx, { sharedLog: log, ref, input, taskRef, authorizes, tier, options, actor });
    }

    const effects: Array<() => void> = [];
    const id = await withQuestionEntry(ctx, memoryId, async () => {
      if (home) return planAskByApp(ctx.db, home);
      // The candidate, read without reserving it: the next number and the address keys its create will take. The locked
      // allocation below must still name this candidate, or the whole attempt rolls back and plans again.
      const seen = await ctx.db.node.findUnique({ where: { id: (log as { id: string }).id }, select: LOG_ROW_SELECT });
      if (!seen || seen.deletedAt || seen.memoryId !== memoryId || seen.role !== QUESTION_LOG_ROLE) return { keys: [] };
      const seenData = parseLogData(seen);
      const candidate = questionLoc(seen.loc, questionCode(seenData.prefix, (await highWaterN(ctx.db, seen, seenData)) + 1));
      return { keys: ancestorLocs(candidate), candidate };
    }, (txCtx) => requireQuestionWrite(txCtx, memoryId), async (tx, txCtx, planned) => {
      // #9675: an ask by App makes the log "Questions" here, in this transaction, when the plan found none; every refusal below
      // (and a failed write) rolls the log, the list and its audit record back with the question.
      const { row: logRow, data: logData } = home && planned.createsLog
        ? await createFirstLogOfApp(tx, txCtx, ctx, home, effects)
        : await lockLog(tx, home ? requireLogId(planned) : (log as { id: string }).id, memoryId, ref);
      const taskId = taskRef == null ? null : await linkedTaskId(txCtx, tx, memoryId, taskRef);
      // #1715: the log's sets may name merged-away accounts; compare, and
      // store, who each one is now. The log's own record is not rewritten.
      // #9576: the default deciders are the App's one list (the log's own only until the managers choose one).
      const defaults = await survivors(tx, effectiveDefaultDeciders(await appDefaultDecidersOfMemory(tx, memoryId), logData.defaultDeciders));
      const eligibleSet = new Set(await survivors(tx, [...defaults, ...logData.eligibleDeciders]));
      let deciders = await survivors(tx, input.deciders ? uniqueIds(input.deciders, '/deciders') : defaults);
      const outside = deciders.filter((u) => !eligibleSet.has(u));
      if (outside.length > 0) {
        throw questionError('QUESTION_DECIDER_NOT_ELIGIBLE', `Deciders can be narrowed from the log's set, never widened: ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} not eligible in this log.`, { userIds: outside });
      }
      const assignee = input.assignee == null ? null : (await survivors(tx, [await assigneeWriteId(tx, input.assignee)]))[0];
      // #9576 (cor:dmo:140:05, S11, S12): an assignee outside the question's deciders is ADDRESSED: any person who is a member of the App
      // and can write the log's memory becomes the assignee and one of the deciders, beside the defaults. One check, whatever the surface.
      if (assignee != null && !deciders.includes(assignee)) {
        await requireAddressable(txCtx, memoryId, assignee, authorizes, defaults);
        deciders = [...deciders, assignee];
      }
      await assertDecidersEligible(txCtx, memoryId, deciders);

      const n = (await highWaterN(tx, logRow, logData)) + 1;
      const code = questionCode(logData.prefix, n);
      const loc = questionLoc(logRow.loc, code);
      // The plan declared the address keys of its candidate. Another asker moving the counter changes the code, not those keys (a
      // question's create takes its strict ancestors, which are the log's), so an allocation whose keys EQUAL the held keys (not a subset: a moved log must restart, Bill's ruling on #6611) goes
      // on under them: retrying it would make every asker queued on one log retry once per winner ahead of it. A log that moved
      // changes the keys: that attempt rolls back whole and plans again.
      const lockedKeys = ancestorLocs(loc);
      if (loc !== planned.candidate && !(lockedKeys.length === planned.keys.length && lockedKeys.every((key) => planned.keys.includes(key)))) entryDrift();
      const squatter = await tx.node.findUnique({ where: { loc_memoryId: { loc, memoryId: memoryId } }, select: { id: true } });
      if (squatter) {
        // Unreachable through the guarded paths (a log's code space is closed
        // to every other writer); loud, so an operator can move the squatter.
        throw questionError('QUESTION_CONTAINED', `The next code ${code} is occupied by another node at "${loc}"; move it out of the log before asking.`, { loc });
      }
      const data = await finalize(tx, {
        codec: QUESTION_CODEC, renderer: CURRENT_QUESTION_RENDERER, kind: 'question',
        logId: logRow.id, code, n,
        title: input.title, background: input.background ?? null, whyNow: input.whyNow ?? null,
        priority: input.priority ?? 'normal', tier, authorizes,
        grant: (input.grant ?? null) as QuestionData['grant'],
        deciders, assignee, askedBy: actor, askedAt: new Date().toISOString(),
        neededBy: input.neededBy ?? null, defaultAction: input.defaultAction ?? null, taskId,
        blocks: input.blocks ?? [], sources: input.sources ?? [],
        specsTouched: input.specsTouched ?? [], specsMustChange: input.specsMustChange ?? [],
        options,
        recommendation: input.recommendation ? { key: input.recommendation.key, by: actor, reason: input.recommendation.reason } : null,
        noRecommendation: input.noRecommendation ?? null,
        answers: [], status: 'open', withdrawn: null,
      });
      const node = await writeNodeCore(
        {
          memoryId: memoryId, loc, role: QUESTION_ROLE, nodeType: 'info', seq: n,
          ...renderedFields(data),
          description: null, contentType: null, alias: null, tags: [], llmModel: null, aiAgent: null,
          isLink: false, objectType: null, edges: [],
        },
        txCtx,
        'create',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' }, ownsKind: 'question', governedContext: 'node-write', transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) } },
      );
      // The counter, as chat roots keep theirs: a sanctioned direct write that
      // asks for a fingerprint refresh, so it is not reconciled as drift. The
      // rendered content carries the issued count, so it is re-rendered in the
      // same write (Diego's P3 on #1690): no revision, and never stale.
      const counted: QuestionLogData = { ...logData, lastCode: n };
      await tx.node.update({
        where: { id: logRow.id },
        data: {
          data: counted as unknown as Prisma.InputJsonValue,
          content: renderQuestionLog(logRow.name, counted),
          revisionContentHash: revisionStateHashRefreshMarker(),
        },
      });
      return (node as { id: string }).id;
    }, { timeout: 60_000, advisory: home ? async (tx, planned) => { if (planned.createsLog) await lockAppDeciders(tx, home.appId); } : undefined });
    for (const effect of effects) effect();
    return loadQuestionView(ctx, id);
  },

  /**
   * §7 — amend a question: title, background, options, recommendation and
   * references; raise the tier. Before any answer, any memory writer; after
   * one, a decider only (and the evidence goes stale). Priority is changed by
   * a decider (Q14); the tier is lowered only by a decider,
   * before an answer, never for an authorizing question (§6.2). Answers never
   * change here.
   */
  amendQuestion: async (
    _: unknown,
    args: { ref: string; input: Record<string, unknown>; expectedRevision: number; reason: string },
    ctx: Context,
  ): Promise<QuestionView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = validateReason(args.reason);
    refuseMalformedCitations(args.input); // #7478: before any read
    const patch = parseOrRefuse(amendInputSchema, lowerEnums(args.input));
    const target = await resolveQuestionForCaller(ctx, args.ref);
    const gate = questionTargetGate(target, args.ref);
    await gate(ctx);
    const actor = actorOf(ctx);
    const effects: Array<() => void> = [];
    await withQuestionEntry(ctx, target.memoryId, async () => ({ keys: [await plannedLoc(ctx, target)] }), gate, async (tx, txCtx, planned) => {
      await requirePlannedQuestionLoc(tx, target, planned);
      const log = await lockPlannedLogShared(tx, target, planned, args.ref);
      const row = await lockQuestion(tx, target.id, target.memoryId, args.ref, args.expectedRevision);
      if (row.loc !== planned.keys[0]) entryDrift(); // the question moved after the plan: its address key was not taken
      requireInLog(row, log, args.ref);
      const [view] = await evaluateRows(tx, [row]);
      const current = requireWritable(view);
      const check = await checkActingDecider(txCtx, current, directDeciderReads(txCtx, log.data, target.memoryId));
      const decider = check.ok;
      const answered = everAnswered(current);
      if (answered && !decider) {
        throw questionError('QUESTION_NOT_DECIDER', answeredActRefusal(current.code, 'amend', check), { questionCode: current.code });
      }
      const next: QuestionData = structuredClone(current);
      if (patch.title != null) next.title = patch.title;
      if (patch.background !== undefined) next.background = patch.background ?? null;
      if (patch.whyNow !== undefined) next.whyNow = patch.whyNow ?? null;
      if (patch.neededBy !== undefined) next.neededBy = patch.neededBy ?? null;
      if (patch.defaultAction !== undefined) next.defaultAction = patch.defaultAction ?? null;
      if (patch.assignee !== undefined && (await isPrivateQuestionMemory(tx, target.memoryId))) {
        // #9642: a private question stays with the one member it asks, its only decider.
        invalidQuestion([{ pointer: '/assignee', message: 'a private question stays with the member it was asked of' }]);
      }
      if (patch.assignee !== undefined) {
        next.assignee = patch.assignee == null ? null : (await survivors(tx, [await assigneeWriteId(tx, patch.assignee)]))[0];
      }
      if (patch.blocks != null) next.blocks = patch.blocks;
      if (patch.sources != null) next.sources = patch.sources;
      if (patch.specsTouched != null) next.specsTouched = patch.specsTouched;
      if (patch.specsMustChange != null) next.specsMustChange = patch.specsMustChange;
      if (patch.priority != null && patch.priority !== current.priority) {
        if (!decider) throw questionError('QUESTION_NOT_DECIDER', 'Only a decider changes the priority of an asked question.', { questionCode: current.code });
        next.priority = patch.priority;
      }
      if (patch.tier != null && patch.tier !== current.tier) {
        if (TIER_RANK[patch.tier] < TIER_RANK[current.tier]) {
          if (current.authorizes || answered) {
            throw questionError('QUESTION_TIER_TOO_LOW', current.authorizes
              ? 'A question that authorizes something stays at the signed tier.'
              : 'The tier cannot be lowered once the question has been answered.', { tier: patch.tier });
          }
          if (!decider) throw questionError('QUESTION_NOT_DECIDER', 'Only a decider lowers the tier.', { questionCode: current.code });
        }
        next.tier = patch.tier;
      }
      const options = optionsOf({ options: patch.options, yesno: patch.yesno }, '/options');
      if (options) {
        const keys = new Set(options.map((o) => o.key));
        const lost = current.answers.filter((a) => a.key != null && !keys.has(a.key));
        if (lost.length > 0) {
          throw questionError('QUESTION_ANSWER_IMMUTABLE', `${current.code}'s options must keep every option it was answered with (${[...new Set(lost.map((a) => a.key))].join(', ')}).`, { questionCode: current.code });
        }
        next.options = options;
        // A free-text question holds no recommendation.
        if (options.length === 0) { next.recommendation = null; next.noRecommendation = null; }
      }
      if (patch.recommendation && patch.noRecommendation) invalidQuestion([{ pointer: '', message: 'give either a recommendation or noRecommendation, not both' }]);
      if (patch.recommendation) {
        next.recommendation = { key: patch.recommendation.key, by: actor, reason: patch.recommendation.reason };
        next.noRecommendation = null;
      } else if (patch.noRecommendation) {
        next.recommendation = null;
        next.noRecommendation = patch.noRecommendation;
      }
      next.status = statusHint(next);
      const final = await finalize(tx, next);
      if (canonicalQuestionJson(final) === canonicalQuestionJson(current)) return; // nothing changed: no revision
      await writeNodeCore(
        { memoryId: target.memoryId, loc: row.loc, ...renderedFields(final), reason },
        txCtx,
        'update',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
          targetNodeId: row.id, guardRevSeq: row.revSeq, ownsKind: 'question', governedContext: 'node-write',
          transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) }, ...askerWriteOptions(target, args.ref),
        },
      );
    }, { timeout: 60_000 });
    for (const effect of effects) effect();
    return loadQuestionView(ctx, target.id);
  },

  /**
   * §7 — withdraw a question (terminal; its code stays consumed). The asker
   * or a decider; once the question has ever been answered, a decider only. A
   * DECIDED question may be withdrawn (no supersession); a terminal one may not.
   */
  withdrawQuestion: async (
    _: unknown,
    args: { ref: string; reason: string; expectedRevision: number },
    ctx: Context,
  ): Promise<QuestionView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = validateReason(args.reason);
    const target = await resolveQuestionForCaller(ctx, args.ref);
    const gate = questionTargetGate(target, args.ref);
    await gate(ctx);
    const effects: Array<() => void> = [];
    await withQuestionEntry(ctx, target.memoryId, async () => ({ keys: [await plannedLoc(ctx, target)] }), gate, async (tx, txCtx, planned) => {
      await requirePlannedQuestionLoc(tx, target, planned);
      const log = await lockPlannedLogShared(tx, target, planned, args.ref);
      const row = await lockQuestion(tx, target.id, target.memoryId, args.ref, args.expectedRevision);
      if (row.loc !== planned.keys[0]) entryDrift(); // the question moved after the plan: its address key was not taken
      requireInLog(row, log, args.ref);
      const [view] = await evaluateRows(tx, [row]);
      const current = requireWritable(view);
      const check = await checkActingDecider(txCtx, current, directDeciderReads(txCtx, log.data, target.memoryId));
      const decider = check.ok;
      if (everAnswered(current) ? !decider : !(decider || (await isAsker(txCtx, current)))) {
        throw questionError(
          everAnswered(current) ? 'QUESTION_NOT_DECIDER' : 'QUESTION_NOT_ASKER',
          everAnswered(current)
            ? answeredActRefusal(current.code, 'withdraw', check)
            : `Only the asker of ${current.code} or one of its deciders may withdraw it.`,
          { questionCode: current.code },
        );
      }
      const next = await finalize(tx, { ...current, withdrawn: { by: actorOf(ctx), at: new Date().toISOString(), reason }, status: 'withdrawn' });
      await writeNodeCore(
        { memoryId: target.memoryId, loc: row.loc, ...renderedFields(next), reason },
        txCtx,
        'update',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
          targetNodeId: row.id, guardRevSeq: row.revSeq, ownsKind: 'question', governedContext: 'node-write',
          transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) }, ...askerWriteOptions(target, args.ref),
        },
      );
    }, { timeout: 60_000 });
    for (const effect of effects) effect();
    return loadQuestionView(ctx, target.id);
  },

  /**
   * #4427 (cor:dmo:140:05, :09) — answer a question, or answer it again. One of its deciders, acting as
   * themselves (see {@link checkActingDecider}); appends an answer entry, earlier entries stay, and a question that
   * is already answered, approved or signed can be answered again on the same node while the entry limit allows
   * (cor:dmo:140:03, MAX_ANSWERS). The answer covers
   * exactly the revision the decider saw (`expectedRevision`, required). The identical answer again with no
   * reason writes nothing (text and reason are trimmed at input, so surrounding whitespace is no difference); the
   * revision label never carries the free text.
   */
  answerQuestion: async (
    _: unknown,
    args: { ref: string; input: { optionKey?: string | null; text?: string | null; reason?: string | null; via?: string | null }; expectedRevision: number },
    ctx: Context,
  ): Promise<QuestionView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const given = parseAnswerInput(args.input);
    return answerAct(ctx, args.ref, args.expectedRevision, (current, by) => {
      if (given.optionKey != null && !current.options.some((o) => o.key === given.optionKey)) {
        throw questionError('QUESTION_UNKNOWN_OPTION', `${current.code} has no option "${given.optionKey}".`, { optionKey: given.optionKey, questionCode: current.code });
      }
      const standing = currentAnswer(current);
      // #4569: an entry stored before input was trimmed may still carry the whitespace, so it is compared trimmed too.
      const standingText = standing?.text?.trim() || null;
      if (standing && standing.key === given.optionKey && standingText === given.text && given.reason == null) return null;
      const entry: AnswerEntry = { kind: 'answer', key: given.optionKey, text: given.text, reason: given.reason, by, at: new Date().toISOString(), via: given.via };
      const label = clipLabel(`answer ${given.optionKey ?? '(text)'}${given.reason ? `: ${given.reason}` : ''}`);
      return { entry, label };
    });
  },

  /**
   * #4427 — take the standing answer back: the question is OPEN again and the answer stays in its history as
   * a retraction entry. Same callers and gate as {@link answerQuestion}; QUESTION_NOT_ANSWERED when no answer stands.
   */
  retractQuestionAnswer: async (
    _: unknown,
    args: { ref: string; expectedRevision: number; reason?: string | null; via?: string | null },
    ctx: Context,
  ): Promise<QuestionView> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = shortOrNull(args.reason, '/reason');
    const via = answerVia(args.via);
    return answerAct(ctx, args.ref, args.expectedRevision, (current, by) => {
      if (currentAnswer(current) == null) {
        throw questionError('QUESTION_NOT_ANSWERED', `${current.code} has no standing answer to take back.`, { questionCode: current.code });
      }
      const entry: AnswerEntry = { kind: 'retraction', key: null, text: null, reason, by, at: new Date().toISOString(), via };
      return { entry, label: clipLabel(`take back answer${reason ? `: ${reason}` : ''}`) };
    });
  },

  /**
   * Q8 — a platform admin hard-deletes a question that was NEVER answered,
   * recording actor, reason, code and the content's hash on the log (a log
   * revision). The code stays consumed.
   */
  purgeUnansweredQuestion: async (_: unknown, args: { ref: string; reason: string }, ctx: Context): Promise<boolean> => {
    requireCallerIdentity(ctx);
    refuseImpersonation(ctx);
    const reason = validateReason(args.reason);
    const target = await resolveGovernedNode(ctx, args.ref, QUESTION_ROLE, questionMissing);
    const requireAdmin = async (c: ContextBase) => {
      if (!isPlatformAdmin(c)) throw questionError('QUESTION_FORBIDDEN', 'Only a platform admin may purge a question.');
    };
    await requireAdmin(ctx);
    const effects: Array<() => void> = [];
    await withQuestionEntry(ctx, target.memoryId, async () => {
      // The purge rewrites the LOG (its purge record), so the log's address is the one key it takes.
      const at = { memoryId: target.memoryId, loc: await plannedLoc(ctx, target) };
      const logSeen = await logOfQuestion(ctx.db, at);
      return { keys: logSeen ? [logSeen.loc] : [] };
    }, requireAdmin, async (tx, txCtx, planned) => {
      const nowLoc = (await tx.node.findUnique({ where: { id: target.id }, select: { loc: true } }))?.loc ?? target.loc;
      const logRow = await logOfQuestion(tx, { memoryId: target.memoryId, loc: nowLoc });
      if (!logRow) throw new Error(`question ${target.id} has no log`);
      const { row: lockedLog, data: logData } = await lockLog(tx, logRow.id, target.memoryId, args.ref);
      if (planned.keys[0] !== lockedLog.loc) entryDrift(); // the log moved after the plan: its address key was not taken
      const row = await lockQuestion(tx, target.id, target.memoryId, args.ref);
      const [view] = await evaluateRows(tx, [row]);
      const d = view.evaluation.question;
      // #4426 §6: a node asked in the pre-#4426 format can never have an answer (no
      // answer operation existed for it) and no door will touch it, so a purge is
      // its only way out. Any other unparsed node stays refused.
      const legacy = !d && (row.data as { codec?: unknown } | null)?.codec === LEGACY_DECISION_CODEC && row.seq != null && row.seq >= 1;
      if (!d && !legacy) {
        throw questionError('QUESTION_INVALID', `This question is ${view.evaluation.state}; its answers cannot be established, so it is not purged.`, { state: view.evaluation.state });
      }
      if (!d && legacyMayHoldAnswers(row.data)) {
        throw questionError('QUESTION_ANSWERED', 'This question is in the old format and its payload shows an answer, an authorization record or an unreadable history, so it is never purged.', { state: view.evaluation.state });
      }
      const cached = questionDataSchema.safeParse(row.data);
      if (d && (everAnswered(d) || (cached.success && everAnswered(cached.data)))) {
        throw questionError('QUESTION_ANSWERED', `${d.code} has been answered, so it is never purged; withdraw it.`, { questionCode: d.code });
      }
      const purgedCode = d ? d.code : row.loc.slice(row.loc.lastIndexOf(':') + 1);
      const purgedN = d ? d.n : (row.seq as number);
      const descendants = await tx.node.count({ where: { memoryId: target.memoryId, loc: { startsWith: escapePrismaLikePattern(`${row.loc}:`) } } });
      if (descendants > 0) throw questionContainedError('Purging this question', [row.loc]);
      const data: QuestionLogData = questionLogDataSchema.parse({
        ...logData,
        lastCode: Math.max(logData.lastCode, purgedN),
        purges: [...logData.purges, {
          code: purgedCode, n: purgedN, by: txCtx.userId!, at: new Date().toISOString(), reason,
          contentHash: createHash('sha256').update(row.content ?? '', 'utf8').digest('hex'),
        }],
        lastAction: { op: 'purge', by: actorOf(ctx), at: new Date().toISOString(), reason },
      });
      await writeNodeCore(
        { memoryId: target.memoryId, loc: lockedLog.loc, ...logContentOf(lockedLog.name, data), reason: clipLabel(`purge ${purgedCode}: ${reason}`) },
        txCtx,
        'update',
        { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
          targetNodeId: lockedLog.id, ownsKind: 'question', governedContext: 'node-write',
          transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) },
        },
      );
      await hardDeleteThreadsOfTargets(tx, [row.id]);
      await deletePendingEdgesTargetingNodes(tx, [row.id]);
      const res = await tx.node.deleteMany({ where: { id: row.id, memoryId: target.memoryId } });
      if (res.count !== 1) throw questionMissing(args.ref);
    }, { timeout: 60_000 });
    for (const effect of effects) effect();
    return true;
  },
};

// ─── Reads ───────────────────────────────────────────────────────────────────

/**
 * #4428 §1 — the effective assignee of each view, in one worker query and one merge lookup for the
 * whole batch: the stored assignee (through `survivorOf`), else the holder of the asking worker.
 * Computed at read because a worker changes holder; a stored default would go stale.
 */
async function attachEffectiveAssignees(db: Pick<Tx, 'worker' | '$queryRaw'>, views: QuestionView[]): Promise<QuestionView[]> {
  const explicit = [...new Set(views.map((v) => v.shown?.assignee).filter((id): id is string => !!id))];
  const workerIds = [...new Set(views.filter((v) => !v.shown?.assignee).map((v) => v.shown?.askedBy.workerId).filter((id): id is string => !!id))];
  const holders = new Map<string, string | null>();
  if (workerIds.length > 0) {
    for (const w of await db.worker.findMany({ where: { id: { in: workerIds } }, select: { id: true, heldByUserId: true } })) {
      holders.set(w.id, w.heldByUserId);
    }
  }
  // One merge lookup covers explicit assignees AND worker holders, so display and filter agree after a merge.
  const mergeIds = [...new Set([...explicit, ...[...holders.values()].filter((id): id is string => !!id)])];
  const links = mergeIds.length > 0 ? await mergeLinksFrom(db, mergeIds) : [];
  for (const v of views) {
    const stored = v.shown?.assignee;
    const from = stored ?? (v.shown?.askedBy.workerId ? holders.get(v.shown.askedBy.workerId) ?? null : null);
    v.effectiveAssigneeFromId = from;
    v.effectiveAssigneeId = from ? survivorOf(links, from) : null;
  }
  return views;
}

async function loadQuestionView(ctx: Context, id: string): Promise<QuestionView> {
  const row = await ctx.db.node.findUnique({ where: { id }, select: QUESTION_ROW_SELECT });
  if (!row || row.deletedAt || row.role !== QUESTION_ROLE) throw questionMissing(id);
  const [view] = await attachEffectiveAssignees(ctx.db as unknown as Tx, await evaluateRows(ctx.db as unknown as Tx, [row]));
  return view;
}

async function loadLogView(ctx: Context, ref: string): Promise<QuestionLogView | null> {
  let log: { id: string };
  try {
    log = await resolveGovernedNode(ctx, ref, QUESTION_LOG_ROLE, logMissing);
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions.code === 'QUESTION_LOG_NOT_FOUND') return null;
    throw error;
  }
  const row = await ctx.db.node.findUniqueOrThrow({ where: { id: log.id }, select: LOG_ROW_SELECT });
  return { row, data: parseLogData(row) };
}

/**
 * #9642: a log the caller cannot read, for a code lookup, only when it is a log of private questions; the question the code names
 * is then judged by the asker predicate before anything is returned. Null for anything else.
 */
async function privateLogOfAsker(ctx: Context, ref: string): Promise<QuestionLogView | null> {
  const id = await nodeIdNamedBy(ctx, ref);
  if (id == null) return null;
  const row = await ctx.db.node.findUnique({ where: { id }, select: LOG_ROW_SELECT });
  if (!row || row.deletedAt || row.role !== QUESTION_LOG_ROLE || !(await isPrivateQuestionMemory(ctx.db, row.memoryId))) return null;
  const parsed = questionLogDataSchema.safeParse(row.data);
  return parsed.success ? { row, data: parsed.data } : null;
}

const STATE_ORDER: Record<QuestionState, number> = {
  OPEN: 0, ANSWERED_UNCONFIRMED: 1, STALE: 2, TAMPERED: 3, UNVERIFIABLE: 4, DECIDED: 5, WITHDRAWN: 6,
};
const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;

type QuestionSortName = 'PORTAL_DEFAULT' | 'CODE' | 'ASKED_AT_DESC' | 'ASKED_AT_ASC' | 'PRIORITY_DESC' | 'ANSWERED_AT_DESC';

const answeredAtOf = (v: QuestionView): string | null => (v.shown ? currentAnswer(v.shown)?.at ?? null : null);

export function sortViews(views: QuestionView[], sort: QuestionSortName): QuestionView[] {
  const n = (v: QuestionView) => v.shown?.n ?? v.row.seq ?? 0;
  const rank = (v: QuestionView) => PRIORITY_RANK[v.shown?.priority ?? 'normal'];
  const askedAt = (v: QuestionView) => v.shown?.askedAt ?? '';
  // #4604 F3: a loc is unique only inside one memory, and an App-scope list spans memories, so two rows can share n AND loc. The last key
  // is the row id (unique), on EVERY comparator, so the order is total: for a fixed set of rows, two requests give one order (inserts, deletes
  // and changed sort keys between requests can still shift offsets).
  const byId = (a: QuestionView, b: QuestionView) => (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0);
  // Every sort ends in the same stable tiebreak: n descending, then loc, then id.
  const tie = (a: QuestionView, b: QuestionView) => n(b) - n(a) || a.row.loc.localeCompare(b.row.loc) || byId(a, b);
  if (sort === 'CODE') return [...views].sort((a, b) => n(a) - n(b) || a.row.loc.localeCompare(b.row.loc) || byId(a, b));
  if (sort === 'ASKED_AT_DESC') return [...views].sort((a, b) => askedAt(b).localeCompare(askedAt(a)) || tie(a, b));
  if (sort === 'ASKED_AT_ASC') return [...views].sort((a, b) => askedAt(a).localeCompare(askedAt(b)) || tie(a, b));
  if (sort === 'PRIORITY_DESC') return [...views].sort((a, b) => rank(a) - rank(b) || askedAt(b).localeCompare(askedAt(a)) || tie(a, b));
  if (sort === 'ANSWERED_AT_DESC') {
    return [...views].sort((a, b) => {
      const x = answeredAtOf(a), y = answeredAtOf(b);
      if (x === null || y === null) return x === y ? tie(a, b) : x === null ? 1 : -1;
      return y.localeCompare(x) || tie(a, b);
    });
  }
  // Uma's list sort (§8.4, #4426): priority (urgent first), open-before-answered, then newest ask.
  return [...views].sort((a, b) =>
    rank(a) - rank(b) ||
    STATE_ORDER[a.evaluation.state] - STATE_ORDER[b.evaluation.state] ||
    askedAt(b).localeCompare(askedAt(a)) ||
    tie(a, b));
}

/** #4428 §2 — the memories of an App the caller can read, or null when the App does not resolve. */
async function readableAppMemoryIds(ctx: Context, appRef: string): Promise<string[]> {
  let app: { id: string };
  try {
    app = await resolveAppRef(ctx.db, appRef);
  } catch (error) {
    // An unknown App answers like one with nothing to show: no existence oracle.
    // #4893: every ref-resolution failure joins it — a malformed ref shows nothing either.
    if (isAppRefResolutionFailure(error)) return [];
    throw error;
  }
  const accessible = await getAccessibleMemoryIds(ctx);
  const memories = await ctx.db.memory.findMany({
    where: { appId: app.id, deletedAt: null, id: { in: accessible } },
    select: { id: true },
  });
  return memories.map((m) => m.id);
}

/** #5280: what a filter ref resolves to when it names nothing, or names something the caller may not read. Matches no question. */
const NOTHING: unique symbol = Symbol('names-nothing');
type FilterId = string | typeof NOTHING;

/**
 * #5280: the typed refusals of a malformed ref (URN_NOT_QUALIFIED, the parse error's BAD_USER_INPUT) are kept; every other
 * name-resolution outcome, an ambiguous legacy URN included (#2975 ruling (a)), names nothing. A fault propagates.
 */
function foldFilterMiss(error: unknown): typeof NOTHING {
  if (error instanceof UrnNotQualifiedError || error instanceof UrnParseError) throw error;
  if (refNamesNothing(error, { ambiguousNamesNothing: true })) return NOTHING;
  throw error;
}

/** #5887 (cor:api:140:00): a user ref is an id or an `hrn:user:` URN; anything else (a bare handle included) is URN_NOT_QUALIFIED. */
function assertUserRefShape(ref: string): string {
  const trimmed = ref.trim();
  if (isIdShape(trimmed)) return trimmed;
  let user = false;
  try { user = parseUrnV2(trimmed).type === 'user'; } catch { /* not a URN: refused below */ }
  if (!user) throw new UrnNotQualifiedError(ref);
  return trimmed;
}

/**
 * #5887 (cor:api:140:00, :01, :02): the assignee an `askQuestion` / `amendQuestion` names, an id or `hrn:user:<handle>`.
 * The shape is judged first (`assertUserRefShape`, as `askerWorkerFilterId` does). A well-formed ref that names no live
 * user (absent, soft-deleted) becomes a fresh random id, so it fails the decider check exactly as an unknown id does and
 * the ref is never carried further; the refusal never quotes it. The answers carry the same code, message and extensions
 * for every miss; the response time of a lookup against a skipped one is not equalised. Runs after the log write gate and
 * before the decider check. Soft-deleted users are excluded by default.
 */
async function assigneeWriteId(db: Parameters<typeof resolveUserRef>[0], ref: string): Promise<string> {
  const trimmed = assertUserRefShape(ref);
  if (isIdShape(trimmed)) return trimmed;
  try { return (await resolveUserRef(db, trimmed)).id; } catch (e) {
    if (e instanceof UrnNotQualifiedError || e instanceof UrnParseError) throw e;
    if (refNamesNothing(e, { ambiguousNamesNothing: true })) return generateId();
    throw e;
  }
}

/**
 * #5280: `assigneeRef`, a user by PK or `hrn:user:<handle>`. Identity only, soft-deleted rows included, as the PK compare it
 * replaces: the answer is computed over the questions the caller can already read, so a user the caller shares nothing with
 * answers exactly as one that does not exist (an empty match).
 */
async function assigneeFilterId(ctx: Context, ref: string): Promise<FilterId> {
  // #5887 (cor:api:140:00): a bare handle is no user ref; the shape is judged first, as for `askedByWorkerRef`.
  const trimmed = assertUserRefShape(ref);
  try { return (await resolveUserRef(ctx.db, trimmed, { includeDeleted: true })).id; } catch (e) { return foldFilterMiss(e); }
}

/**
 * #5280: `askedByWorkerRef`, through the READABLE worker resolver (cor:api:140:03): an unreadable worker is the same
 * WORKER_NOT_FOUND as an absent one, and both name nothing. That resolver folds a malformed ref into not-found too, so the
 * shape is judged first: a ref that is neither an id nor an `hrn:worker:` URN is URN_NOT_QUALIFIED, as for every other ref.
 */
async function askerWorkerFilterId(ctx: Context, ref: string): Promise<FilterId> {
  const trimmed = ref.trim();
  if (!isIdShape(trimmed)) {
    let worker = false;
    try { worker = parseUrnV2(trimmed).type === 'worker'; } catch { /* judged below */ }
    if (!worker) throw new UrnNotQualifiedError(ref);
  }
  try { return (await resolveReadableWorkerRef(ctx, ref)).worker.id; } catch (e) {
    if (e instanceof GraphQLError && e.extensions.code === 'WORKER_NOT_FOUND') return NOTHING;
    throw e;
  }
}

/**
 * #5280: `askedByAppRef`, an App by PK or URN, then the App READ gate: an App the caller may not read names nothing, exactly
 * as an absent one. An App key reads its own App.
 */
async function askerAppFilterId(ctx: Context, ref: string): Promise<FilterId> {
  let id: string;
  try { ({ id } = await resolveAppRef(ctx.db, ref)); } catch (e) { return foldFilterMiss(e); }
  if (!ctx.userId && ctx.appId === id) return id;
  const app = await ctx.db.app.findUnique({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
  return app && await canReadApp(ctx, app) ? id : NOTHING;
}

/**
 * #4428 §5, #9340 — the readable memories a question-log listing covers: exactly one of appRef and memoryRef; an unknown or
 * unreadable scope is no memory at all, so nothing tells them apart. The one gate `questionLogs` and the MCP page both use.
 */
async function questionLogScopeMemoryIds(args: { appRef?: string | null; memoryRef?: string | null }, ctx: Context): Promise<string[]> {
  if ((args.appRef == null) === (args.memoryRef == null)) {
    throw new GraphQLError('Give exactly one of appRef and memoryRef.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  let memoryIds: string[];
  if (args.appRef != null) {
    memoryIds = await readableAppMemoryIds(ctx, args.appRef);
  } else {
    let memory: { id: string };
    try {
      memory = await resolveMemoryRef(ctx.db, args.memoryRef!);
    } catch (error) {
      if (error instanceof EntityNotFoundError) return [];
      throw error;
    }
    memoryIds = (await isMemoryReadableCached(ctx, memory.id)) ? [memory.id] : [];
  }
  return memoryIds;
}

/**
 * #9340 (cor:api:120:04) — one page of the question logs `questionLogs` lists, for the MCP tool: counted and read in SQL, so
 * more logs than the GraphQL field's cap answer a page with their total instead of a refusal. Ordered by memory id, loc, then
 * node id (the last key is unique). The GraphQL field keeps its cap and its refusal.
 */
export async function questionLogsPage(
  args: { appRef?: string | null; memoryRef?: string | null },
  ctx: Context,
  page: { limit: number; offset: number },
): Promise<{ items: QuestionLogView[]; total: number }> {
  const memoryIds = await questionLogScopeMemoryIds(args, ctx);
  if (memoryIds.length === 0) return { items: [], total: 0 };
  const where = { role: QUESTION_LOG_ROLE, deletedAt: null, memoryId: { in: memoryIds } };
  const [total, rows] = await Promise.all([
    ctx.db.node.count({ where }),
    ctx.db.node.findMany({ where, select: LOG_ROW_SELECT, orderBy: [{ memoryId: 'asc' }, { loc: 'asc' }, { id: 'asc' }], skip: page.offset, take: page.limit }),
  ]);
  return { items: rows.map((row) => ({ row, data: parseLogData(row) })), total };
}

export const questionQueries = {
  /** §6.1a — a log's settings, under its memory's read gate. Null when missing or unreadable. */
  questionLog: (_: unknown, { ref }: { ref: string }, ctx: Context) => loadLogView(ctx, ref),

  /**
   * One question by ref (id or URN), or by code (`QA`)
   * within a log. Null when missing or unreadable (no existence oracle).
   */
  question: async (
    _: unknown,
    args: { ref?: string | null; code?: string | null; logRef?: string | null },
    ctx: Context,
  ): Promise<QuestionView | null> => {
    if ((args.ref == null) === (args.code == null)) {
      throw new GraphQLError('Give exactly one of ref and code (with logRef).', { extensions: { code: 'BAD_USER_INPUT' } });
    }
    let id: string;
    if (args.ref != null) {
      try {
        ({ id } = await resolveQuestionForCaller(ctx, args.ref));
      } catch (error) {
        if (error instanceof GraphQLError && error.extensions.code === 'QUESTION_NOT_FOUND') return null;
        throw error;
      }
    } else {
      if (args.logRef == null) throw new GraphQLError('A code needs logRef.', { extensions: { code: 'BAD_USER_INPUT' } });
      const log = await loadLogView(ctx, args.logRef) ?? await privateLogOfAsker(ctx, args.logRef);
      if (!log) return null;
      const cited = parseQuestionCitation(args.code!, log.data.prefix);
      if (!cited) return null;
      const row = await ctx.db.node.findUnique({
        where: { loc_memoryId: { loc: questionLoc(log.row.loc, cited.code), memoryId: log.row.memoryId } },
        select: { id: true, role: true, deletedAt: true },
      });
      if (!row || row.deletedAt || row.role !== QUESTION_ROLE) return null;
      // #9642: a log the caller reached only as an asker opens only the question they asked.
      if (!(await isMemoryReadableCached(ctx, log.row.memoryId)) && !(await mayReadPrivateQuestion(ctx, row.id))) return null;
      id = row.id;
    }
    return loadQuestionView(ctx, id);
  },

  /**
   * §8.1 — the questions of one log, or (`awaitingMe`) the OPEN questions the
   * caller decides across every memory they can read: the portal's pull cue
   * (r4). Every candidate is evaluated BEFORE filtering, sorting and paging
   * (§5.5); `properties` only narrows the candidate scan, never the answer.
   */
  questions: async (
    _: unknown,
    args: {
      logRef?: string | null; awaitingMe?: boolean | null; appRef?: string | null;
      state?: QuestionState[] | null; tier?: string | null; priority?: string[] | null; authorizes?: boolean | null;
      answered?: boolean | null; assigneeRef?: string | null; unassigned?: boolean | null;
      askedByMe?: boolean | null; askedByWorkerRef?: string | null; askedByAppRef?: string | null; answeredSince?: Date | string | null;
      search?: string | null; sort?: QuestionSortName | null; limit?: number | null; offset?: number | null; assignedToOthers?: boolean | null;
    },
    ctx: Context,
  ): Promise<{ items: QuestionView[]; total: number; assignedToOthers: number }> => {
    const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
    const offset = Math.max(args.offset ?? 0, 0);
    if (args.logRef && args.appRef) {
      throw new GraphQLError('Give logRef or appRef, not both.', { extensions: { code: 'BAD_USER_INPUT' } });
    }
    if (!args.logRef && !args.appRef && !args.awaitingMe) {
      throw new GraphQLError('Give logRef, appRef, or awaitingMe: true.', { extensions: { code: 'BAD_USER_INPUT' } });
    }
    let answeredSince: string | null = null;
    if (args.answeredSince != null) {
      const at = new Date(args.answeredSince);
      if (Number.isNaN(at.getTime())) throw new GraphQLError('answeredSince is not a time.', { extensions: { code: 'BAD_USER_INPUT' } });
      answeredSince = at.toISOString();
    }
    const search = questionSearchTerm(args.search);
    // #5280: each filter ref resolves (PK or URN) before anything is read. A malformed ref keeps its typed refusal; a ref
    // that names nothing and one naming what the caller may not read both become NOTHING, which matches no question.
    const assigneeUserId = args.assigneeRef ? await assigneeFilterId(ctx, args.assigneeRef) : undefined;
    const askedByWorker = args.askedByWorkerRef ? await askerWorkerFilterId(ctx, args.askedByWorkerRef) : undefined;
    const askedByApp = args.askedByAppRef ? await askerAppFilterId(ctx, args.askedByAppRef) : undefined;
    let where: Prisma.NodeWhereInput;
    if (args.awaitingMe) {
      if (!ctx.userId || ctx.impersonation) return { items: [], total: 0, assignedToOthers: 0 };
      const accessible = await getAccessibleMemoryIds(ctx);
      // #1715: a question names the caller by any id merged into theirs.
      const me = [...(await callerIdentities(ctx))];
      where = {
        role: QUESTION_ROLE, deletedAt: null,
        memoryId: { in: accessible },
        OR: me.map((id) => ({ properties: { path: ['deciders'], array_contains: [id] } })),
      };
      if (args.logRef) {
        const log = await loadLogView(ctx, args.logRef);
        if (!log) return { items: [], total: 0, assignedToOthers: 0 };
        where = { ...where, memoryId: log.row.memoryId, loc: { startsWith: escapePrismaLikePattern(`${log.row.loc}:`) } };
      } else if (args.appRef) {
        const ids = new Set(await readableAppMemoryIds(ctx, args.appRef));
        where = { ...where, memoryId: { in: accessible.filter((id) => ids.has(id)) } };
      }
    } else if (args.appRef) {
      const ids = await readableAppMemoryIds(ctx, args.appRef);
      if (ids.length === 0) return { items: [], total: 0, assignedToOthers: 0 };
      where = { role: QUESTION_ROLE, deletedAt: null, memoryId: { in: ids } };
    } else {
      const log = await loadLogView(ctx, args.logRef!);
      if (!log) return { items: [], total: 0, assignedToOthers: 0 };
      where = { role: QUESTION_ROLE, deletedAt: null, memoryId: log.row.memoryId, loc: { startsWith: escapePrismaLikePattern(`${log.row.loc}:`) } };
    }
    const cap = questionListBounds.cap();
    // #4604 F2: ONE statement bounds the evaluation: fetch at most cap + 1 and refuse, before evaluating anything, when the extra row is there.
    // A separate count-then-fetch let an insert between the two statements push the fetch past the cap. The count below only words the refusal.
    // Only askQuestion writes the question role, always directly under a log.
    const rows = await ctx.db.node.findMany({ where, select: QUESTION_ROW_SELECT, take: cap + 1 });
    if (rows.length > cap) {
      // The fetch saw cap + 1 rows, so the list is over the cap; `count` is the larger of a later count and cap + 1, a lower bound at the fetch.
      const count = Math.max(await ctx.db.node.count({ where }), cap + 1);
      throw questionError('QUESTION_LOG_TOO_LARGE_FOR_FILTER', `${count} questions exceed the ${cap} this list evaluates at once.`, { count, cap });
    }
    let views = await attachEffectiveAssignees(ctx.db as unknown as Tx, await evaluateRows(ctx.db as unknown as Tx, rows));
    let assignedToOthers = 0;
    if (args.awaitingMe) {
      const me = await callerIdentities(ctx);
      views = views.filter((v) => v.evaluation.state === 'OPEN' && !!v.evaluation.question?.deciders.some((id) => me.has(id)));
      // #9678 (1): a question addressed to a member who has since left the App is no longer theirs to answer (QUESTION_NOT_DECIDER), so it
      // leaves their list, as does one they can no longer write: the same standing and write access the answer door judges, per log, with the reads of a page shared.
      const standing = await Promise.all(views.map(async (v) => {
        const q = v.evaluation.question;
        const named = q?.deciders.find((id) => me.has(id));
        if (!q || !named) return false;
        const reads = await viewerLogReadsOf(ctx, v.row);
        // #9727: `reads` is null when the log is gone or its payload does not parse; the question then leaves the list (and `total`) without a word, as
        // `viewerMayAnswer` answers false for it. Nothing here can name the log to the caller, and the answer door refuses such a question anyway.
        // This is the answer door's STANDING (namedDeciderStands) and write access, composed on purpose and not `viewerMayAnswer`: that field also
        // answers false for a worker or agent session, an App key or a run (checkActingDecider's person rule) and for a question at its answer cap, and
        // `awaitingMe` has always listed a worker's or key's holder's questions; reusing it would empty that list for them (#9727, Xan 2026-12-31).
        // A reader's QUESTION_FORBIDDEN at the answer door comes from the write gate earlier in the door (requireQuestionWrite), not from this check.
        return !!reads && (await namedDeciderStands(named, q, reads)) && (await reads.mayWriteAsSelf());
      }));
      views = views.filter((_, i) => standing[i]);
      // #9576 (cor:dmo:140:09, S10; QAQD a): what is routed to someone else leaves the list, is counted, and is listed by assignedToOthers: true.
      // The routing is the one every list shows (the stored assignee, else the asking worker's holder), read through the caller's merges.
      const elsewhere = (v: QuestionView): boolean => !!v.effectiveAssigneeId && !me.has(v.effectiveAssigneeId) && !(v.effectiveAssigneeFromId && me.has(v.effectiveAssigneeFromId));
      assignedToOthers = views.filter(elsewhere).length;
      views = views.filter((v) => (args.assignedToOthers ? elsewhere(v) : !elsewhere(v)));
    }
    const tier = toTier(args.tier);
    const priorities = args.priority?.map(toPriority);
    // #4428 §3 — every filter reads the EVALUATED view, never `properties`.
    const assigneeIds = assigneeUserId === undefined ? null : assigneeUserId === NOTHING ? new Set<string>() : await identitiesOf(ctx.db, assigneeUserId);
    const byMe = args.askedByMe ? true : null;
    // The assignee filters match on the routing the caller is shown (a merge is stated only to a reader who may see both ends).
    const mergedEnds = views.flatMap((v) => (v.effectiveAssigneeFromId && v.effectiveAssigneeId && v.effectiveAssigneeFromId !== v.effectiveAssigneeId ? [v.effectiveAssigneeFromId, v.effectiveAssigneeId] : []));
    const visibleEnds = mergedEnds.length > 0 ? await canSeeUserPersonalFieldsMany(ctx, mergedEnds) : new Set<string>();
    views = views.filter((v) => {
      if (args.state && !args.state.includes(v.evaluation.state)) return false;
      if (tier && v.shown?.tier !== tier) return false;
      if (priorities && !(v.shown && priorities.includes(v.shown.priority))) return false;
      if (args.authorizes != null && v.shown?.authorizes !== args.authorizes) return false;
      if (args.answered != null) {
        const st = v.evaluation.state;
        const isAnswered = st === 'ANSWERED_UNCONFIRMED' || st === 'DECIDED' || st === 'STALE';
        if (args.answered ? !isAnswered : st !== 'OPEN') return false;
      }
      const eff = shownEffective(v, visibleEnds);
      // A merge hidden from this caller is not matched through the survivor's identities: only the account named as the routing matches.
      const hiddenMerge = eff !== null && eff === v.effectiveAssigneeFromId && eff !== v.effectiveAssigneeId;
      const mine = !!assigneeIds && eff !== null && (hiddenMerge ? assigneeUserId === eff : assigneeIds.has(eff));
      if (assigneeIds && args.unassigned) { if (!mine && eff !== null) return false; }
      else if (assigneeIds) { if (!mine) return false; }
      else if (args.unassigned != null) { if (args.unassigned ? eff !== null : eff === null) return false; }
      if (askedByWorker !== undefined && (askedByWorker === NOTHING || v.shown?.askedBy.workerId !== askedByWorker)) return false;
      if (askedByApp !== undefined && (askedByApp === NOTHING || v.shown?.askedBy.appId !== askedByApp)) return false;
      if (answeredSince !== null) {
        const at = answeredAtOf(v);
        if (at === null || new Date(at).getTime() < new Date(answeredSince).getTime()) return false;
      }
      // #6390: a literal, case-insensitive substring of the code or title this list returns for the question. It filters the
      // bounded, evaluated candidates like every other filter, so the cap above counts the scope, not the matches.
      if (search !== null && !foldQuestionSearch(questionCodeOf(v)).includes(search) && !foldQuestionSearch(questionTitleOf(v)).includes(search)) return false;
      return true;
    });
    // #4604 F5: the asker pull is judged LAST, on the rows every other filter kept. The caller's identities are resolved LAZILY, once for the
    // request, and only when a surviving row needs them (a user-named asker the worker arm did not already settle): a matching worker, an
    // App-only caller or an unevaluable row never costs a lookup, as under the per-row rule.
    if (byMe) {
      const mine = views.some((v) => !!v.shown && askerNeedsIdentities(ctx, v.shown)) ? await callerIdentities(ctx) : new Set<string>();
      views = views.filter((v) => !!v.shown && isAskerWith(ctx, mine, v.shown));
    }
    const sorted = sortViews(views, args.sort ?? 'PORTAL_DEFAULT');
    return { items: sorted.slice(offset, offset + limit), total: sorted.length, assignedToOthers };
  },

  /**
   * #9576 (cor:dmo:140:01): the App's one list of default question deciders, for a caller who can read a memory of the App; null for an
   * unknown App, one the caller may not read, and an App whose managers have not chosen a list yet (each log then keeps its own).
   */
  appQuestionDeciders: async (_: unknown, args: { appRef: string }, ctx: Context): Promise<AppQuestionDecidersView | null> => {
    if ((await readableAppMemoryIds(ctx, args.appRef)).length === 0) return null;
    const appId = (await resolveAppRef(ctx.db, args.appRef)).id;
    const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { questionDefaultDeciders: true } });
    return app && app.questionDefaultDeciders.length > 0 ? { appId, deciderIds: app.questionDefaultDeciders } : null;
  },

  /**
   * #4428 §5 — the question logs in the readable memories of an App, or in one memory. Exactly one
   * of appRef and memoryRef; an unknown or unreadable scope answers [] so nothing tells them apart.
   */
  questionLogs: async (_: unknown, args: { appRef?: string | null; memoryRef?: string | null }, ctx: Context): Promise<QuestionLogView[]> => {
    const memoryIds = await questionLogScopeMemoryIds(args, ctx);
    if (memoryIds.length === 0) return [];
    const rows = await ctx.db.node.findMany({
      where: { role: QUESTION_LOG_ROLE, deletedAt: null, memoryId: { in: memoryIds } },
      select: LOG_ROW_SELECT,
      orderBy: [{ memoryId: 'asc' }, { loc: 'asc' }],
      take: questionListBounds.logCap() + 1,
    });
    const logCap = questionListBounds.logCap();
    if (rows.length > logCap) {
      throw questionError('QUESTION_LOG_TOO_LARGE_FOR_FILTER', `More than ${logCap} question logs; narrow the scope.`, { cap: logCap });
    }
    return rows.map((row) => ({ row, data: parseLogData(row) }));
  },

  /**
   * #9341 (#2213 S5, cor:api:120:04): `questionLogs` as a page. The same scope rules (exactly one of appRef and memoryRef; an
   * unknown or unreadable scope is the empty page) and the same logs in the same order (memory id, then loc: unique per memory;
   * row id last), with the real total. It has no cap of 200: a scope with 201 logs answers `total` 201 where `questionLogs` refuses
   * QUESTION_LOG_TOO_LARGE_FOR_FILTER, and the pages reach every log.
   */
  questionLogsPage: async (_: unknown, args: { appRef?: string | null; memoryRef?: string | null; limit?: number | null; offset?: number | null }, ctx: Context) => {
    const memoryIds = await questionLogScopeMemoryIds(args, ctx);
    const { take, skip } = pageArgs(args);
    if (memoryIds.length === 0) return pageEnvelope([] as QuestionLogView[], 0, skip);
    const where = { role: QUESTION_LOG_ROLE, deletedAt: null, memoryId: { in: memoryIds } };
    const [total, rows] = await ctx.db.$transaction([
      ctx.db.node.count({ where }),
      ctx.db.node.findMany({ where, select: LOG_ROW_SELECT, orderBy: [{ memoryId: 'asc' }, { loc: 'asc' }, { id: 'asc' }], take, skip }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return pageEnvelope(rows.map((row) => ({ row, data: parseLogData(row) })), total, skip);
  },

  /** §8.1 — the integrity and evidence check, through the one evaluation. */
  verifyQuestion: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    const { id } = await resolveQuestionForCaller(ctx, ref);
    const view = await loadQuestionView(ctx, id);
    const block = view.evaluation.question;
    const cachedCodec = (view.row.data as { codec?: unknown } | null)?.codec;
    const cachedRenderer = (view.row.data as { renderer?: unknown } | null)?.renderer;
    return {
      state: view.evaluation.state,
      findings: view.evaluation.findings,
      codec: block?.codec ?? (typeof cachedCodec === 'string' ? cachedCodec : null),
      renderer: block?.renderer ?? (typeof cachedRenderer === 'string' ? cachedRenderer : null),
      revision: view.row.revSeq,
      approvedRevision: view.row.approvedRevNo,
      approvalIntegrity: view.evaluation.approval.integrity,
      approvalByDecider: view.evaluation.approval.byDecider,
    };
  },
};

// ─── Answer doors (#4427) ────────────────────────────────────────────────────

/** A raw field of a door call: absent, or a string. The doors are reached through GraphQL, whose types guarantee this; a direct caller that bypasses coercion gets the typed refusal, never a TypeError. */
function stringOrAbsent(value: unknown, pointer: string): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') invalidQuestion([{ pointer, message: 'must be a string' }]);
  return value as string;
}

const ANSWER_VIA = new Set(['portal', 'cli', 'mcp', 'api']);

/** Where the answer was given, as the caller states it (a claim, never authority); the default is the API. */
function answerVia(via: unknown, pointer = '/via'): AnswerEntry['via'] {
  const v = (stringOrAbsent(via, pointer) ?? 'API').toLowerCase();
  if (!ANSWER_VIA.has(v)) invalidQuestion([{ pointer, message: 'must be one of PORTAL, CLI, MCP, API' }]);
  return v as AnswerEntry['via'];
}

/**
 * A reason: at most {@link SHORT_TEXT_MAX} characters, line endings normalised; blank counts as not given. Trimmed once
 * here (#4569), and the trimmed value is what is stored and compared. The limit is judged on the text as sent (line
 * endings normalised), before the trim, so surrounding whitespace counts toward it, as it did before the trim.
 */
function shortOrNull(value: unknown, pointer: string): string | null {
  const raw = stringOrAbsent(value, pointer);
  if (raw == null) return null;
  const v = raw.replace(/\r\n?/g, '\n');
  if (v.length > SHORT_TEXT_MAX) invalidQuestion([{ pointer, message: `at most ${SHORT_TEXT_MAX} characters` }]);
  const trimmed = v.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function parseAnswerInput(raw: unknown): {
  optionKey: string | null; text: string | null; reason: string | null; via: AnswerEntry['via'];
} {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) invalidQuestion([{ pointer: '/input', message: 'must be an object' }]);
  const input = raw as Record<string, unknown>;
  const key = stringOrAbsent(input.optionKey, '/input/optionKey');
  let optionKey: string | null = null;
  if (key != null) {
    const parsed = optionKeySchema.safeParse(key);
    if (!parsed.success) invalidQuestion([{ pointer: '/input/optionKey', message: parsed.error.issues[0]?.message ?? 'not an option key' }]);
    optionKey = key;
  }
  let text: string | null = null;
  const rawText = stringOrAbsent(input.text, '/input/text');
  if (rawText != null) {
    const v = rawText.replace(/\r\n?/g, '\n');
    if (v.length > LONG_TEXT_MAX) invalidQuestion([{ pointer: '/input/text', message: `at most ${LONG_TEXT_MAX} characters` }]);
    // #4569: trimmed once, here; the trimmed text is stored and is what the identical-answer no-op compares.
    const trimmed = v.trim();
    text = trimmed.length === 0 ? null : trimmed;
  }
  if (optionKey == null && text == null) invalidQuestion([{ pointer: '/input', message: 'an answer names an option or gives text' }]);
  return { optionKey, text, reason: shortOrNull(input.reason, '/input/reason'), via: answerVia(input.via, '/input/via') };
}

/**
 * The transaction both answer doors share (#4427): resolve the question under the ordinary read gate (an
 * unreadable one is QUESTION_NOT_FOUND), then, in the file's lock order, the log `FOR SHARE`, the question
 * `FOR UPDATE` (stale `expectedRevision` is NODE_WRITE_CONFLICT), a writable state, the acting-decider gate,
 * and only then `decide`: it refuses or returns the entry to append (null writes nothing). The append goes
 * through the one governed door, exactly as amendQuestion does.
 */
async function answerAct(
  ctx: Context,
  ref: string,
  expectedRevision: number,
  decide: (current: QuestionData, by: string) => { entry: AnswerEntry; label: string } | null,
): Promise<QuestionView> {
  const target = await resolveQuestionForCaller(ctx, ref);
  // #9642: the asker of a private question reads it and, before an answer, amends or withdraws it; the member alone answers it.
  if (target.asker) throw questionError('QUESTION_NOT_DECIDER', NOT_A_DECIDER_NOW);
  await requireQuestionWrite(ctx, target.memoryId);
  const effects: Array<() => void> = [];
  await withQuestionEntry(ctx, target.memoryId, async () => ({ keys: [await plannedLoc(ctx, target)] }), (txCtx) => requireQuestionWrite(txCtx, target.memoryId), async (tx, txCtx, planned) => {
    await requirePlannedQuestionLoc(tx, target, planned);
    const log = await lockPlannedLogShared(tx, target, planned, ref);
    const row = await lockQuestion(tx, target.id, target.memoryId, ref, expectedRevision);
    if (row.loc !== planned.keys[0]) entryDrift(); // the question moved after the plan: its address key was not taken
    requireInLog(row, log, ref);
    const [view] = await evaluateRows(tx, [row]);
    const current = requireWritable(view);
    const check = await checkActingDecider(txCtx, current, directDeciderReads(txCtx, log.data, target.memoryId));
    if (!check.ok) throw questionError(check.code, check.message, { questionCode: current.code });
    const act = decide(current, txCtx.userId as string);
    if (!act) return;
    // The last slot is kept for the take-back: an answer may not fill the history. A take-back is refused only once the
    // history is full (MAX_ANSWERS entries), which an answer alone can no longer reach.
    const limit = act.entry.kind === 'retraction' ? MAX_ANSWERS : MAX_ANSWERS - 1;
    if (current.answers.length >= limit) {
      invalidQuestion([{ pointer: act.entry.kind === 'retraction' ? '/expectedRevision' : '/input', message: act.entry.kind === 'answer' ? `this question has reached its limit of ${MAX_ANSWERS} answer entries (the last is kept for taking an answer back)` : `this question's answer history is full (${MAX_ANSWERS} entries), so its standing answer cannot be taken back` }]);
    }
    const next: QuestionData = structuredClone(current);
    next.answers.push(act.entry);
    next.status = statusHint(next);
    const final = await finalize(tx, next);
    await writeNodeCore(
      { memoryId: target.memoryId, loc: row.loc, ...renderedFields(final), reason: act.label },
      txCtx,
      'update',
      { ownerLimit: 'count-only', sizeCeiling: 'skip', authoring: { kind: 'platform', record: 'question' },
        targetNodeId: row.id, guardRevSeq: row.revSeq, ownsKind: 'question', governedContext: 'node-write',
        transaction: { tx, pooledDb: ctx.db, afterCommit: (e) => effects.push(e) },
      },
    );
    await recordOnLinkedTask(tx, txCtx, final, row.id, act.entry.kind);
  }, { timeout: 60_000 });
  for (const effect of effects) effect();
  return loadQuestionView(ctx, target.id);
}

/**
 * #4431 (Questions S7, cor:agt:050:11 Proposed) — after an answer or a take-back is written, one `question.answered`
 * or `question.answer-retracted` event on the task the question blocks, in the same transaction, so a failed write
 * records nothing. The payload is ids, the code, the revision after the write and the state after it: never the
 * answer's option, text or reason. A task that is gone or no longer open gets no event, and the answer stands.
 */
async function recordOnLinkedTask(tx: Tx, txCtx: ContextBase, final: QuestionData, questionId: string, kind: AnswerEntry['kind']): Promise<void> {
  if (final.taskId == null) return;
  // Under the same share lock as the ask (Beckett P2 on #4644): a task that ends concurrently either ends first (no
  // event) or waits until this answer's event has committed. The last lock this transaction takes.
  const task = await lockTaskShared(tx, final.taskId);
  if (!task || !OPEN_TASK_STATUSES.has(task.status)) return;
  const written = await tx.node.findUniqueOrThrow({ where: { id: questionId }, select: QUESTION_ROW_SELECT });
  const [view] = await evaluateRows(tx, [written]);
  await appendTaskEvent(tx, {
    appId: task.appId, taskId: task.id, actor: eventActor(txCtx.userId),
    event: { type: kind === 'answer' ? 'question.answered' : 'question.answer-retracted', questionId, code: final.code, revision: written.revSeq, state: view.evaluation.state },
  });
}

// ─── Field resolvers ─────────────────────────────────────────────────────────

const ENUM = (v: string) => v.toUpperCase().replace(/-/g, '_');

function refOut(r: QuestionRef) {
  return { ref: 'ref' in r ? r.ref : null, node: 'node' in r ? r.node : null, spec: 'spec' in r ? r.spec : null };
}

async function answerOut(ctx: Context, a: AnswerEntry) {
  return {
    kind: ENUM(a.kind), key: a.key, text: a.text, reason: a.reason, byUserId: a.by,
    by: await loadCommentActor(ctx, 'user', a.by), at: a.at, via: ENUM(a.via),
  };
}

const optionOut = (o: QuestionData['options'][number]) => ({ key: o.key, label: o.label, whyChoose: o.whyChoose, whyNot: o.whyNot, risks: o.risks });

async function actorOut(ctx: Context, a: QuestionActor) {
  // Each id goes only with its gated ref: a worker or an App the caller may not read is left out whole, the id included, and a user is
  // named to a signed-in caller or an App key only.
  const worker = a.workerId ? await loadCommentActor(ctx, 'worker', a.workerId) : null;
  const app = a.appId ? await loadCommentActor(ctx, 'app', a.appId) : null;
  return {
    userId: a.userId && mayNameUsers(ctx) ? a.userId : null,
    workerId: worker ? a.workerId : null,
    appId: app ? a.appId : null,
    user: a.userId ? await loadCommentActor(ctx, 'user', a.userId) : null,
    worker,
    app,
  };
}

/** Every user id a stored payload names: its actors' `userId`s, answer marks, and decider lists. */
function userIdsNamedIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) userIdsNamedIn(v, out);
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' && (key === 'userId' || key === 'by' || key === 'assignee')) out.add(v);
      else if (Array.isArray(v) && /deciders$/i.test(key)) for (const id of v) if (typeof id === 'string') out.add(id);
      else userIdsNamedIn(v, out);
    }
  }
  return out;
}

/**
 * #1715 — the account merges a stored payload's user ids follow: the record
 * keeps the merged-away id, and the merge says who it is now. Each link of
 * each chain, oldest first.
 */
async function identityMergesOf(ctx: Context, payload: unknown) {
  const links = await mergeLinksFrom(ctx.db, [...userIdsNamedIn(payload)]);
  // A link states that two accounts are one person: it goes only to a caller who may see the personal fields of BOTH ends
  // (the shared predicate, batched over every end); otherwise the link is left out.
  const visible = await canSeeUserPersonalFieldsMany(ctx, links.flatMap((l) => [l.sourceUserId, l.targetUserId]));
  return Promise.all(links.filter((l) => visible.has(l.sourceUserId) && visible.has(l.targetUserId)).map(async (l) => ({
    fromUserId: l.sourceUserId, from: await loadCommentActor(ctx, 'user', l.sourceUserId),
    toUserId: l.targetUserId, to: await loadCommentActor(ctx, 'user', l.targetUserId),
    mergedAt: l.mergedAt,
  })));
}

/**
 * The effective assignee a caller is shown. A merge is stated only to a caller who may see the personal fields of BOTH
 * accounts (as for `identityMerges`); anyone else is shown the account the routing started from.
 */
async function effectiveAssigneeShownTo(ctx: Context, v: QuestionView): Promise<string | null> {
  const [from, to] = [v.effectiveAssigneeFromId ?? null, v.effectiveAssigneeId ?? null];
  if (!from || !to || from === to) return to;
  return shownEffective(v, await visibleToCaller(ctx, [from, to]));
}

const visibilityTicks = new WeakMap<Context, { ids: Set<string>; visible: Promise<Set<string>> }>();

/**
 * #8372 — `effectiveAssigneeId` and `effectiveAssignee` are field resolvers, so a list of N merged questions asked this
 * once per view (2N times). The calls made synchronously together (how graphql-js starts the fields of a list's rows) share
 * ONE `canSeeUserPersonalFieldsMany` read over every account they name, the shared predicate and nothing of our own. The
 * sharing lasts to the next microtask checkpoint, like {@link viewerLogReadsOf}: a later read asks again. Each caller gets
 * back only the accounts it named, so the answer is what asking alone would have given (the predicate judges each target on
 * its own); a database error rejects every call that shares the read.
 */
async function visibleToCaller(ctx: Context, ids: readonly string[]): Promise<Set<string>> {
  let tick = visibilityTicks.get(ctx);
  if (!tick) {
    const fresh = { ids: new Set<string>(), visible: undefined as unknown as Promise<Set<string>> };
    fresh.visible = Promise.resolve().then(() => {
      if (visibilityTicks.get(ctx) === fresh) visibilityTicks.delete(ctx);
      return canSeeUserPersonalFieldsMany(ctx, [...fresh.ids]);
    });
    visibilityTicks.set(ctx, fresh);
    tick = fresh;
  }
  for (const id of ids) tick.ids.add(id);
  const all = await tick.visible;
  return new Set(ids.filter((id) => all.has(id)));
}

/** The same rule over a visibility set already read for a batch of views (the list filter matches on what the caller is shown). */
function shownEffective(v: QuestionView, visible: ReadonlySet<string>): string | null {
  const [from, to] = [v.effectiveAssigneeFromId ?? null, v.effectiveAssigneeId ?? null];
  if (!from || !to || from === to) return to;
  return visible.has(from) && visible.has(to) ? to : from;
}

const users = (ctx: Context, ids: readonly string[]) =>
  Promise.all(ids.map((id) => loadCommentActor(ctx, 'user', id))).then((refs) => refs.filter((r): r is CommentActorRef => r != null));

export const questionFieldResolvers = {
  Question: {
    id: (v: QuestionView) => v.row.id,
    urn: (v: QuestionView, _: unknown, ctx: Context) => resolveNodeUrnField(v.row, ctx),
    portalUrl: async (v: QuestionView, _: unknown, ctx: Context) => portalUrlForUrn(await resolveNodeUrnField(v.row, ctx)),
    code: questionCodeOf,
    n: (v: QuestionView) => v.shown?.n ?? v.row.seq ?? 0,
    logId: (v: QuestionView) => v.shown?.logId ?? null,
    title: questionTitleOf,
    priority: (v: QuestionView) => ENUM(v.shown?.priority ?? 'normal'),
    tier: (v: QuestionView) => ENUM(v.shown?.tier ?? 'signed'),
    authorizes: (v: QuestionView) => v.shown?.authorizes ?? false,
    state: (v: QuestionView) => v.evaluation.state,
    background: (v: QuestionView) => v.shown?.background ?? null,
    whyNow: (v: QuestionView) => v.shown?.whyNow ?? null,
    answered: (v: QuestionView) => !!v.shown && currentAnswer(v.shown) != null,
    options: (v: QuestionView) => (v.shown?.options ?? []).map(optionOut),
    recommendation: async (v: QuestionView, _: unknown, ctx: Context) => {
      const r = v.shown?.recommendation;
      return r ? { key: r.key, reason: r.reason, by: await actorOut(ctx, r.by) } : null;
    },
    noRecommendationReason: (v: QuestionView) => v.shown?.noRecommendation?.reason ?? null,
    answer: async (v: QuestionView, _: unknown, ctx: Context) => {
      const a = v.shown ? currentAnswer(v.shown) : null;
      return a ? answerOut(ctx, a) : null;
    },
    answers: (v: QuestionView, _: unknown, ctx: Context) => Promise.all((v.shown?.answers ?? []).map((a) => answerOut(ctx, a))),
    neededBy: (v: QuestionView) => v.shown?.neededBy ?? null,
    defaultAction: (v: QuestionView) => v.shown?.defaultAction ?? null,
    blocks: (v: QuestionView) => (v.shown?.blocks ?? []).map(refOut),
    sources: (v: QuestionView) => (v.shown?.sources ?? []).map(refOut),
    specsTouched: (v: QuestionView) => (v.shown?.specsTouched ?? []).map(refOut),
    specsMustChange: (v: QuestionView) => (v.shown?.specsMustChange ?? []).map(refOut),
    assigneeId: (v: QuestionView) => v.shown?.assignee ?? null,
    assignee: (v: QuestionView, _: unknown, ctx: Context) => (v.shown?.assignee ? loadCommentActor(ctx, 'user', v.shown.assignee) : null),
    effectiveAssigneeId: (v: QuestionView, _: unknown, ctx: Context) => effectiveAssigneeShownTo(ctx, v),
    effectiveAssignee: async (v: QuestionView, _: unknown, ctx: Context) => {
      const id = await effectiveAssigneeShownTo(ctx, v);
      return id ? loadCommentActor(ctx, 'user', id) : null;
    },
    taskId: (v: QuestionView) => v.shown?.taskId ?? null,
    deciderIds: (v: QuestionView) => v.shown?.deciders ?? [],
    deciders: (v: QuestionView, _: unknown, ctx: Context) => users(ctx, v.shown?.deciders ?? []),
    viewerIsDecider: async (v: QuestionView, _: unknown, ctx: Context) => !!v.shown && (await isDecider(ctx, v.shown)),
    viewerMayAnswer: async (v: QuestionView, _: unknown, ctx: Context) => {
      // The same gate as the doors, on the read client; a state no door writes to is never answerable.
      const state = v.evaluation.state;
      if (!v.shown || !v.evaluation.question || BLOCKED_STATES.has(state)) return false;
      // At MAX_ANSWERS - 1 entries answerAct refuses a new answer (the last slot is kept for a take-back), so no one may
      // answer; a retraction is refused only at MAX_ANSWERS, so this field says nothing about whether one can still be made.
      if (v.shown.answers.length >= MAX_ANSWERS - 1) return false;
      // #4569: the rows of a page share their log's reads; the answer per question is the same as reading them alone.
      const reads = await viewerLogReadsOf(ctx, v.row);
      if (!reads) return false;
      return (await checkActingDecider(ctx, v.shown, reads)).ok;
    },
    identityMerges: (v: QuestionView, _: unknown, ctx: Context) => identityMergesOf(ctx, v.shown),
    askedBy: (v: QuestionView, _: unknown, ctx: Context) => actorOut(ctx, v.shown?.askedBy ?? { userId: null, workerId: null, appId: null }),
    askedAt: (v: QuestionView) => v.shown?.askedAt ?? null,
    answeredAt: (v: QuestionView) => (v.shown ? currentAnswer(v.shown)?.at ?? null : null),
    withdrawn: async (v: QuestionView, _: unknown, ctx: Context) => {
      const w = v.shown?.withdrawn;
      return w ? { at: w.at, reason: w.reason, by: await actorOut(ctx, w.by) } : null;
    },
    evidence: async (v: QuestionView, _: unknown, ctx: Context) => {
      const record = approvalRecordOf(v.row);
      return {
        approval: record ? {
          byUserId: record.approvedBy,
          by: record.approvedBy ? await loadCommentActor(ctx, 'user', record.approvedBy) : null,
          revision: record.revision,
          approvedAt: record.approvedAt,
          integrity: v.evaluation.approval.integrity,
          byDecider: v.evaluation.approval.byDecider,
        } : null,
      };
    },
    revSeq: (v: QuestionView) => v.row.revSeq,
    /** The node itself, under the ordinary read gate (the Question was returned only after it). */
    node: async (v: QuestionView, _: unknown, ctx: Context) =>
      // #9642: the asker of a private question reads the question, never the node behind it (the memory's read gate decides that).
      (await isMemoryReadableCached(ctx, v.row.memoryId)) ? ctx.db.node.findUnique({ where: { id: v.row.id } }) : null,
    /** #9642: asked privately of one member, in their personal memory in the App. */
    private: async (v: QuestionView, _: unknown, ctx: Context) => (await privateQuestionMemberOf(ctx, v.row.memoryId)) != null,
  },
  AppQuestionDeciders: {
    appId: (v: AppQuestionDecidersView) => v.appId,
    deciderIds: (v: AppQuestionDecidersView) => v.deciderIds,
    deciders: (v: AppQuestionDecidersView, _: unknown, ctx: Context) => users(ctx, v.deciderIds),
  },
  QuestionLog: {
    id: (v: QuestionLogView) => v.row.id,
    urn: (v: QuestionLogView, _: unknown, ctx: Context) => resolveNodeUrnField(v.row, ctx),
    portalUrl: async (v: QuestionLogView, _: unknown, ctx: Context) => portalUrlForUrn(await resolveNodeUrnField(v.row, ctx)),
    memoryId: (v: QuestionLogView) => v.row.memoryId,
    loc: (v: QuestionLogView) => v.row.loc,
    name: (v: QuestionLogView) => v.row.name,
    prefix: (v: QuestionLogView) => v.data.prefix,
    lastCode: (v: QuestionLogView) => v.data.lastCode,
    revSeq: (v: QuestionLogView) => v.row.revSeq,
    // #9576: the App's one list when it has one, else the log's own; #9739 (a): a private log, its member alone.
    defaultDeciderIds: (v: QuestionLogView, _: unknown, ctx: Context) => shownDefaultDeciders(ctx, v),
    eligibleDeciderIds: (v: QuestionLogView) => v.data.eligibleDeciders,
    defaultDeciders: async (v: QuestionLogView, _: unknown, ctx: Context) => users(ctx, await shownDefaultDeciders(ctx, v)),
    eligibleDeciders: (v: QuestionLogView, _: unknown, ctx: Context) => users(ctx, v.data.eligibleDeciders),
    identityMerges: (v: QuestionLogView, _: unknown, ctx: Context) => identityMergesOf(ctx, v.data),
    purges: (v: QuestionLogView, _: unknown, ctx: Context) => Promise.all(v.data.purges.map(async (p) => ({
      ...p, byUserId: p.by, by: await loadCommentActor(ctx, 'user', p.by),
    }))),
  },
};
