/**
 * What `platform` needs from the server as a whole (#6153, slice 15 of the remainder epic, hadron-server#6879).
 *
 * `platform` owns App runs and imports no module above it, and nothing of `src/composition`. A run's step names the
 * tools it may call, and which tools exist is a fact of the whole server: `platform` has its own, `proj` adds the
 * task and team-snapshot tools, and the composition adds the GitHub ones. So `platform` declares the question and
 * the composition answers it (`src/composition/hooks.ts`, with `resolveRunTools` of
 * `src/composition/lib/runner/tools/index.ts`).
 *
 * | Slot | What `platform` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `runTools` | Of these tool names, which are run tools of this server (with their definitions, and the tools every run has), and which are unknown? | the composition | `use` throws and the server does not start (`NeedsUnfilledError`) |
 * | `usageActivity` | The usage-activity read for a dashboard widget: the `usageActivity` query as any caller reaches it, and whether a value names one of its bucket sizes. | `analytics` | `use` throws and the server does not start (`NeedsUnfilledError`) |
 * | `stopSignals` | Lock an App's stop fence; is an App-wide stop signal live; bring the coverage ledger up to now. | `team` | the same |
 * | `workerResets` | Is this worker in a context reset now (asked by `platform` and by `proj`'s task doors)? | `team` | the same |
 * | `launchGrants` | The live launch grant a token names; is the worker's hold still the one the start was issued under; use the grant once; fail its host operation. | `team` | the same |
 * | `generatedTickers` | Lock an App's tickers and an Agent's templates; plan, create and end the tickers an Agent declares for a worker; the refusals these raise; the two views of a stored reasons list. | `team` | the same |
 * | `roleRepoAffinity` | The repositories each team role of an App works in. | `team` | the same |
 * | `workerTerminal` | The view of a worker's stored terminal report. | `team` | the same |
 * | `teamHosts` | Is this host joined to the App now? | `team` | the same |
 * | `hostKeyUseReads` | The uses recorded for a host key, as a list and as a page, read for the caller. | `team` | the same |
 * | `postStamps` | Lock who may stamp a team-chat post, and the wake stamps that post carries. | `team` | the same |
 * | `actionAnswers` | The Agent a caller asks as, and the role task an action code maps to, read as the caller (asked by `platform` and by `proj`'s task doors). | `team` | the same |
 * | `pendingChecks` | Which of these workers are not expected to check their team channel now, and why. | `team` | the same |
 * | `hostKeys` | Has this App key ever been a host key; record a host key's use apart from the call; run a call and record it as one use (asked by `platform` and by `proj`'s task doors). | `team` | the same |
 * | `projectZero` | Make the App's reserved project `AT0`, in the transaction that creates the App. | `proj` | the same |
 * | `modelGroups` | The model groups in effect for an App (and an Agent), and which of them a model falls in. | `proj` | the same |
 * | `taskRefs` | The task id a task reference (an id, or a handle bare or qualified by the App's URN) names, or none. | `proj` | the same |
 *
 * **Why an empty slot refuses.** A run that names a tool the server does not have fails loud before any model call.
 * A server that has not said which tools it has cannot tell an unknown name from a known one, so it must not answer
 * "none": a run would then fail on every tool, or, worse, a default of "all known" would let a misspelt name through.
 *
 * **What the filler can rely on, and must keep to.** It is asked outside any transaction and reads nothing from the
 * database. It answers with a promise, so that a filler may load the tool list when it is first asked: the test
 * setup does (`src/composition/test/registerHooks.ts`), because loading every module's run tools costs a test file
 * about two seconds and most test files never start a run. The server's filler has the list loaded and resolves
 * without a wait. The answer is the one `resolveRunTools` gives: `tools` holds the always-on tools and each known
 * name's definition once, in the order asked; `unknown` holds the names the server does not have, in the order asked.
 *
 * **`usageActivity` (hadron-server#6873, part B).** The dashboard's `USAGE_ACTIVITY` widget shows what the
 * `usageActivity` query answers, and it calls the query itself, not the service beneath it, so that it inherits the
 * query's window defaults and its memory read gate (cor:acl:090:01): a widget configured with a memory the caller
 * cannot read shows empty buckets, as the query would. The query is `analytics`', beside `platform`, so `platform`
 * asks for it here. **The filler must run the query for the caller:** it is handed the caller's own request context
 * and passes it on unchanged, so the gate judges the caller and never `platform`. It adds no check and removes none.
 * The slot is required for the reason above: an empty one would otherwise read as "no usage", silently, on every
 * dashboard (decided when the slot was proposed, hadron-server#6873, 2026-12-17).
 *
 * **The six slots of `team` (hadron-server#6883, slice 19).** `platform` owns sessions and workers; `team`, above
 * it, owns stop signals, context resets, launch grants, tickers, team roles and the terminal report. A session start
 * and a worker write must still fence, check and update those in their own transaction (decided for now: counted
 * in-transaction slots, an outbox later; question QOR of hadron-server#6864). So each slot answers with a record of
 * `team`'s own functions, and `platform` calls them where it called them before, with the same arguments
 * (`lib/workerWriteNeeds.ts` holds the calls, each under the name of the function that answers it).
 *
 * What the filler must keep to:
 *
 * - **Every member is `team`'s function itself, nothing added and nothing removed.** The one exception is
 *   `workerTerminalView`, whose filler narrows the stored JSON to `team`'s type and does nothing else.
 * - **Each runs on the client it is handed**: the caller's transaction where the caller has one. No member opens a
 *   transaction of its own, and none may: the fences below order a write against stop-signal and ticker writes only
 *   inside the caller's transaction.
 * - **The launch grant decision stays `team`'s** (cor:agt:070:04: a launch grant is used once, by the holder it was
 *   issued to). `platform` asks `loadLiveGrant`, `sameHold` and `consumeGrant` here and decides nothing itself.
 * - The slot answers with a promise so that the test setup can load `team`'s files when it is first asked, as
 *   `runTools` does; the server's filler has them loaded.
 *
 * The locks each member takes (the order between them is the caller's, and is unchanged by the slot):
 *
 * | Slot | Member | Lock it takes in the transaction it is handed |
 * |---|---|---|
 * | `stopSignals` | `lockStopFence` | the App's stop fence: advisory `stop-signals:<appId>`, exclusive or shared as asked |
 * | | `appStopSignalLive` | none (one read) |
 * | | `reconcileStopCoverage` | none of its own; its caller holds the fence exclusive; it writes the coverage ledger and notices |
 * | `workerResets` | `isWorkerResetting` | none (reads) |
 * | `launchGrants` | `loadLiveGrant` | none (reads; `platform` calls it outside a transaction) |
 * | | `sameHold` | none (compares two values) |
 * | | `consumeGrant` | the grant's row, by one conditional update |
 * | | `failOperation` | the host operation's row and its grants' rows, by conditional updates |
 * | `generatedTickers` | `lockAppTickers` | advisory `tickers:<appId>`, exclusive |
 * | | `lockAgentTemplates` | advisory `agent-ticker-templates:<agentId>`, exclusive or shared as asked |
 * | | `planGeneratedTickers` | none (reads) |
 * | | `instantiateAgentTickerTemplates` | `tickers:<appId>`, then the Agent's templates shared, then the App's installation rows FOR SHARE; then it writes tickers and subscriptions |
 * | | `endGeneratedTickersForWorker` | none of its own; the rows it soft-deletes |
 * | | `enumReasons`, `alarmReasonsOf`, the four refusal classes | none (no database) |
 * | `roleRepoAffinity` | `loadAppRepoAffinity` | none (reads) |
 * | `workerTerminal` | `workerTerminalView` | none (no database) |
 *
 * **Five more slots of `team` (hadron-server#6884, slice 20, part A).** The same construction and the same rules as
 * the six above: each answers with a promise of a record of `team`'s own functions, and `platform` calls them where
 * it called them before, with the same arguments (`lib/needsCalls.ts`). Four of these functions judge or lock for
 * the CALLER, so what they are handed matters: the caller's own request context and, where the caller has one, its
 * transaction, the same objects, never a copy and never `platform`'s own.
 *
 * | Slot | Member | What it does for the caller | Lock it takes in the transaction it is handed |
 * |---|---|---|---|
 * | `teamHosts` | `isLiveTeamHost` | one read | none; its caller holds the App's authority anchor exclusive |
 * | `hostKeyUseReads` | `appKeyHostUses` | its own read gate (whoever manages the key's App, cor:agt:070:07), then the read | none (reads on the context's client) |
 * | | `appKeyHostUsesPage` | the same gate, then a count and a page in one RepeatableRead transaction it opens on the context's client | none |
 * | `postStamps` | `lockStampAuthority` | decides, under locks, whether the caller may stamp the post | the App's authority anchors shared, then FOR SHARE on the caller's user row, App membership and organization membership |
 * | | `wakeStampsFor` | the stamps of a post, under the authority above | FOR SHARE on the author's worker row, then on its grant |
 * | `actionAnswers` | `askingAgentId` | a gate: the Agent the caller asks as must be live, readable and installed | none (reads) |
 * | | `resolveActionAnswer` | reads the action register as the caller (cor:agt:110:03), in a bounded read of its own, after the caller's commit | none |
 * | `pendingChecks` | `loadPendingReasons` | reads | none |
 *
 * **Three slots of `proj` (hadron-server#6882, slice 18; `taskRefs` added by #7497).** `proj`, above `platform`, owns the task tables. Three things
 * `platform` shows or does touch them, so each is asked here; the other helpers of `proj` that `platform` used were
 * `platform`'s by their idea and moved down (the run settings, the activity marks, the post-limit alarm with its alarm
 * chain, the availability predicate, the task URN's composer, the host-token format).
 *
 * | Slot | Member | What it does for the caller | Lock it takes in the transaction it is handed |
 * |---|---|---|---|
 * | `projectZero` | `ensureProjectZero` | creates the App's reserved project `AT0` and its counter when the App has an owner, else nothing (cor:agt:050:01); idempotent | none of its own: it reads the App's `AT0`, then inserts its counter and task rows with ON CONFLICT DO NOTHING, which waits only on a concurrent insert of the same row; `createApp` holds the App row it just made |
 * | `modelGroups` | `effectiveModelGroups` | the groups in effect for an App and an Agent, read on the client it is handed | none (reads) |
 * | | `matchingModelGroupNames` | which of the groups a model falls in | none (no database) |
 * | `taskRefs` | `resolveTaskRef` | the task id a reference names, or null (see below) | none (one read of `agent_tasks`, and of the App row for a qualified handle, on the context's client) |
 *
 * **Required, because an empty one would answer wrongly.** Without `projectZero` an App made while the slot is empty
 * would get no `AT0` until its first task; without `modelGroups` a worker would show no groups, silently. Both are
 * `proj`'s own functions, handed over as they are (`src/composition/hooks.ts`); no member opens a transaction.
 *
 * **`taskRefs` (hadron-server#7497, tie B of slice 17; QSR, decided answer A, 2026-12-20).** Two doors of `platform`
 * take a task by reference: the instruction gate (`resolvers.instruction.ts`) and the question-task door
 * (`resolvers.questions.ts`). A reference is an id or a handle, and a handle is looked up by (App, number) in
 * `agent_tasks`, a `proj` table, with `proj`'s handle grammar. So `platform` asks, through `lib/projNeedsCalls.ts`
 * (`resolveTaskRef`, called as it was, with the `await` both callers already had). **The filler is `proj`'s
 * `resolveTaskRef` itself, nothing added and nothing removed.** It decides nothing about access: every caller still
 * runs its own readable-task gate on the id. Required: an empty slot would otherwise read as "no such task" and
 * conceal every task from the instruction and question doors, silently.
 *
 * **`hostKeys` (hadron-server#6884, slice 20, part B).** Which App keys are host keys, and the record of what a host
 * key did, are `team`'s (cor:agt:070:04, cor:agt:070:07). Two places of `platform` need them: the session write gate
 * (`lib/sessionOwnership.ts`: a key that holds or ever held `host:operate` writes no session, and its refused write
 * is recorded), and `updateApp` (an App key's call is refused and recorded). `proj`'s task doors use the same slot too
 * (hadron-server#6890: a read and a task write by a host key are recorded through it). `platform` asks through
 * `lib/hostKeyNeeds.ts`; the decisions and the record stay `team`'s functions, handed over as they are.
 *
 * - **An empty slot refuses.** Rule 2 of `appPrincipalMayWriteSession` asks `keyEverHeldHostOperate`; if nothing
 *   answers, the gate throws. It never reads as "not a host key", which would let a host key write a session.
 * - **The record is written apart.** `recordHostKeyUseApart` and `recordedKeyCall` are handed the ROOT client by
 *   their callers and write the use row in a write of its own, so the refused call's rollback keeps it. `team`'s
 *   `recordHostKeyUseApart` never throws: a failed record is logged and the caller's answer stands.
 * - **One call is one row.** `recordedKeyCall` keeps, in `team`'s file, the mark that stops a nested recording. The
 *   slot hands over that very function, so the mark is the one every other door of the server uses.
 *
 * | Member | Lock it takes | Writes |
 * |---|---|---|
 * | `keyEverHeldHostOperate` | none (one read) | none |
 * | `recordHostKeyUseApart` | none of the caller's: its own write on the root client | `HostKeyUse`, one row, only for a key that is or was a host key |
 * | `recordedKeyCall` | none of its own; it runs the caller's function, then records as above | `HostKeyUse`, at most one row for the call |
 *
 * A process that reads the slot without having loaded the composition is refused (`NeedsNotComposedError`);
 * `scripts/modules/check-slot-readers.mjs` names such a script before it is run.
 *
 * The ruling for every slot here is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic hadron-server#6864, answered by Holger on 2026-12-16).
 */
