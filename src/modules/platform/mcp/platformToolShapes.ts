import { z } from 'zod';
import { jsonObjectInput } from '../../../shared/lib/jsonObjectInput.js';

/**
 * #46 seam D — the MCP input shapes (`SHAPE_HADRON_*`) of the search, App, organization, channel, run, session, Worker and team-chat tools, moved beside their tools out of
 * `src/composition/mcp/toolShapes.ts` with no change: every description and constraint is byte-identical, and the tool
 * golden (`__golden__/toolSurface2260.json`) pins it.
 */

/** One operator can monitor this many live Workers in one poll. */
export const TEAM_CHAT_MONITOR_MAX_TARGETS = 20;

export const SHAPE_HADRON_SEARCH = {
  query: z
    .string()
    .describe('Search text: a PK/id, a URN (hrn:/urn: or bare root:slug), or free-text name.'),
  entityTypes: z
    .array(
      z.enum(['organization', 'memory', 'node', 'agent', 'app', 'aiServiceConfig', 'user']),
    )
    .optional()
    .describe('Restrict to these entity types. Omit to search all.'),
  fields: z
    .array(z.enum(['urn', 'name', 'description', 'pk', 'content']))
    .optional()
    .describe('Force these fields (overrides the smart-sniff). Omit to auto-detect.'),
  limit: z.number().optional().describe('Max results (default 20, max 200).'),
  scope: z.string().optional().describe('Spec 049: run the memory + node slices under a named scope (a scope id / name, "app", or "global"). Omitted: the ladder applies (active scope › active App › active organization) and the result says which.'),
};

export const SHAPE_HADRON_CREATE_APP_MEMORY = {
  app: z.string().describe('App ID or URN.'),
  name: z.string().min(1).describe('Memory name; determines its slug. A name that yields no slug uses "untitled". A slug another memory holds, live or deleted, is aliased to a free one; a deleted holder is never taken over.'),
  shortDescription: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
};

export const SHAPE_HADRON_SET_ACTIVE_APP = {
  app: z
    .string()
    .describe(
      "App URN or unambiguous App name. Pass the URN form for guaranteed match; pass the display name when it is unique across your Apps.",
    ),
};

export const SHAPE_HADRON_SET_ACTIVE_ORG = {
  org: z
    .string()
    .optional()
    .describe('Organization URN (hrn:org:<root>) or id. Must be one you are a member of; a foreign or nonexistent org reads the same (org_not_found), with your memberships listed.'),
  clear: z
    .boolean()
    .optional()
    .describe('true = drop the explicit selection (the ladder then falls through to your active App / single membership). Ignored when org is passed.'),
};

