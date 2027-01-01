/**
 * #4430 (Questions S6, epic #1641) — the question tools on the MCP surface (hrn:node:hadronmemory.com:specs:cor:dmo:140:09):
 * list a memory's or App's question logs, ask, read, list, amend, withdraw, answer and take an answer back.
 *
 * Every tool is a thin call into the SAME resolvers GraphQL serves (`resolvers.questions.ts`): the gates, the refusal
 * codes and the writes are computed once, so the MCP, portal and CLI surfaces cannot drift. Nothing here re-checks or
 * re-derives any of them; the renderer reads every field through `questionFieldResolvers` as the portal does.
 *
 * WHO ACTS (cor:dmo:140:03): the caller as the server took it, never supplied. The actor comes from `currentActor()`,
 * which the request handler fills from the validated session binding (the `X-Amalit-Session` header a worker session the
 * CLI started presents), so a worker asks AS that worker and a person on a plain session acts as themselves. No tool takes
 * an identity argument. The answer surface (`via`) is set to MCP by the handler and is not an argument either.
 *
 * NOT offered on MCP (cor:dmo:140:09, :05): approval and supersession (by ruling), creating a log or changing its deciders
 * (a manager's setup act: portal and CLI), purge (platform admin), `verifyQuestion`, and the reserved `grant` input.
 */