import { defineNeeds } from '../../shared/lib/needs.js';
import type { RunToolDef } from './lib/runner/tools/types.js';
import type { Context, ContextBase } from '../core/api/graphql/schema/resolvers.helpers.js';
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';

type Tx = Prisma.TransactionClient;
import type { DbClient as Db } from '../../shared/integrations/db/dbClient.js';

/** What the server answers about a list of run-tool names. */
export interface ResolvedRunTools {
  /** The tools every run has, then the definition of each known name, each once. */
  tools: RunToolDef[];
  /** The names this server has no run tool for. */
  unknown: string[];
}

/** A bucket width of the usage-activity read: the members of the GraphQL enum `UsageActivityBucketSize`. */
export type UsageActivityBucketSize = 'DAY' | 'WEEK' | 'MONTH';

/** The usage-activity read as `platform`'s dashboard asks for it. See "`usageActivity`" at the head of this file. */
export interface UsageActivityRead {
  /** The `usageActivity` query, run with the caller's own context `ctx`, which its read gate judges. */
  query: (
    args: {
      from?: string | null;
      to?: string | null;
      bucket?: UsageActivityBucketSize | null;
      memoryRefs?: string[] | null;
      timeZone?: string | null;
    },
    ctx: Context,
  ) => Promise<unknown>;
  /** Whether `v` names a bucket size, for a value that never passed GraphQL's enum validation (a widget's raw config). */
  isBucketSize: (v: unknown) => v is UsageActivityBucketSize;
}