export const SHAPE_HADRON_LIST_CHANNELS = {
  app: z.string().optional().describe('App URN or id. Defaults to the active App.'),
  memory: z.string().optional().describe('Or: one host memory (URN or id).'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Page offset.'),
};

export const SHAPE_HADRON_CREATE_CHANNEL = {
  memory: z.string().describe('Host memory (URN or id) — any class you may write.'),
  loc: z.string().describe('The reserved address, e.g. chats:release.'),
  name: z.string().describe('The Channel name.'),
  description: z.string().optional().describe('What the Channel is for.'),
};

export const SHAPE_HADRON_RUN_ACTION = {
  urn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:actions:review"'),
  args: jsonObjectInput().optional().describe('Action arguments: a JSON object. A value may be any JSON value; {{a.b}} reads a nested one, and a whole object or array renders as compact JSON.'),
};

export const SHAPE_HADRON_GET_RUN = {
  ref: z.string().describe('The run: its id, or its hrn:apprun:<root>:<app>:<run-id> URN (amalit_run_task prints the id).'),
};

export const SHAPE_HADRON_RUN_TASK = {
  task: z
    .string()
    .optional()
    .describe(
      'Loose name of the task to run (matched against runnable nodes by name/alias/loc/description).',
    ),
  memory: z
    .string()
    .optional()
    .describe('Loose memory name or URN to scope the search. Omit to use the active memory.'),
  urn: z
    .string()
    .optional()
    .describe('Fully-qualified node URN to run directly, skipping name resolution.'),
  args: jsonObjectInput()
    .optional()
    .describe('Task arguments: a JSON object ({{key}} substitution). A value may be any JSON value; {{a.b}} reads a nested one, and a whole object or array renders as compact JSON.'),
  appRef: z
    .string()
    .optional()
    .describe(
      'App (PK or URN) to EXECUTE the task under (#529). When set, the server mints a MANUAL app run for the resolved task and returns the run id (poll the app-run status surface) instead of the rendered prompt. Omit to get the rendered instructions for you to run yourself.',
    ),
  runAsSelf: z
    .boolean()
    .optional()
    .describe('Attribute the executed run to the calling user (only with appRef).'),
  agentRef: z
    .string()
    .optional()
    .describe(
      "Agent (PK or URN) the executed run is served as (#2735). Only with appRef. Omit to use the App's single installed Agent; an App with several installed Agents refuses with RUN_AGENT_REQUIRED.",
    ),
};

export const SHAPE_HADRON_START_SESSION = {
  description: z.string().describe("What this session is about"),
  app: z.string().optional().describe('#6070: the App (id or qualified App URN) to start the session in, named in this call. It outranks an active-App selection (cor:acl:020:01 step 0), so a key that reaches several Apps can start a session without amalit_set_active_app, which on a sessionless connection lasts only for its own request. Admitted only if you take part in that App now; an App you cannot reach answers exactly like one that does not exist. On an App key only its own App is accepted. Refused when the request also names a session of another App (X-Amalit-Session). Omit to use the selected App, or the one App you have.'),
  agent: z.string().optional().describe('#7430: the Agent this chat works as: its id, its qualified URN (hrn:agent:<root>:<slug>), or its name or role. No worker is involved, and any number of chats may be bound to one Agent. You may bind to an Agent installed in the session\'s App, or one you manage; any other answers AGENT_NOT_FOUND, exactly like one that does not exist. Returns the Agent\'s boot prompt and names its tasks and processes. With workerRef, leave it out: the worker names its Agent.'),
  type: z.string().optional().describe('Session type: DEVELOPER, CHATBOT, AUTOMATION, EDGE'),
  repo: z.string().optional().describe('Repository being worked on (e.g. org/repo)'),
  branch: z.string().optional().describe('Git branch'),
  prNumber: z.number().optional().describe('Pull request number'),
  customerId: z.string().optional().describe('Customer ID for chatbot sessions'),
  language: z.string().optional().describe('Programming language'),
  llmModel: z.string().optional().describe('LLM model being used. An empty or blank value is refused; omit it to report none.'),
  family: z.string().optional().describe('The model family this session runs as (cor:agt:060:04), e.g. claude, codex or glm. Omit to derive it from llmModel; a session nothing classifies gets no family, and its worker is not matched to queued tasks until one is given. Any well-formed token is accepted, including one the platform does not know (a custom family, shown as custom on the roster; a typo such as claud is one): the result then carries a Note saying it is not a known family and listing the known ones (claude, codex, gemini, glm). A matching input only, never authorization.'),
  accountLabel: z.string().optional().describe('#7987: the subscription account this session runs on, as the label your host\'s usage collector uses (trimmed; not blank, no @, no control character, at most 64 bytes). Recorded once, at this start, and never changed after: the session\'s use is attributed to this account. Omit to record none; a label that breaks the rule is refused before anything is written.'),
  parentSessionId: z.string().optional().describe('Parent session ID'),
  prevSessionId: z.string().optional().describe('Previous session ID'),
  workerRef: z.string().optional().describe('The Worker (named casting) this session works as. Three forms resolve: the worker\'s NAME ("Iris" — unique within the App, case-insensitive, and what a human will say), its URN (hrn:worker:<root>:<app-slug>:<slug>), or its bare id. Prefer the name for a human-driven pickup; the URN when addressing a worker across App context. Must belong to this App; stamps the session\'s agentId from the casting and returns the worker\'s boot briefing.'),
  reportsTo: z.string().optional().describe('#1726 — the worker this worker reports to (its name in this App, URN or id), set in the same step as the bind, as a spawn brief would. Sets it only when the worker reports to nobody, or already to that worker; naming a different one refuses the bind (WORKER_REPORTS_TO_HELD) unless you manage the App. Omit to leave it unchanged.'),
  force: z.boolean().optional().describe('Take over a WORKER_TAKEN worker — one someone drove RECENTLY (#1114: a merely-open session no longer refuses, so if you are seeing this refusal the session is live rather than just unclosed). That open session may be someone else\'s live work, or your own left behind by a chat session that ended without ending it (ending a chat session never ends a worker session); the server cannot tell which, so neither should you assume. Use only on the user\'s explicit override, after showing who last drove it.'),
  launchGrant: z.string().optional().describe('Not redeemable over MCP: a launch grant is the host\'s, redeemed by the CLI. Passing one is refused with MCP_WORKER_BINDING_UNSUPPORTED.'),
};

export const SHAPE_HADRON_CREATE_RESUME_CLAIM = {
  session: z.string().describe('Your open worker session id (amalit_whoami lists it).'),
};

export const SHAPE_HADRON_RESUME_SESSION = {
  session: z.string().optional().describe('Pick one of a listed answer\'s sessions by its id. Omit on the first call.'),
  description: z.string().optional().describe('What the next session is about, used only when the redemption starts a new one (after a rotation).'),
  llmModel: z.string().optional().describe('LLM model: recorded on a session the redemption starts, and refreshed on an open session it resumes (never cleared when omitted; an empty or blank value is refused).'),
  family: z.string().optional().describe('Model family (claude, codex, glm…): recorded on a session the redemption starts, and refreshed on an open session it resumes. Wins over the family the model implies; an invalid token is refused before a claim is spent.'),
};

export const SHAPE_HADRON_END_SESSION = {
  id: z.string().describe('Id of the session to end — an Amalit session id (the worker session id, when one is bound), never anything about your chat session'),
  summary: z
    .string()
    .optional()
    .describe(
      'A label on the session ROW, readable via the `session` / `sessions` GraphQL queries. It is NOT the continuity record: no worker-handoff path reads it, so the next driver of this worker never sees it (#1100). ' +
        'If you are writing something for whoever comes next, that is `handoff`. ' +
        'This used to be described as "Summary of what was accomplished", which is exactly what a departing worker thinks it is writing: choosing it succeeds, returns a normal receipt, and delivers nothing to anyone. ' +
        'The two mistakes are not symmetric. Putting continuity prose here produces NO handoff, and cannot be corrected afterwards — the sequence is append-only and the stint has ended, so the remedy is to bind again and end that session with the prose. Putting a label in `handoff` is merely untidy: the label is missing from the row and the prose reaches the next driver anyway.',
    ),
  handoff: z
    .string()
    .optional()
    .describe(
      'The closing handoff for this worker: prose the NEXT worker session bound to this worker receives at bind. Worker-bound sessions only.',
    ),
  resumeClaim: z
    .boolean()
    .optional()
    .describe(
      '#1956: also write a RESUME CLAIM, with the handoff and before the end, so the fresh context after this rotation recovers the worker with the CLI (`amalit team session start`, no --as). Single use, 60 seconds, redeemable only by you. Your own worker session only.',
    ),
  inputTokens: z.number().optional().describe('Total input tokens used'),
  outputTokens: z.number().optional().describe('Total output tokens used'),
  turnCount: z.number().optional().describe('Number of conversation turns'),
  errorCount: z.number().optional().describe('Number of errors encountered'),
};

export const SHAPE_HADRON_WHOAMI = {
  app: z.string().optional().describe('Narrow your sessions to this App ID or qualified App URN. Missing and unavailable references return no matching session.'),
  workerRef: z.string().optional().describe('Narrow your sessions to this Worker ID, qualified Worker URN, name or slug. Ambiguous names/slugs require app or an exact ID/URN.'),
  limit: z.number().int().optional().describe('Max sessions to return (default 10, cap 50). Newest first.'),
  includeEnded: z.boolean().optional().describe('Also list recently ENDED sessions — useful to confirm you did end one, or to find the session a work record should have been attributed to.'),
};

export const SHAPE_HADRON_CAST_WORKER = {
  reportsTo: z.string().nullable().optional().describe('Same-App reporting head reference; supply this or noTeam:true, never both. Only omission is compatible while choice enforcement is OFF.'),
  noTeam: z.boolean().nullable().optional().describe('true explicitly records No team; false and null are invalid. Omit reportsTo entirely when choosing this arm.'),
  role: z.string().optional().describe('The role ("backend-engineer") — picks the installed agent by its personaRole when agent is omitted, and becomes the casting\'s role label. Not validated against defined roles: cast lists are ergonomics, never a gate (cor:agt:020:00).'),
  name: z.string().optional().describe('The worker\'s name — REQUIRED in effect (#1050): omitting it refuses WORKER_NAME_REQUIRED rather than deriving one, because a name is the identity of its worker within the App while that worker is live. Optional in the schema only so that refusal carries its reason instead of arriving as a bare validation error.'),
  agent: z.string().optional().describe('The agent to cast (Agent URN or ID) — must be installed in the App. Omit to resolve it from role.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
  session: z.string().optional().describe('Your session id — used to resolve which App to cast in when app is omitted. Passing it also keeps that session alive — driving a session through any team tool counts as activity (#1081).'),
};

export const SHAPE_HADRON_CHANNEL_POST = {
  channel: z.string().describe('The Channel — its id, or its address (the chat root node URN amalit_list_channels prints). Copy one of those; a ref naming nothing reads as a Channel you may not see.'),
  body: z.string().describe('The message text (max 65536 characters). Mention teammates as @worker-name or @handle.'),
  replyToSeq: z.number().int().optional().describe('seq of the message this replies to.'),
  session: z.string().optional().describe('A session id — the message is authored by that session\'s bound Worker. Omit it on a connection bound to ONE worker session to post as that Worker; on a SHARED connection (several of your sessions bound on it, e.g. several chat sessions on one host) an omitted session is refused SESSION_AMBIGUOUS (#1701). Not combinable with asMe.'),
  asMe: z.boolean().optional().describe('true posts as YOU, the human, even on a connection bound to a worker (#1697). Required to post as yourself when no worker session is bound or named; without it such a post is refused [authorship_required]. Not combinable with session.'),
};

export const SHAPE_HADRON_CHANNEL_READ = {
  replyToSeq: z.number().int().optional().describe('Only direct replies to this seq, excluding the target. Missing or deleted target refuses TEAM_CHAT_REPLY_NOT_FOUND. AND-composes with other filters; not combinable with monitor:true.'),
  channel: z.string().describe('The Channel — its id, or its address (the chat root node URN amalit_list_channels prints). Copy one of those; a ref naming nothing reads as a Channel you may not see.'),
  sinceSeq: z.number().int().optional().describe('Only messages with seq strictly greater than this watermark.'),
  beforeSeq: z.number().int().optional().describe('Page BACKWARD: only messages with seq strictly less than this, newest page of those. Ignores offset.'),
  teamHeadRef: z.string().optional().describe('Filter by an authorized stable team-head ID; mutually exclusive with untagged.'),
  untagged: z.boolean().optional().describe('Filter for no stored head identity, including historical absent snapshots. Requires team metadata access.'),
  mentions: z.string().optional().describe('Filter to messages mentioning this worker (name or id) or user (handle/id) of the host App. For a worker this includes its stored team-broadcast recipients and qualifying global broadcasts (including legacy @team), decided at post time; never its own posts.'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Legacy oldest-first page offset. Prefer sinceSeq or beforeSeq for stable paging.'),
  session: z.string().optional().describe('Your session id — passing it keeps that session alive (#1081).'),
  expectedIncarnation: z.number().int().optional().describe('#2181: pin the read to the Channel incarnation you read (the "incarnation" on the final line of a read). A different one is [channel_incarnation_changed] with no page and no cursor, check or resume applied; omitted, the read is unfenced.'),
};

export const SHAPE_HADRON_TEAM_CHAT_POST = {
  body: z.string().describe('The message text (max 65536 characters). Mention teammates as @worker-name or @handle.'),
  replyToSeq: z.number().int().optional().describe('seq of the message this replies to (a replies-to edge is wired).'),
  session: z.string().optional().describe('A session id — the message is authored by that session\'s bound Worker. Omit it on a connection bound to ONE worker session to post as that Worker; on a SHARED connection (several of your sessions bound on it, e.g. several chat sessions on one host) an omitted session is refused SESSION_AMBIGUOUS (#1701). Not combinable with asMe.'),
  asMe: z.boolean().optional().describe('true posts as YOU, the human, even on a connection bound to a worker (#1967, as amalit_channel_post). Required to post as yourself when no worker session is bound or named; without it such a post is refused [authorship_required]. Not combinable with session.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
  channel: z.string().optional().describe('Spec 049: post into THIS Channel (its id or address, from amalit_list_channels) instead of the App\'s default team chat. Item J: your worker authors there when its App is the Channel\'s, or when you may write the Channel\'s host memory.'),
};

export const SHAPE_HADRON_TEAM_CHAT_READ = {
  replyToSeq: z.number().int().optional().describe('Only direct replies to this seq, excluding the target. Missing or deleted target refuses TEAM_CHAT_REPLY_NOT_FOUND. AND-composes with other filters; not combinable with monitor:true.'),
  sinceSeq: z.number().int().optional().describe('Only messages with seq strictly greater than this watermark.'),
  beforeSeq: z.number().int().optional().describe('Page BACKWARD (#1116): only messages with seq strictly LESS than this, returning the NEWEST such page — pass the oldest seq you have seen. Stable under concurrent posting where offset is not. Ignores offset.'),
  teamHeadRef: z.string().optional().describe('Filter by an authorized stable team-head ID; mutually exclusive with untagged.'),
  untagged: z.boolean().optional().describe('Filter for no stored head identity, including historical absent snapshots. Requires team metadata access.'),
  mentions: z.string().optional().describe('Filter to messages mentioning this worker (name or id) or user (handle/id). For a worker this includes its stored team-broadcast recipients and qualifying global broadcasts (including legacy @team), decided at post time; never its own posts.'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Legacy oldest-first page offset. Prefer sinceSeq or beforeSeq for stable paging.'),
  session: z.string().optional().describe('Your session id — used to resolve which team App to read when app is omitted. On an ordinary read, passing it keeps that session alive (#1081). Monitor mode uses it only as an App hint and does not heartbeat or wake the session.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
  channel: z.string().optional().describe('Spec 049: read THIS Channel (its id or address, from amalit_list_channels) instead of the App\'s default team chat.'),
  expectedIncarnation: z.number().int().optional().describe('#2181: with channel, pin the read to the Channel incarnation you read; see amalit_channel_read.'),
  monitor: z.boolean().optional().describe('Use the register + stored ChannelReadState for your live Worker sessions. Incompatible with sinceSeq, beforeSeq, mentions and offset.'),
  monitorFor: z.string().optional().describe('With monitor:true, narrow to one Worker by name, id or URN. It must be bound to one of your live sessions in this App.'),
  acknowledge: z.array(z.object({
    worker: z.string().describe('Exact Worker id from the returned checkpoint.'),
    channel: z.string().describe('Exact Channel id from the returned checkpoint.'),
    seq: z.number().int().min(0).describe('Exact sequence from the returned checkpoint.'),
    proof: z.string().describe('Opaque server proof from the returned checkpoint; binds Worker + Channel + sequence.'),
  })).max(TEAM_CHAT_MONITOR_MAX_TARGETS).optional().describe('With monitor:true, deliberately advance these server-issued checkpoints after routing/action succeeded.'),
};

export const SHAPE_HADRON_TEAM_CHAT_SEARCH = {
  query: z.string().describe('The text to find: a literal, case-insensitive substring, 2 to 200 characters counted as typed (no trimming). % _ and the backslash have no special meaning.'),
  limit: z.number().int().optional().describe('Matches per page (default 20; a larger value is clamped to 50; below 1 is refused).'),
  cursor: z.string().optional().describe('The continuation from the previous page of THIS search (same query, chat and caller); any other use is [team_chat_search_cursor_invalid].'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the active App. Ignored when channel is given.'),
  channel: z.string().optional().describe('Search THIS Channel (its id or address, from amalit_list_channels) instead of the App\'s default team chat.'),
};

export const SHAPE_HADRON_TEAM_CHAT_MARK_READ = {
  session: z.string().describe('Your live Worker session; selects the Worker whose own cursor advances.'),
  app: z.string().optional().describe('The App. Omit to recover it from session or the active selection.'),
  channel: z.string().optional().describe('Channel id or address. Omit for the team Channel amalit_team_chat_read serves for the App.'),
  seq: z.number().int().min(0).describe('Read through this exact sequence.'),
  expectedIncarnation: z.number().int().optional().describe('#2181: fence the mark to the Channel incarnation you read (the "incarnation" on the final line of a read). A different one is [channel_incarnation_changed] — never repeat it; read again and pin the new incarnation. The result names channelIncarnation and cursorIncarnation (null = legacy cursor, never relabelled). Omitted, the mark is unfenced.'),
};

export const SHAPE_HADRON_LIST_WORKERS = {
  includeRetired: z.boolean().optional().describe('Include retired castings — historical staff whose names are free again for another worker.'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Page offset.'),
  session: z.string().optional().describe('Your session id — used to resolve which team App to list when app is omitted. Passing it also keeps that session alive — driving a session through any team tool counts as activity (#1081).'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
};

export const SHAPE_HADRON_GET_WORKER = {
  workerRef: z.string().describe('The worker: its NAME ("Iris", within the App), its URN (hrn:worker:<root>:<app-slug>:<slug>), or its id.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Only needed for the NAME form; omit to use the session\'s active App.'),
  session: z.string().optional().describe('Your session id. Used to resolve which App a bare NAME belongs to when app is omitted, and — whenever you pass it — to keep that session alive: driving a session through any team tool counts as activity, so its DERIVED liveness stays current while you are working (#1081; #1114 — inactivity no longer reaps anything, it only decides whether a session reads as live).'),
};

export const SHAPE_HADRON_DELETE_WORKER = {
  workerRef: z.string().describe('The worker id or URN.'),
  confirmNoExternalAttribution: z.boolean().optional().describe('Explicit requester verification of no external attribution. Omitted or false refuses; ordinary yes/confirmation is insufficient.'),
};

export const SHAPE_HADRON_UPDATE_WORKER = {
  workerRef: z.string().describe('The worker: its NAME ("Iris", within the App), its URN, or its id.'),
  signature: z.string().nullable().optional().describe('Per-worker signature template. Omit preserves; null refuses; blank delivers nothing. App managers only.'),
  trailer: z.string().nullable().optional().describe('Per-worker trailer template, same manager and omission rules as signature.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Only needed for the NAME form; omit to use the session\'s active App.'),
  session: z.string().optional().describe('Your session id. Used to resolve which App a bare NAME belongs to when app is omitted, and — whenever you pass it — to keep that session alive: driving a session through any team tool counts as activity, so its DERIVED liveness stays current while you are working (#1081; #1114 — inactivity no longer reaps anything, it only decides whether a session reads as live).'),
};

export const SHAPE_HADRON_CHANGE_WORKER_AGENT = {
  workerRef: z.string().describe('The worker: its NAME ("Iris", within the App), its URN, or its id.'),
  agent: z.string().describe('The agent the worker will cast: an Agent URN or id, installed in the App. The role is that agent\'s own.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Only needed for the NAME form; omit to use the session\'s active App.'),
  session: z.string().optional().describe('Your session id: resolves which App a bare NAME belongs to, and keeps that session alive (#1081). Passing a WORKER session does not authorize the change: a worker session is refused.'),
};

export const SHAPE_HADRON_SET_WORKER_REPORTS_TO = {
  workerRef: z.string().describe('The worker whose value changes: its NAME (within the App), URN or id.'),
  reportsTo: z.string().nullable().describe('The worker it reports to (name, URN or id), or null to clear.'),
  app: z.string().optional().describe('The team App (URN or id). Only needed for the NAME forms; omit to use the session\'s App.'),
};

export const SHAPE_HADRON_RECORD_WORK = {
  session: z.string().describe('The session id the work is attributed to (must be a session of the team App).'),
  tool: z.string().describe('The external tool the artifact lives in, e.g. "github".'),
  kind: z.string().describe('Artifact kind: pr | issue | commit | branch | repo.'),
  ref: z.string().describe('The artifact ref — a github URL or short form; stored canonically (e.g. owner/repo#371).'),
  action: z.string().describe('What happened: opened | merged | claimed | reviewed | closed | pushed | ... (free verb).'),
  detail: jsonObjectInput().optional().describe('Optional display extras (title, URL) — stored, never filtered on.'),
  model: z.string().optional().describe('Optional explicit report of the LLM model that produced the work (#1398) — use it for a model switch or a late record. Takes precedence over the session\'s model; omit to use the session\'s model. Not verified telemetry.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
};

export const SHAPE_HADRON_TEAM_WORK_ITEMS = {
  ref: z.string().optional().describe('Artifact filter: a PR URL or owner/repo#371 matches canonically; an ownerless repo suffix such as cli#793 finds all matching GitHub repositories in this App.'),
  session: z.string().optional().describe('Filter to records of this session id.'),
  worker: z.string().optional().describe('Filter to ONE worker\'s records — its name ("Iris"), id, or URN. Everything that worker has done, across all of their sessions. A retired worker still resolves.'),
  tool: z.string().optional().describe('Filter by tool (e.g. "github").'),
  kind: z.string().optional().describe('Filter by kind: pr | issue | commit | branch | repo.'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Page offset.'),
  app: z.string().optional().describe('The team App — an App URN or ID. Omit to use the session\'s active App.'),
};