import { z } from 'zod';
import { GraphQLError } from 'graphql';
import type { AmalitMcpServer as McpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import { publicErrorExtensions } from '../../../shared/lib/errorDiagnostics.js';
import { resolverView } from '../../../shared/mcp/resolverView.js';
import { type Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { cutLineOf, listOffsetRefusal, MCP_LIST_PAGE_SHAPE, pageOfList, pastEndLine } from '../../core/lib/mcpListPage.js';
import { normalizeFindNodesPaging } from '../../core/lib/findNodesPaging.js';
import { questionFieldResolvers, questionLogsPage, questionMutations, questionQueries, type QuestionView, type QuestionLogView } from '../api/graphql/schema/resolvers.questions.js';
import { isTrustedRefusal } from '../../core/api/graphql/formatError.js';
import { UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { AmbiguousLegacyUrnError } from '../../../shared/lib/entityRef/errors.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { refusalText } from '../../../shared/lib/refEcho.js';

type Resolver<A, R> = (parent: unknown, args: A, ctx: Context) => Promise<R>;
type Input = Record<string, unknown>;
// Platform's own resolver maps: the same functions the composed GraphQL map serves (#6153, pinned in
// src/composition/test/moduleResolverMapsMatchComposed.test.ts).
const Q = resolverView<{
  question: Resolver<{ ref?: string | null; code?: string | null; logRef?: string | null }, QuestionView | null>;
  questions: Resolver<Input, { items: QuestionView[]; total: number; assignedToOthers: number }>;
}>()(questionQueries);
const M = resolverView<{
  askQuestion: Resolver<{ logRef?: string; appRef?: string; input: Input }, QuestionView>;
  amendQuestion: Resolver<{ ref: string; input: Input; expectedRevision: number; reason: string }, QuestionView>;
  withdrawQuestion: Resolver<{ ref: string; reason: string; expectedRevision: number }, QuestionView>;
  answerQuestion: Resolver<{ ref: string; input: Input; expectedRevision: number }, QuestionView>;
  retractQuestionAnswer: Resolver<{ ref: string; expectedRevision: number; reason?: string | null; via?: string | null }, QuestionView>;
}>()(questionMutations);
const F = questionFieldResolvers.Question as unknown as Record<string, (v: QuestionView, a: unknown, ctx: Context) => unknown>;
const L = questionFieldResolvers.QuestionLog as unknown as Record<string, (v: QuestionLogView, a: unknown, ctx: Context) => unknown>;

/** The surface every answer and retraction made through these tools records (cor:dmo:140:03 "on which surface"). */
export const MCP_ANSWER_VIA = 'MCP';
/** How many earlier answer entries a read prints before summarising the rest. */
const EARLIER_ENTRIES_SHOWN = 5;
/** The most questions one `amalit_list_questions` page shows (cor:dmo:140:09); a larger `limit` is served as this. */
const QUESTIONS_PAGE_MAX = 50;
const NO_LOG = 'This App has no question log yet. A manager of the memory or an owner of the App creates one (portal: the App\'s Questions tab; CLI: amalit question log create).';
/** One answer for a question that is missing and one the caller cannot read: the resolver returns null for both. */
const NOT_FOUND_TEXT = '[question_not_found] No readable question.';
class QuestionNotFound extends Error {}
const DELIVER = 'Give this link to the person who should answer; nothing is sent to them.';
const NO_AGENT_ANSWERS = 'Only a person who is one of the question\'s deciders can answer, acting as themselves. A worker or agent session is refused [question_not_decider]: an agent does not answer its own question.';

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

/** A refusal is a failed call: isError is set (#1789). */
function refused(text: string) {
  return { isError: true as const, ...textResult(text) };
}

/**
 * A resolver refusal as `[<lower_snake_code>] <message>` plus its public extensions as `key: value` lines, the comment
 * tools' convention. A ref that cannot be resolved as written is the caller's input. Anything else is a server fault and
 * is rethrown, never dressed up as a success or a refusal.
 */
export function questionErrorText(e: unknown) {
  if (e instanceof GraphQLError && isTrustedRefusal(e)) {
    const { code, ...rest } = publicErrorExtensions(e.extensions ?? {});
    const extras = Object.entries(rest).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    return refused([`[${String(code ?? 'ERROR').toLowerCase()}] ${e.message}`, ...extras].join('\n'));
  }
  if (e instanceof UrnNotQualifiedError || e instanceof AmbiguousLegacyUrnError) return refused(`[bad_user_input] ${refusalText(e)}`);
  throw e;
}

type ActorRef = { id: string; name: string | null; handle: string | null; urn: string | null } | null;
type QActor = { userId: string | null; workerId: string | null; appId: string | null; user: ActorRef; worker: ActorRef; app: ActorRef };

/** A person is named by the ref's own `urn` (#9791), never rebuilt from its handle (an erased or merged-away person keeps a tombstone handle and has no URN). Exported for its pins. */
export function refLabel(ref: ActorRef, kind: string, id: string | null): string {
  if (kind === 'user') return `user ${ref?.urn ?? ref?.name ?? id ?? 'unknown'}`;
  return `${kind} ${ref?.name ?? id ?? 'unknown'}${ref?.urn ? ` (${ref.urn})` : ''}`;
}

function actorLabel(a: QActor | null): string {
  if (!a) return 'unknown';
  if (a.workerId) return `${refLabel(a.worker, 'worker', a.workerId)}${a.userId ? ` for ${refLabel(a.user, 'user', a.userId)}` : ''}`;
  if (a.userId) return refLabel(a.user, 'user', a.userId);
  if (a.appId) return refLabel(a.app, 'app', a.appId);
  return 'unknown';
}

type AnswerOut = { kind: string; key: string | null; text: string | null; reason: string | null; byUserId: string; by: ActorRef; at: string; via: string };
function answerLine(a: AnswerOut): string {
  const what = a.kind === 'RETRACTION' ? 'took the answer back' : `${a.key ?? '(free text)'}${a.text ? `: ${a.text}` : ''}`;
  return `${what} — ${refLabel(a.by, 'user', a.byUserId)}, ${a.at}, via ${a.via}${a.reason ? ` (reason: ${a.reason})` : ''}`;
}

/** One question as text, every field through the GraphQL field resolvers (the same projection the portal reads). */
export async function renderQuestion(v: QuestionView, ctx: Context): Promise<string> {
  const f = (name: string) => F[name](v, {}, ctx);
  const [urn, portalUrl, askedBy, assignee, recommendation, answer, answers, withdrawn, deciders] = await Promise.all([
    f('urn') as Promise<string>, f('portalUrl') as Promise<string | null>, f('askedBy') as Promise<QActor>,
    f('effectiveAssignee') as Promise<ActorRef>, f('recommendation') as Promise<{ key: string; reason: string } | null>,
    f('answer') as Promise<AnswerOut | null>, f('answers') as Promise<AnswerOut[]>,
    f('withdrawn') as Promise<{ at: string; reason: string; by: QActor } | null>,
    f('deciders') as Promise<ActorRef[]>,
  ]);
  const isPrivate = await (f('private') as Promise<boolean>);
  const options = f('options') as Array<{ key: string; label: string; whyChoose: string | null; whyNot: string | null; risks: string | null }>;
  const lines = [
    `${f('code')} · ${f('title')}`,
    `State: ${f('state')} · answered: ${f('answered') ? 'yes' : 'no'} · priority ${f('priority')} · tier ${f('tier')}`,
    `Asked by ${actorLabel(askedBy)}${f('askedAt') ? ` at ${f('askedAt')}` : ''}`,
    `Assignee: ${assignee ? refLabel(assignee, 'user', f('effectiveAssigneeId') as string) : 'none'}`,
  ];
  // #9739 (c): always said, so the asker reads in the answer whether the question went to one member or to the whole team.
  lines.push(isPrivate
    ? 'Private: yes (asked of one member, in their personal memory; only they and the asker read it, and a worker\'s asker is whoever holds it now: a new holder reads it, the previous one no longer does)'
    : 'Private: no');
  if (f('authorizes')) lines.push('Authorizes: yes (the answer authorizes an act)');
  if (f('neededBy')) lines.push(`Needed by: ${f('neededBy')}`);
  if (f('defaultAction')) lines.push(`If no answer in time: ${f('defaultAction')}`);
  if (deciders.length) lines.push(`Deciders: ${deciders.map((d) => refLabel(d, 'user', d?.id ?? null)).join(', ')}`);
  if (f('background')) lines.push(`Background: ${f('background')}`);
  if (f('whyNow')) lines.push(`Why now: ${f('whyNow')}`);
  for (const [label, field] of [['Blocks', 'blocks'], ['Sources', 'sources'], ['Specs touched', 'specsTouched'], ['Specs that must change', 'specsMustChange']] as const) {
    const list = f(field) as Array<{ ref: string | null; node: string | null; spec: string | null }>;
    if (list.length) lines.push(`${label}: ${list.map((r) => r.spec ?? r.node ?? r.ref).join(', ')}`);
  }
  if (options.length) {
    lines.push('Options:');
    for (const o of options) {
      lines.push(`- ${o.key}: ${o.label}`);
      if (o.whyChoose) lines.push(`    why choose: ${o.whyChoose}`);
      if (o.whyNot) lines.push(`    why not: ${o.whyNot}`);
      if (o.risks) lines.push(`    risks: ${o.risks}`);
    }
  }
  if (recommendation) lines.push(`Recommendation: ${recommendation.key} (${recommendation.reason})`);
  else if (f('noRecommendationReason')) lines.push(`No recommendation: ${f('noRecommendationReason')}`);
  lines.push(`Answer: ${answer ? answerLine(answer) : 'none'}`);
  // The standing answer in full; at most the five most recent earlier entries, then a count of the rest.
  const earlier = answer ? answers.slice(0, -1) : answers;
  if (earlier.length) {
    const shown = earlier.slice(-EARLIER_ENTRIES_SHOWN);
    lines.push(`Earlier entries (${earlier.length}):`, ...shown.map((a) => `- ${answerLine(a)}`));
    if (earlier.length > shown.length) lines.push(`… ${earlier.length - shown.length} earlier entries not shown`);
  }
  if (withdrawn) lines.push(`Withdrawn by ${actorLabel(withdrawn.by)} at ${withdrawn.at}: ${withdrawn.reason}`);
  lines.push(`URN: ${urn}`);
  if (portalUrl) lines.push(`Link: ${portalUrl}`);
  lines.push(`Next write to it: expectedRevision ${v.row.revSeq} (current revision ${v.row.revSeq}).`);
  return lines.join('\n');
}

async function questionLine(v: QuestionView, ctx: Context): Promise<string> {
  const urn = await (F.urn(v, {}, ctx) as Promise<string>);
  const answeredAt = F.answeredAt(v, {}, ctx) as string | null;
  return `- ${F.code(v, {}, ctx)} · ${F.state(v, {}, ctx)} · ${F.priority(v, {}, ctx)} · answered ${answeredAt ?? '—'} · ${F.title(v, {}, ctx)} · ${urn}`;
}

/** The ask input: every AskQuestionInput field the caller gave, unchanged. `grant` is reserved and not offered. */
function pick(args: Input, keys: readonly string[]): Input {
  const out: Input = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
}
const ASK_FIELDS = ['title', 'background', 'whyNow', 'priority', 'tier', 'authorizes', 'deciders', 'assignee', 'neededBy', 'defaultAction',
  'blocks', 'sources', 'specsTouched', 'specsMustChange', 'options', 'yesno', 'recommendation', 'noRecommendation', 'taskRef', 'private'] as const;
const AMEND_FIELDS = ['title', 'background', 'whyNow', 'priority', 'tier', 'assignee', 'neededBy', 'defaultAction',
  'blocks', 'sources', 'specsTouched', 'specsMustChange', 'options', 'yesno', 'recommendation', 'noRecommendation'] as const;
const LIST_FIELDS = ['appRef', 'logRef', 'awaitingMe', 'assignedToOthers', 'askedByMe', 'answered', 'state', 'priority', 'assigneeId', 'unassigned',
  'answeredSince', 'sort', 'limit', 'offset'] as const;

/**
 * Register the question tools on one MCP server instance. `auth` is the connection's principal; each call builds the
 * GraphQL Context from it, including `impersonation`, so an impersonated caller meets QUESTION_IMPERSONATION_REFUSED here
 * exactly as on GraphQL (belt and braces: /mcp already rejects an impersonation JWT at session init).
 */
export function registerQuestionTools(server: McpServer, deps: { db: PrismaClient; auth: AuthContext }): void {
  const { db, auth } = deps;
  const ctxOf = (): Context => ({
    db,
    transport: 'mcp',
    clientId: auth.clientId ?? undefined,
    userId: auth.userId ?? undefined,
    apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
    appId: auth.appId ?? undefined,
    appKeyId: auth.appKeyId ?? undefined,
    ...mcpContextSessionFields(auth),
    roles: auth.roles as Context['roles'],
    organizationId: auth.organizationId ?? undefined,
    impersonation: auth.impersonation,
    ...mcpDelegatedPrincipal(auth),
    workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
  });
  const run = async (fn: (ctx: Context) => Promise<string>) => {
    try {
      return textResult(await fn(ctxOf()));
    } catch (e) {
      // A missing and an unreadable question read alike (no existence oracle), and both are a failed call (#1789).
      if (e instanceof QuestionNotFound) return refused(NOT_FOUND_TEXT);
      return questionErrorText(e);
    }
  };

  server.tool(
    'amalit_list_question_logs',
    'List the question logs of an App or a memory (cor:dmo:140:09): one line per log with its name, code prefix, URN and memory. '
      + 'Use a log\'s URN as logRef in amalit_ask_question. Needs read access to the memory.',
    SHAPE_HADRON_LIST_QUESTION_LOGS,
    async ({ appRef, memoryRef, limit, offset }) => run(async (ctx) => {
      // #9340 (cor:api:120:04): a page, counted and read in SQL; more logs than GraphQL's cap answer a page with their total.
      const pastBound = listOffsetRefusal(offset);
      if (pastBound) throw new GraphQLError(pastBound, { extensions: { code: 'BAD_USER_INPUT' } });
      const paging = normalizeFindNodesPaging(limit, offset);
      const { items: logs, total } = await questionLogsPage({ appRef: appRef ?? null, memoryRef: memoryRef ?? null }, ctx, paging);
      if (total === 0) return NO_LOG;
      const page = { rows: logs, total, limit: paging.limit, offset: paging.offset, first: paging.offset + 1, last: paging.offset + logs.length, pastEnd: logs.length === 0 };
      if (page.pastEnd) return pastEndLine(page, 'question logs');
      const lines = await Promise.all(logs.map(async (l) =>
        `- ${L.name(l, {}, ctx)} · prefix ${L.prefix(l, {}, ctx)} · ${await (L.urn(l, {}, ctx) as Promise<string>)} · memory ${L.memoryId(l, {}, ctx)}`));
      const note = cutLineOf(page);
      return `${total} question log${total === 1 ? '' : 's'}:\n${lines.join('\n')}${note ? `\n${note}` : ''}`;
    }),
  );

  server.tool(
    'amalit_ask_question',
    'Ask a human a question in a question log (cor:dmo:140:09): it gets a code, a URN and a portal link. Give logRef, or appRef to ask in the '
      + 'App\'s own log "Questions" (made with the first question; the App\'s default deciders decide it: for a person\'s App its owner, for an organization\'s App its owner-role members and, when none is left, its creator, until a manager sets another list). Asking notifies nobody: '
      + 'whoever asks delivers the link. Needs write access to the log\'s memory. If your session is bound to a worker, the question '
      + 'is asked by that worker. Read the answer later with amalit_get_question, or pull with amalit_list_questions (askedByMe, answeredSince).',
    SHAPE_HADRON_ASK_QUESTION,
    async ({ logRef, appRef, ...rest }) => run(async (ctx) => {
      const v = await M.askQuestion({}, { logRef, appRef, input: pick(rest, ASK_FIELDS) }, ctx);
      return `Asked ${F.code(v, {}, ctx)}.\n${DELIVER}\n\n${await renderQuestion(v, ctx)}`;
    }),
  );

  server.tool(
    'amalit_get_question',
    'Read one question (cor:dmo:140:09): its state, options, recommendation, standing answer and recent history, URN and link. '
      + 'Give ref, or code with logRef. A question you cannot read is not found, with no detail.',
    SHAPE_HADRON_GET_QUESTION,
    async ({ ref, code, logRef }) => run(async (ctx) => {
      const v = await Q.question({}, { ref: ref ?? null, code: code ?? null, logRef: logRef ?? null }, ctx);
      if (!v) throw new QuestionNotFound();
      return renderQuestion(v, ctx);
    }),
  );

  server.tool(
    'amalit_list_questions',
    'List questions (cor:dmo:140:09): one line each with code, state, priority, answered time, title and URN; the first line is '
      + '"N of TOTAL". Scope by logRef or appRef, or use awaitingMe for the questions you decide. To pull answers to the questions '
      + 'you asked, pass askedByMe: true with answeredSince (the time of your last check).',
    SHAPE_HADRON_LIST_QUESTIONS,
    async (args) => run(async (ctx) => {
      // #5280: the GraphQL filter is `assigneeRef` (id or hrn:user: URN); this tool keeps its `assigneeId` name.
      const { assigneeId, ...rest } = pick(args as Input, LIST_FIELDS) as Input & { assigneeId?: unknown };
      // #9340 (cor:api:120:04): 51 or more is served as 50 (never refused), 0 or less as 1; the answer names the next offset when cut.
      const pastBound = listOffsetRefusal(rest.offset as number | undefined);
      if (pastBound) throw new GraphQLError(pastBound, { extensions: { code: 'BAD_USER_INPUT' } });
      const paging = normalizeFindNodesPaging(rest.limit as number | undefined, rest.offset as number | undefined);
      const asked = { ...rest, limit: Math.min(paging.limit, QUESTIONS_PAGE_MAX), offset: paging.offset };
      const page = await Q.questions({}, assigneeId === undefined ? asked : { ...asked, assigneeRef: assigneeId }, ctx);
      if (page.items.length === 0 && page.total > 0) {
        return pastEndLine({ rows: [], total: page.total, limit: asked.limit, offset: asked.offset, first: asked.offset + 1, last: asked.offset, pastEnd: true }, 'questions');
      }
      const lines = await Promise.all(page.items.map((v) => questionLine(v, ctx)));
      const note = cutLineOf({ rows: page.items, total: page.total, limit: asked.limit, offset: asked.offset, first: asked.offset + 1, last: asked.offset + page.items.length, pastEnd: false });
      const others = args.awaitingMe && !args.assignedToOthers && page.assignedToOthers > 0
        ? [`${page.assignedToOthers} more open question${page.assignedToOthers === 1 ? ' is' : 's are'} assigned to others (you can still answer them): list them with awaitingMe and assignedToOthers: true.`]
        : [];
      return [`${page.items.length} of ${page.total}`, ...lines, ...(note ? [note] : []), ...others].join('\n');
    }),
  );

  server.tool(
    'amalit_amend_question',
    'Change an unanswered question\'s wording or details (cor:dmo:140:05): the asker or a decider. Name the revision you read; '
      + 'a stale one is refused [node_write_conflict] with currentRevision.',
    SHAPE_HADRON_AMEND_QUESTION,
    async ({ ref, expectedRevision, reason, ...rest }) => run(async (ctx) => {
      const v = await M.amendQuestion({}, { ref, input: pick(rest, AMEND_FIELDS), expectedRevision, reason }, ctx);
      return `Amended.\n\n${await renderQuestion(v, ctx)}`;
    }),
  );

  server.tool(
    'amalit_withdraw_question',
    'Withdraw a question (cor:dmo:140:05). The asker may withdraw it while no answer stands; after an answer only a decider may.',
    SHAPE_HADRON_WITHDRAW_QUESTION,
    async ({ ref, expectedRevision, reason }) => run(async (ctx) => {
      const v = await M.withdrawQuestion({}, { ref, reason, expectedRevision }, ctx);
      return `Withdrawn.\n\n${await renderQuestion(v, ctx)}`;
    }),
  );

  server.tool(
    'amalit_answer_question',
    `Answer a question with one of its options, free text, or both (cor:dmo:140:05). ${NO_AGENT_ANSWERS} The answer is recorded as given on MCP.`,
    SHAPE_HADRON_ANSWER_QUESTION,
    async ({ ref, expectedRevision, optionKey, text, reason }) => run(async (ctx) => {
      const v = await M.answerQuestion({}, {
        ref, expectedRevision, input: { optionKey: optionKey ?? null, text: text ?? null, reason: reason ?? null, via: MCP_ANSWER_VIA },
      }, ctx);
      return `Answered.\n\n${await renderQuestion(v, ctx)}`;
    }),
  );

  server.tool(
    'amalit_retract_question_answer',
    `Take the standing answer back (cor:dmo:140:05): the question is OPEN again and the answer stays in its history. ${NO_AGENT_ANSWERS}`,
    SHAPE_HADRON_RETRACT_QUESTION_ANSWER,
    async ({ ref, expectedRevision, reason }) => run(async (ctx) => {
      const v = await M.retractQuestionAnswer({}, { ref, expectedRevision, reason: reason ?? null, via: MCP_ANSWER_VIA }, ctx);
      return `Answer taken back.\n\n${await renderQuestion(v, ctx)}`;
    }),
  );
}

// ── #2260: parameter shapes, built ONCE per process (pure data, no session state) ──────────────

const PRIORITY = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const TIER = z.enum(['ANSWERED', 'APPROVED', 'SIGNED']);
const STATE = z.enum(['OPEN', 'ANSWERED_UNCONFIRMED', 'DECIDED', 'STALE', 'TAMPERED', 'UNVERIFIABLE', 'WITHDRAWN']);
const SORT = z.enum(['PORTAL_DEFAULT', 'CODE', 'ASKED_AT_DESC', 'ASKED_AT_ASC', 'PRIORITY_DESC', 'ANSWERED_AT_DESC']);
const REF = z.object({
  ref: z.string().optional().describe('A link or free reference.'),
  node: z.string().optional().describe('A node URN.'),
  spec: z.string().optional().describe('A spec citation.'),
});
const refs = (what: string) => z.array(REF).optional().describe(`${what}: each item is one of ref, node or spec.`);
const questionRef = z.string().describe('The question: its URN or id.');
const expectedRevision = z.number().int().describe('The question\'s current revision (the one its last read or write printed). A stale value is refused [node_write_conflict].');

const QUESTION_FIELDS = {
  title: z.string().describe('The question, as one line the person can answer.'),
  background: z.string().optional().describe('What the person needs to know to answer.'),
  whyNow: z.string().optional().describe('Why this needs an answer now.'),
  priority: PRIORITY.optional().describe('How urgent it is. Default NORMAL.'),
  tier: TIER.optional().describe('How settled an answer must be: ANSWERED, APPROVED or SIGNED.'),
  assignee: z.string().optional().describe('Optional; a user id or an hrn:user: URN. Any person who is a member of the App and can write the log\'s memory may be named: they become the assignee and one of the deciders, beside the App\'s default deciders (refused, and no question made: [question_assignee_not_member], [question_assignee_cannot_write], and [question_authorizing_not_addressable] for authorizes: true and a member who is not a default decider). Leave empty and the question goes to your holder.'),
  neededBy: z.string().optional().describe('When an answer is needed, as an ISO date-time.'),
  defaultAction: z.string().optional().describe('What happens if no one answers in time.'),
  blocks: refs('What this question blocks'),
  sources: refs('Where the question comes from'),
  specsTouched: refs('Specs the answer touches'),
  specsMustChange: refs('Specs that must change with the answer'),
  options: z.array(z.object({
    key: z.string().describe('A short option id the answer names.'),
    label: z.string().describe('The option, in a few words.'),
    whyChoose: z.string().optional().describe('Why someone would choose it.'),
    whyNot: z.string().optional().describe('Why someone would not.'),
    risks: z.string().optional().describe('What could go wrong.'),
  })).optional().describe('The choices, each {key, label, whyChoose, whyNot, risks}. The three texts are optional and separate: think about each.'),
  yesno: z.boolean().optional().describe('True for a plain yes/no question (options yes and no).'),
  recommendation: z.object({
    key: z.string().describe('The option you recommend.'),
    reason: z.string().describe('Why.'),
  }).optional().describe('Exactly one of recommendation and noRecommendation when you give options; a recommendation needs a reason.'),
  noRecommendation: z.object({ reason: z.string().describe('Why you make no recommendation.') })
    .optional().describe('Exactly one of recommendation and noRecommendation when you give options.'),
};

const SHAPE_HADRON_LIST_QUESTION_LOGS = {
  appRef: z.string().optional().describe('The App whose question logs to list: its URN or id. Give this or memoryRef.'),
  memoryRef: z.string().optional().describe('The memory whose question logs to list: its URN or id. Give this or appRef.'),
  ...MCP_LIST_PAGE_SHAPE,
};

const SHAPE_HADRON_ASK_QUESTION = {
  logRef: z.string().optional().describe('The question log to ask in: its URN or id (amalit_list_question_logs finds it). Give this or appRef, not both.'),
  appRef: z.string().optional().describe('The App to ask in: its URN or id. The question goes to the log at "questions" in the App\'s shared memory; the first question makes that log; the App\'s default deciders decide it (for a person\'s App its owner, for an organization\'s App its owner-role members and, when none is left, its creator, until a manager sets another list). Give this or logRef, not both.'),
  ...QUESTION_FIELDS,
  authorizes: z.boolean().optional().describe('True when the answer authorizes an act; such a question must be at the SIGNED tier.'),
  deciders: z.array(z.string()).optional().describe('User ids who may answer, among the log\'s eligible deciders. Default: the log\'s default deciders.'),
  // #4431 (Questions S7): the asking worker\'s own open task this question blocks; an answer then wakes that task\'s assignee.
  taskRef: z.string().optional().describe('The agent task this question blocks: its id or handle (e.g. AT3.405). Only a worker session, naming its own open task in the App of the log\'s memory; anything else is QUESTION_INVALID at /taskRef. An answer then wakes the task\'s current assignee (the nudge names the task and the question code, never the answer); taking an answer back wakes nobody.'),
  // #9642: a private ask to one member, in their personal memory in the App.
  private: z.boolean().optional().describe('True to ask the one member named as assignee privately: give the App\'s shared log as logRef. The question goes into that member\'s personal memory; only they answer it. Only that member and the asker read it. When a worker asks, the asker is that worker and whoever it works for: if the worker gets a new holder, the new holder can read it and the previous one no longer can. You read this question and its answer, nothing else there. No deciders. Refused for an App key, a run or an Agent session [question_private_asker_refused], and for a member whose personal memory is encrypted [question_log_encrypted].'),
};

const SHAPE_HADRON_GET_QUESTION = {
  ref: z.string().optional().describe('The question: its URN or id. Give this, or code with logRef.'),
  code: z.string().optional().describe('The question\'s code (e.g. QA), with logRef.'),
  logRef: z.string().optional().describe('The log the code belongs to: its URN or id.'),
};

const SHAPE_HADRON_LIST_QUESTIONS = {
  appRef: z.string().optional().describe('Every question log of this App: its URN or id.'),
  logRef: z.string().optional().describe('One question log: its URN or id.'),
  awaitingMe: z.boolean().optional().describe('Only the open questions you decide that are not assigned to someone else; the answer says how many are.'),
  assignedToOthers: z.boolean().optional().describe('With awaitingMe: the open questions you decide that are assigned to someone else, instead.'),
  askedByMe: z.boolean().optional().describe('Only questions you (or your worker) asked.'),
  answered: z.boolean().optional().describe('Only answered (true) or unanswered (false) questions.'),
  state: z.array(STATE).optional().describe('Only questions in these states.'),
  priority: z.array(PRIORITY).optional().describe('Only questions with these priorities.'),
  assigneeId: z.string().optional().describe('Only questions routed to this user: a user id or hrn:user:<handle>.'),
  unassigned: z.boolean().optional().describe('Only questions routed to no one.'),
  answeredSince: z.string().optional().describe('Only questions answered at or after this ISO date-time: with askedByMe, your pull for new answers.'),
  sort: SORT.optional().describe('The order. Default PORTAL_DEFAULT.'),
  limit: z.number().int().optional().describe('Questions per page: an integer, 1 to 50 (default 20); more than 50 is served as 50, less than 1 as 1. A list that is cut ends with a [cut] line naming the next offset.'),
  offset: MCP_LIST_PAGE_SHAPE.offset,
};

/** The amend fields the resolver CLEARS on null (amendQuestion); every other field ignores null, so only these accept it. */
const clearable = (description: string) => z.string().nullable().optional().describe(`${description} null clears it; omit to keep it.`);
const SHAPE_HADRON_AMEND_QUESTION = {
  ref: questionRef,
  expectedRevision,
  reason: z.string().describe('Why you change it (kept in the revision history).'),
  ...QUESTION_FIELDS,
  title: QUESTION_FIELDS.title.optional(),
  background: clearable('What the person needs to know to answer.'),
  whyNow: clearable('Why this needs an answer now.'),
  neededBy: clearable('When an answer is needed, as an ISO date-time.'),
  defaultAction: clearable('What happens if no one answers in time.'),
  assignee: clearable('A user id among the question\'s deciders.'),
};

const SHAPE_HADRON_WITHDRAW_QUESTION = {
  ref: questionRef,
  expectedRevision,
  reason: z.string().describe('Why you withdraw it.'),
};

const SHAPE_HADRON_ANSWER_QUESTION = {
  ref: questionRef,
  expectedRevision,
  optionKey: z.string().optional().describe('The option you choose, by its key. Give this, text, or both.'),
  text: z.string().optional().describe('A free-text answer, alone or beside an option.'),
  reason: z.string().optional().describe('Why you answer so.'),
};

const SHAPE_HADRON_RETRACT_QUESTION_ANSWER = {
  ref: questionRef,
  expectedRevision,
  reason: z.string().optional().describe('Why you take the answer back.'),
};