/** An App's stop signals, as a session start and a worker write need them. See "The six slots of `team`". */
export interface StopSignalsNeed {
  /** Take the App's stop fence in the caller's transaction. */
  lockStopFence: (tx: Tx, appId: string, mode: 'exclusive' | 'shared') => Promise<void>;
  /** Whether an App-wide stop signal has not ended. */
  appStopSignalLive: (db: Db, appId: string) => Promise<boolean>;
  /** Bring the coverage ledger up to `now`, in a transaction that holds the fence exclusive. */
  reconcileStopCoverage: (tx: Tx, appId: string, now: Date) => Promise<unknown>;
}

/** Worker context resets. */
export interface WorkerResetsNeed {
  /** Whether the worker is in a context reset at `now`. */
  isWorkerResetting: (db: Db, workerId: string, appId: string, now: Date) => Promise<boolean>;
}

/** A launch grant as stored. */
export type LoadedGrant = Prisma.LaunchGrantGetPayload<Record<string, never>>;

/** Launch grants (cor:agt:070:04). The decisions are `team`'s; `platform` asks and obeys. */
export interface LaunchGrantsNeed {
  /** The live grant a raw token names, or null; every reason it is not live reads the same. */
  loadLiveGrant: (db: Db, raw: string, now: Date) => Promise<LoadedGrant | null>;
  /** Whether the hold now is the very hold the start was issued under. */
  sameHold: (issued: { holdUserId: string | null; holdAt: Date | null }, now: { userId: string | null; at: Date | null }) => boolean;
  /** Use the grant for this session; false when it was used, revoked or has expired. */
  consumeGrant: (tx: Tx, grantId: string, sessionId: string, now: Date) => Promise<boolean>;
  /** Fail the grant's host operation and revoke its grants. */
  failOperation: (tx: Tx, operationId: string, now: Date, reason: string) => Promise<boolean>;
}

/** What `platform` shows of one planned ticker of a cast. */
export interface PlannedGeneratedTicker {
  templateId: string;
  templateRevision: number;
  name: string;
  requestedCadenceSeconds: number;
  effectiveCadenceSeconds: number;
  relevance: string;
  reasons: string[];
}

/** A class of refusal, told by `instanceof`; `platform` never constructs one. */
type RefusalClass<Fields> = abstract new (...args: never[]) => Error & Readonly<Fields>;

/** The tickers an Agent declares for its workers, and the ticker locks a worker write takes. */
export interface GeneratedTickersNeed {
  lockAppTickers: (tx: Tx, appId: string) => Promise<void>;
  lockAgentTemplates: (tx: Tx, agentId: string, mode: 'shared' | 'exclusive') => Promise<void>;
  /** What a cast would create, without writing. */
  planGeneratedTickers: (tx: Tx, args: { appId: string; agentId: string; workerName: string }) => Promise<PlannedGeneratedTicker[]>;
  /** Create the worker's tickers and subscriptions; takes the ticker locks itself. */
  instantiateAgentTickerTemplates: (
    tx: Tx,
    args: { appId: string; agentId: string; worker: { id: string; name: string }; createdBy: string | null },
  ) => Promise<unknown>;
  endGeneratedTickersForWorker: (tx: Tx, args: { workerId: string; deletedBy: string | null; at: Date }) => Promise<number>;
  /** The closed-enum half of a stored reasons list, as GraphQL enum values. */
  enumReasons: (stored: readonly string[]) => string[];
  /** The alarm half of a stored reasons list. */
  alarmReasonsOf: (stored: readonly string[]) => string[];
  GeneratedTickerLimitError: RefusalClass<{ live: number; adding: number; liveCap: number }>;
  GeneratedAgentNotInstalledError: RefusalClass<{ appId: string }>;
  GeneratedTickerNameTakenError: RefusalClass<{ name: string }>;
  GeneratedNameTooLongError: RefusalClass<{ workerName: string }>;
}

/** Team roles. */
export interface RoleRepoAffinityNeed {
  /** The repositories of each role of the App, keyed by the role's name in lower case. */
  loadAppRepoAffinity: (ctx: Context, appId: string, opts?: { memoize?: boolean }) => Promise<Map<string, string[]>>;
}

/** A team's hosts. */
export interface TeamHostsNeed {
  /** Whether a live row joins `hostId` to the App. */
  isLiveTeamHost: (tx: Tx, appId: string, hostId: string) => Promise<boolean>;
}

/**
 * The uses recorded for a host key. Each member gates the read itself, for the caller of `ctx`. The answers are
 * `unknown` on purpose: `platform` hands them to GraphQL as they are and reads nothing inside.
 */
export interface HostKeyUseReadsNeed {
  appKeyHostUses: (key: { id: string; appId: string }, a: { first?: number | null }, ctx: Context) => Promise<unknown>;
  appKeyHostUsesPage: (
    key: { id: string; appId: string },
    args: { limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => Promise<unknown>;
}

/** The App of a post, as far as its stamps need it. */
export type StampApp = { id: string; organizationId: string | null; ownerUserId: string | null };

/** Who may stamp a post, as decided under locks: the App as it stands and the caller's live context. */
export type StampAuthority = { app: StampApp; live: ContextBase };

/** The stamps of a team-chat post. Both members run in the post's transaction, for the caller of `ctx`. */
export interface PostStampsNeed {
  lockStampAuthority: (
    ctx: Context,
    tx: Tx,
    app: StampApp | null,
    beforeCallerRows?: () => Promise<void>,
  ) => Promise<StampAuthority | null>;
  wakeStampsFor: (
    ctx: Context,
    tx: Tx,
    app: StampApp | null,
    authorWorkerId: string | null,
    mentions: string[],
    held?: { authority: StampAuthority | null },
  ) => Promise<{ managerPost?: true; broadcastWakes?: true }>;
}

/** What an action code maps to for an Agent (cor:agt:110:03). */
export type ActionAnswer = { code: string; state: 'MAPPED' | 'UNMAPPED' | 'UNRESOLVED' | 'WITHHELD'; taskLoc: string | null; taskUrn: string | null };

/** Action answers. Both members read for the caller of the context. */
export interface ActionAnswersNeed {
  /** The id of the Agent the caller asks as; refuses when it may not. */
  askingAgentId: (c: Context, appId: string, agentRef: string | null | undefined) => Promise<string>;
  resolveActionAnswer: (ctx: Context, appId: string, code: string, agentId: string | null) => Promise<ActionAnswer>;
}

/** Why a worker is not expected to check its team channel now. */
export type PendingReason = 'NO_TASK' | 'PAUSED' | 'TEAM_PAUSED' | 'STOPPED';

/** The pending check. */
export interface PendingChecksNeed {
  /** For each worker of `workerIds` in the App: its reason, or null when it is expected to check. */
  loadPendingReasons: (db: Db, appId: string, workerIds: string[], now: Date) => Promise<Map<string, PendingReason | null>>;
}

/**
 * What a host key did, as the callers of this slot record it today. `session` and `app_write` are `platform`'s own
 * (a refused session write, a refused App write). `read` is recorded by `proj`'s `teamHealth` door for the App's own key
 * (hadron-server#6888) and by `proj`'s task doors (hadron-server#6890). `task_write` is recorded by `proj`'s task doors
 * (hadron-server#6890) and by `proj`'s defect-link door (hadron-server#6891, `linkDefectToPullRequest` in
 * `resolvers.prProtocol.ts`), which never admits a key and records only its refusal. `team` knows more actions than
 * these four.
 */
export type PlatformHostKeyAction = 'session' | 'app_write' | 'read' | 'task_write';

/** Host keys (cor:agt:070:04, cor:agt:070:07). See "`hostKeys`" at the head of this file. */
export interface HostKeysNeed {
  /** Whether this App key was EVER granted `host:operate`, live or revoked. */
  keyEverHeldHostOperate: (db: Db, appKeyId: string) => Promise<boolean>;
  /** Record a host key's use in its own write on the root client `db`. Never throws; writes nothing for a key that never was a host key. */
  recordHostKeyUseApart: (
    db: PrismaClient,
    key: { appKeyId: string; appId: string },
    action: PlatformHostKeyAction,
    detail?: { operationId?: string | null; count?: number | null; refusedCode?: string | null },
  ) => Promise<void>;
  /** Run `fn` and record it as ONE use of the key, apart from the call: a refusal with its code, an admitted call with `countOf`'s count. */
  recordedKeyCall: <T>(
    db: PrismaClient,
    key: { appKeyId: string; appId: string },
    action: PlatformHostKeyAction,
    fn: () => Promise<T>,
    countOf: ((answer: T) => number | null) | null,
  ) => Promise<T>;
}

/** The terminal report a host stores on a worker. */
export interface WorkerTerminalNeed {
  /** The GraphQL view of the stored report (`workers.terminal`, JSON). */
  workerTerminalView: (stored: unknown) => unknown;
}

/** An App's reserved project `AT0` (cor:agt:050:01). See "Three slots of `proj`" at the head of this file. */
export interface ProjectZeroNeed {
  /** Create the App's `AT0` in the caller's transaction; its row id, or null when the App has no owner yet. */
  ensureProjectZero: (tx: Tx, appId: string, owner: { userId?: string | null; workerId?: string | null } | null) => Promise<string | null>;
}

/** Where a model group in effect comes from. */
export type ModelGroupOrigin = 'AGENT' | 'APP_OVERRIDE' | 'APP';
/** A model group in effect for an App: its name, its model patterns and where it comes from. */
export type EffectiveModelGroup = { name: string; patterns: string[]; origin: ModelGroupOrigin };

/** A task reference to the task it names. See "`taskRefs`" at the head of this file. */
export interface TaskRefsNeed {
  /**
   * `ref` to the canonical task id, or null when it names nothing (an id passes through; a handle is looked up by App
   * and number). `inApp` fixes the App when the surface already names one. It decides nothing about access.
   */
  resolveTaskRef: (ctx: ContextBase, ref: unknown, inApp?: string) => Promise<string | null>;
}

/** Model groups. See "Three slots of `proj`" at the head of this file. */
export interface ModelGroupsNeed {
  effectiveModelGroups: (db: Db, appId: string, agentId: string | null) => Promise<EffectiveModelGroup[]>;
  matchingModelGroupNames: (groups: EffectiveModelGroup[], model: string | null | undefined) => string[];
}

export interface PlatformNeeds {
  /** Which of `names` are run tools of this server. Reads no database; see the head of this file. */
  runTools: (names: readonly string[]) => Promise<ResolvedRunTools>;
  /** The usage-activity read, as a record; answers at once. */
  usageActivity: () => UsageActivityRead;
  stopSignals: () => Promise<StopSignalsNeed>;
  workerResets: () => Promise<WorkerResetsNeed>;
  launchGrants: () => Promise<LaunchGrantsNeed>;
  generatedTickers: () => Promise<GeneratedTickersNeed>;
  roleRepoAffinity: () => Promise<RoleRepoAffinityNeed>;
  workerTerminal: () => Promise<WorkerTerminalNeed>;
  teamHosts: () => Promise<TeamHostsNeed>;
  hostKeyUseReads: () => Promise<HostKeyUseReadsNeed>;
  postStamps: () => Promise<PostStampsNeed>;
  actionAnswers: () => Promise<ActionAnswersNeed>;
  pendingChecks: () => Promise<PendingChecksNeed>;
  hostKeys: () => Promise<HostKeysNeed>;
  projectZero: () => Promise<ProjectZeroNeed>;
  modelGroups: () => Promise<ModelGroupsNeed>;
  taskRefs: () => Promise<TaskRefsNeed>;
}

export const platformNeeds = defineNeeds<PlatformNeeds>('platform', {
  runTools: { required: true },
  usageActivity: { required: true },
  stopSignals: { required: true },
  workerResets: { required: true },
  launchGrants: { required: true },
  generatedTickers: { required: true },
  roleRepoAffinity: { required: true },
  workerTerminal: { required: true },
  teamHosts: { required: true },
  hostKeyUseReads: { required: true },
  postStamps: { required: true },
  actionAnswers: { required: true },
  pendingChecks: { required: true },
  hostKeys: { required: true },
  projectZero: { required: true },
  modelGroups: { required: true },
  taskRefs: { required: true },
});
