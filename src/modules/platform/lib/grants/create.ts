import { isSecretUseHeaderName, isSecretUsePrefix } from '../secrets/useBinding.js';
import { currentAppSecretValue, lockSecretRow } from '../secrets/appSecrets.js';
import { isStoreFault } from '../secrets/storeFault.js';
import { assertSecretUseHeader, assertUrlWithinPrefix } from '../runner/secrets.js';
/**
 * #3690 PR 2 (Grants S2a create; cor:acl:140:05 Create, :03 pending, :01, :02; rulings 0099, 0253, 0255 items 6 and 20): the ONE
 * writer of a grant row. It makes a PENDING grant and nothing else: there is no input for activation, a verifier, a signature,
 * a use count or a version, and the insert guard (prisma/grant-invariants.sql) refuses any row that arrives otherwise.
 *
 * WHO. Two callers, both judged by the caller's gate (resolvers.grantCreate.ts) and re-judged here under the locks it took, BEFORE
 * the first write. A bound worker, in its own App, for ITSELF or its ROLE AGENT (`Worker.agentId`), and no one else (item 6: this
 * refusal is the rule; hadron-internal#121: a person holder included). And (#3711) a PERSON who manages the App, for any live worker of it, an
 * agent installed and licensed in it or, for secret.reveal, a person who takes part in the App (hadron-internal#248); the row
 * records that person as requester and no worker or session. The other callers rulings 0253 and 0255 allow (an installed
 * agent's headless run or session) are a later slice; their absence here is an omission, not the rule.
 *
 * A RUN (#3753, S2c; cor:acl:140:05 S5): a headless AppRun naming the agent asks for a grant held by ITS OWN agent in ITS OWN App, and
 * for nothing else. The holder is the run row's agent, passed by the caller from the row and checked here against the run row read
 * under lock; no input names a holder. The row records the RUN (`requested_by_run_id`) and no user, worker or session: the person a run
 * acts for is not the requester (ruling 0255 item 21). A run that is not RUNNING in this App with this agent is {@link GrantRunGone}.
 *
 * HOLDER. A grant for an agent is held by that agent IN THIS APP, so the agent must be installed and licensed here (item 20:
 * "it makes no sense to issue a grant to an agent that isn't installed"). A worker holder must belong to the grant's own App and
 * not be retired: the insert guard checks only that the holder row exists and has not gone, so this module checks the App
 * (the section 10 carry of #3792, Ralion P3 on 916a9eb1).
 *
 * VALUES. The action's declared parameters are the whole boundary: exactly the declared keys, each a value
 * `grantTermsBytes` can write (a string, the wildcard where the parameter allows it, or a list of distinct strings), judged
 * by its parameter's declared type (cor:acl:140:01, :02). The type check is a SHAPE: no undeclared key is stored, and the one
 * type today, `node-ref`, admits only an id-shaped token (`NODE_ID_RE`), never free text. Shape alone says nothing about the
 * node, so (V86, #4067; the Create line of hrn:node:hadronmemory.com:specs:cor:acl:140:05) a node-typed value must also name a
 * live node the REQUESTER can read, or the call is refused: a merely id-shaped token, a missing, deleted or unreadable node
 * all get the one GRANT_VALUES_INVALID answer. The reason is the signer, which shows every node as its URN
 * (hrn:node:hadronmemory.com:specs:cor:acl:140:07): an id that resolves to nothing could never be signed. The check is
 * made at creation only: a node deleted or made unreadable AFTER the grant is stored is not checked here (the signing page
 * treats it as unsignable, #3805), so a stored grant does not always name a live node. A new parameter type brings its own
 * rule (an unknown type is refused) and must say what it admits. A refusal names the term, never the value. (#3829 G,
 * George on #3814.)
 *
 * LOCKS. The caller holds the App, requester-user and (for an agent holder) agent authority anchors. This module then locks the
 * requester's worker row FOR SHARE, so a `retireWorker` that committed first is seen, and one that comes next waits for this
 * transaction and ends the new row through `endHeldGrants` (src/lib/grants/departure.ts; the insert guard's own FOR SHARE on the
 * holder is the backstop). Anchors before rows, agent before worker: the order every departure door takes.
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';
import { generateId } from '../../../../shared/lib/id.js';
import { autoDeleteLimitRefusal } from '../secrets/autoDelete.js';
import { personTakesPartInApp } from './personHolder.js';
import { isModelReadableKind } from '../secrets.js';
import { ACT_TEXT_TYPE, DESCRIBED_ACT_ACTION, isActText } from './actText.js';
import { CLOSED_VALUE_PARAMETER_TYPES, registeredDefinition } from './actions.js';
import { grantTermsBytes, GrantTermsError, type GrantHolderKind } from './terms.js';
import { grantStateSql } from './state.js';
import { MEMORY_READ_ACTION, READ_GRANT_TARGET_SELECT, isWellFormedLoc, memoryReadGrantOptionsEnabled, memoryReadTargetRefusal } from './readGrant.js';
import { MEMORY_WRITE_ACTION, WHOLE_MEMORY, WRITE_GRANT_TARGET_SELECT, memoryWriteTargetRefusal } from './writeGrant.js';

export type GrantCreateCode =
  | 'GRANT_REQUESTER_NOT_WORKER'
  | 'GRANT_HOLDER_NOT_ALLOWED'
  | 'GRANT_ACTION_UNKNOWN'
  | 'GRANT_VALUES_INVALID'
  | 'GRANT_TERMS_INVALID'
  | 'GRANT_LIMIT_REACHED'
  | 'SECRET_AUTO_DELETE_NEEDS_LIMIT';

const MESSAGES: Record<GrantCreateCode, string> = {
  SECRET_AUTO_DELETE_NEEDS_LIMIT: 'An auto-delete mark needs a window or a read budget.',
  GRANT_REQUESTER_NOT_WORKER: 'A grant can be requested only by a bound worker session for its own App, or by a person who manages the App and names it.',
  GRANT_HOLDER_NOT_ALLOWED: 'A grant can be asked for only for a holder of the App that the action allows (a worker or agent holder named by a worker session: only itself or its role agent).',
  GRANT_ACTION_UNKNOWN: 'That action is not registered.',
  GRANT_VALUES_INVALID: 'The values do not match the action\'s declared parameters.',
  GRANT_TERMS_INVALID: 'The grant\'s terms cannot be recorded.',
  // #8391: one text for both caps, naming no count and no other requester, so it never says whose queue is full.
  GRANT_LIMIT_REACHED: 'Too many grants are waiting to be signed. Withdraw one you no longer need, or wait for one to be signed, before asking again.',
};

/**
 * #8389 (cor:acl:140:01): `grants.max_uses` is a Postgres `Int`, so a count above this cannot be stored. The writer refuses it typed
 * (GRANT_TERMS_INVALID / MAX_USES_TOO_LARGE) before any write, for every door that reaches it (MCP, the run tool, install requests);
 * GraphQL's own `Int` scalar refuses it earlier.
 */
export const MAX_GRANT_USES = 2_147_483_647;

/**
 * #8416: the bound as an agent reads it before it asks, with no dependence on the runtime's ICU data (`toLocaleString` changes with it),
 * and the figure of the refusal below. The two TypeScript descriptions of `maxUses` (the MCP `amalit_create_grant` shape, the run tool's
 * schema) interpolate it; the SDL doc of `CreateGrantInput.maxUses` is a static string, so it is PINNED, not generated:
 * `grantMaxUsesBound8416.test.ts` holds it, and the refusal's code, to what this file emits.
 */
export const MAX_GRANT_USES_TEXT = String(MAX_GRANT_USES).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * #8391 (hrn:node:hadronmemory.com:specs:cor:acl:140:01, :05): at most this many live PENDING grants
 * per requester, and per App, before an ask is refused GRANT_LIMIT_REACHED. Install-written grants (`requested_by_agent_id`) are neither
 * counted nor refused. See {@link pendingCapReached}.
 */
export const MAX_PENDING_GRANTS_PER_REQUESTER = 50;
export const MAX_PENDING_GRANTS_PER_APP = 500;
/** The advisory-lock domain of the cap: `pg_advisory_xact_lock(hashtext(PENDING_GRANT_CAP_LOCK), hashtext(appId))`, exclusive. */
export const PENDING_GRANT_CAP_LOCK = 'grant-pending-cap';

/** A refusal of a create. The text is fixed for each refusal case: it never carries a submitted value or an id. */
export class GrantCreateRefusal extends Error {
  constructor(readonly code: GrantCreateCode, readonly detail?: string) {
    // Fixed bound messages name only the ruled limit, never a submitted value.
    super(code === 'GRANT_TERMS_INVALID' && detail === 'REASON_TOO_LONG'
      ? 'A grant reason must contain at most 2,000 characters.'
      : code === 'GRANT_VALUES_INVALID' && detail === 'LIST_TOO_LONG'
        ? 'Each grant value list must contain at most 100 entries.'
        : code === 'GRANT_TERMS_INVALID' && detail === 'MAX_USES_OUTSIDE_ACTION_LIMIT'
          ? 'This action limits its uses: the grant must state a count of uses no higher than the action allows.'
          : code === 'GRANT_TERMS_INVALID' && detail === 'MAX_USES_TOO_LARGE'
            ? `A grant's number of uses must be at most ${MAX_GRANT_USES_TEXT}.`
            : code === 'GRANT_TERMS_INVALID' && detail === 'DESCRIBED_ACT_NEEDS_LIMIT'
              ? 'A grant for a described act must state an end date or a number of uses.'
              : code === 'GRANT_HOLDER_NOT_ALLOWED' && detail === 'DESCRIBED_ACT_ASKER'
                ? 'Only a person who manages the App, or a worker, may ask for a grant for a described act.'
                : MESSAGES[code]);
    this.name = 'GrantCreateRefusal';
  }
}

/** The asker is a headless run (#3753): its own id and the agent the run row names (the only holder it may have). */
export interface RunRequester { runId: string; agentId: string }

/**
 * The asker is an AGENT (#4175, cor:acl:140:01): an install turned one of its `grant-request` nodes into this grant. `requestedByAgentId`
 * is the agent whose node it was (the installed agent, or a base agent in its chain); the holder is the installed agent. No person is
 * the requester: `triggeredByUserId` is only who triggered the install, kept by the caller on the CREATE event.
 */
export interface AgentRequester { requestedByAgentId: string; triggeredByUserId: string | null }

/** A run that is not a live run of this App for this agent, judged on the locked row. Concealing: the tool answers it as APP_NOT_FOUND. */
export class GrantRunGone extends Error {
  constructor() { super('App not found.'); this.name = 'GrantRunGone'; }
}

/** The asker. `workerId` null is a PERSON who manages the App (#3711, the caller's gate has judged `managesApp` under the same locks); a worker id is a bound worker session. */
export interface GrantRequester { userId: string; workerId: string | null; sessionId: string | null }

export interface CreateGrantArgs {
  appId: string;
  requester: GrantRequester | RunRequester | AgentRequester;
  holder: { kind: GrantHolderKind; id: string };
  action: string;
  values: unknown;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  maxUses?: number | null;
  reason: string;
  /** The agent whose authority anchor the caller holds (null: none). An agent holder is accepted only if it is exactly this agent. */
  heldAgentAnchor?: string | null;
  /**
   * V86 (#4067, cor:acl:140:07): whether the REQUESTER can read this memory, judged on the transaction's own context (the calling
   * worker's session on the worker arm, the person on the manager arm). A node-typed value must name a node in a memory this says yes to.
   */
  canReadMemory: (memoryId: string) => Promise<boolean>;
}

// #3834 / ruling0266, cor:acl:140:01: admission only; stored terms remain rebuildable under :09.
const MAX_REASON_CHARACTERS = 2000;
const MAX_LIST_ENTRIES = 100;

/** A stored node id: a token with no scheme, colon, dot, space or newline (cuids, 32-hex ids), never a URN or free text. */
const NODE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Judge a value by its parameter's declared type. An unknown type is refused (fail closed), so a new type needs its rule here. */
function valueMatchesType(type: string, value: unknown): boolean {
  // #3998 (cor:acl:140:09, secret forms): a secret id is ONE stored id, never a list or the wildcard; the mark is one of two tokens, exactly.
  if (type === 'secret-ref') return typeof value === 'string' && NODE_ID_RE.test(value);
  if (type === 'secret-mark') return value === 'keep' || value === 'delete';
  // #4855: a worker is named by its stored id, one or a list, never the wildcard (the parameter refuses it and a list holds no '*').
  if (type === 'worker-ref') {
    const oneWorker = (v: unknown) => typeof v === 'string' && NODE_ID_RE.test(v);
    return Array.isArray(value) ? value.length > 0 && value.every(oneWorker) : oneWorker(value);
  }
  // #5321: memories are named by their stored ids, one or a non-empty list, never the wildcard; a single value may instead be the
  // grant's App's own organization id (form (a), judged below with the rows).
  if (type === 'memory-ref') {
    const one = (v: unknown) => typeof v === 'string' && NODE_ID_RE.test(v);
    return Array.isArray(value) ? value.length > 0 && value.every(one) : one(value);
  }
  // #5404: a loc prefix inside one memory (`memory.write`), or the wildcard for the whole of every named memory. (#5412: `memory.read`'s
  // `branch` has the same type and refuses the wildcard through its parameter.)
  if (type === 'loc-prefix') return value === WHOLE_MEMORY || isWellFormedLoc(value);
  // #5412: one schedule or webhook, by its stored id; never a list or the wildcard (judged against the App's live triggers below).
  if (type === 'automation-ref') return typeof value === 'string' && NODE_ID_RE.test(value);
  // #6405 (cor:acl:140:02 "Admission of the new types"): one token of the type's closed set; a list, the wildcard, an empty value and any
  // other string are refused (a new kind is a code change in actions.ts, never a value a signer is shown for the first time).
  const closed = CLOSED_VALUE_PARAMETER_TYPES.get(type);
  if (closed) return typeof value === 'string' && closed.includes(value);
  // #6406: the words of a described act, one value, judged character by character (actText.ts); refused, never repaired.
  if (type === ACT_TEXT_TYPE) return isActText(value);
  if (type === 'https-prefix') return isSecretUsePrefix(value);
  if (type === 'header-name') return isSecretUseHeaderName(value);
  if (type !== 'node-ref') return false;
  const one = (v: unknown) => v === '*' || (typeof v === 'string' && NODE_ID_RE.test(v));
  return Array.isArray(value) ? value.every(one) : one(value);
}

/** #5321, #5404: the memory-grant actions, held only by the grant's own App (cor:acl:140:02). */
const APP_READ_ACTIONS: ReadonlySet<string> = new Set([MEMORY_READ_ACTION, MEMORY_WRITE_ACTION]);

/** The one action a person may hold (#3998). */
const SECRET_REVEAL_ACTION = 'secret.reveal';

interface ActionRow { name: string; parameters: unknown; max_uses: number | null }
interface WorkerRow { id: string; app_id: string; agent_id: string; retired_at: Date | null }

/** The declared parameter names of an action's definition (the closed list S1b seeds), or null if it is malformed. */
function declaredParameters(parameters: unknown): Array<{ name: string; type: string; refusesWildcard: boolean; optional: boolean }> | null {
  if (!Array.isArray(parameters)) return null;
  const out: Array<{ name: string; type: string; refusesWildcard: boolean; optional: boolean }> = [];
  for (const p of parameters) {
    if (!p || typeof p !== 'object' || typeof (p as { name?: unknown }).name !== 'string') return null;
    out.push({
      name: (p as { name: string }).name, type: String((p as { type?: unknown }).type ?? ''), refusesWildcard: (p as { refusesWildcard?: unknown }).refusesWildcard === true,
      // #5412: only the stored `true` makes a parameter optional; anything else (absent, false, a string) is a required one.
      optional: (p as { optional?: unknown }).optional === true,
    });
  }
  return out;
}

/**
 * Insert one PENDING grant in the caller's transaction and return its id. Every refusal is judged before the insert, so a
 * refused call leaves no row. The caller holds the authority anchors (see the module comment).
 */
export async function createPendingGrant(tx: Prisma.TransactionClient, args: CreateGrantArgs): Promise<string> {
  return (await writePendingGrant(tx, args, false)).id;
}

/**
 * #8390 (cor:acl:140:01, QAAN = A): ask for a pending grant, at most ONE per (App, holder, action, values). The same judgement and
 * refusals as {@link createPendingGrant}, all before any write; then, under a lock the install path shares, a pending twin (not signed,
 * not revoked or withdrawn, holder not departed, not past its expiry) is returned with `existing: true` and NOTHING is written. The caller
 * projects the id under its OWN read gate. The twin path writes nothing at all (no row, and createGrant records no event), so a caller
 * that gets `existing: true` has no creation side effect to skip. The terms of the second ask (dates, count, reason) are not compared: the ruled key is
 * holder, action and values. Secret read-client issuance keeps {@link createPendingGrant}: each client owns its grant.
 */
export async function askPendingGrant(tx: Prisma.TransactionClient, args: CreateGrantArgs): Promise<{ id: string; existing: boolean }> {
  return writePendingGrant(tx, args, true);
}

/** The grants column that names a holder of this kind. Exhaustive: a new {@link GrantHolderKind} fails to compile here until it names its column (#8461). */
function holderColumn(kind: GrantHolderKind): Prisma.Sql {
  switch (kind) {
    case 'user': return Prisma.sql`user_id`;
    case 'agent': return Prisma.sql`agent_id`;
    case 'worker': return Prisma.sql`worker_id`;
    case 'app': return Prisma.sql`grantee_app_id`;
    default: { const unreachable: never = kind; throw new Error(`no grants column for holder kind ${String(unreachable)}`); }
  }
}

/** The pending twin of a grant ask, judged the way the install path judges it (installRequests.ts) and the lifecycle reads `pending` (cor:acl:140:03). */
async function findPendingTwin(tx: Prisma.TransactionClient, appId: string, holder: { kind: GrantHolderKind; id: string }, action: string, values: unknown): Promise<string | null> {
  const column = holderColumn(holder.kind);
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM grants WHERE app_id = ${appId} AND ${column} = ${holder.id} AND action = ${action}
      AND action_values = ${JSON.stringify(values)}::jsonb
      AND activated_at IS NULL AND revoked_at IS NULL AND holder_departed_at IS NULL AND secret_deleted_at IS NULL
      AND (expires_at IS NULL OR expires_at > (clock_timestamp() AT TIME ZONE 'UTC'))
    ORDER BY created_at, id LIMIT 1`);
  return rows[0]?.id ?? null;
}

async function writePendingGrant(tx: Prisma.TransactionClient, args: CreateGrantArgs, reuse: boolean): Promise<{ id: string; existing: boolean }> {
  const { appId, requester, holder } = args;
  // One ask per (App, holder) at a time, after the caller's authority anchors and before this writer's own row locks, so two concurrent asks cannot both find no twin. An agent holder takes the
  // install path's own key, so an ask and an install of the same agent serialize too.
  if (reuse) {
    const key = holder.kind === 'agent' ? `grant-request-install:${appId}:${holder.id}` : `grant-ask:${appId}:${holder.kind}:${holder.id}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }

  // A run asks (#3753): the run row, locked FOR SHARE after the caller's anchors, must be RUNNING in this App and name this agent, so a run
  // that finished first is seen here and one that finishes next waits for this transaction. No person or worker is read or credited.
  const run = 'runId' in requester ? requester : null;
  const agentAsker = 'requestedByAgentId' in requester ? requester : null;
  const person = run || agentAsker ? null : (requester as GrantRequester);
  // #6406 (cor:acl:140:02, :05): only a person or a worker asks for a described act. A headless run could never record its use (only a
  // worker session can), and at install the signer never reads the author's wording, so an agent ships no request for one either
  // (installRequests.ts reports it before it gets here). Judged before anything is read.
  if (!person && args.action === DESCRIBED_ACT_ACTION) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED', 'DESCRIBED_ACT_ASKER');
  if (agentAsker) {
    // An install asks (#4175): the requesting agent must be live, locked FOR SHARE so a deletion either committed (seen here) or waits.
    // The holder is the installed agent the caller anchored; any other kind is the one holder refusal.
    const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM agents WHERE id = ${agentAsker.requestedByAgentId} AND deleted_at IS NULL FOR SHARE`;
    if (live.length === 0 || holder.kind !== 'agent') throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  }
  if (run) {
    const rows = await tx.$queryRaw<Array<{ app_id: string; agent_id: string | null; status: string }>>`
      SELECT app_id, agent_id, status::text AS status FROM app_runs WHERE id = ${run.runId} FOR SHARE`;
    if (rows.length !== 1 || rows[0]!.app_id !== appId || rows[0]!.agent_id !== run.agentId || rows[0]!.status !== 'RUNNING') throw new GrantRunGone();
    // The holder is exactly the run's own agent, anchored by the caller: any other kind or id is the one holder refusal.
    if (holder.kind !== 'agent' || holder.id !== run.agentId) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  }

  // The requester: a live person (and, for a worker session, a live worker of THIS App), locked so a retirement either committed (seen here) or waits.
  if (person) {
    const users = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE id = ${person.userId} AND deleted_at IS NULL FOR SHARE`;
    if (users.length === 0) throw new GrantCreateRefusal('GRANT_REQUESTER_NOT_WORKER');
  }
  let me: WorkerRow | null = null;
  if (person && person.workerId !== null) {
    const workers = await tx.$queryRaw<WorkerRow[]>`
      SELECT id, app_id, agent_id, retired_at FROM workers WHERE id = ${person.workerId} FOR SHARE`;
    me = workers[0] ?? null;
    if (!me || me.retired_at !== null || me.app_id !== appId) throw new GrantCreateRefusal('GRANT_REQUESTER_NOT_WORKER');
  }

  // The holder. A worker session: itself or its role agent. A manager (no `me`): any live worker of this App, or an agent installed
  // and licensed in it (#3711, cor:acl:140:05; ruling 0253 item 4). Anything else, and anything outside this App, is the one refusal.
  // #5321 (cor:acl:140:02): a read grant is held by the grant's own App and nothing else; the read judge (readGrant.ts) reads only
  // App-held rows, so a worker-, agent- or person-held one would be signed and allow nothing. Refused here, not left to fail at use.
  if (APP_READ_ACTIONS.has(args.action) && holder.kind !== 'app') throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  if (holder.kind === 'worker') {
    // A use grant is consumed only by a run of its agent or App (readClientReveal prepareSecretUse); a worker holder could never consume it,
    // so signing one would mint a live read client nothing can read. Refused here, not left to fail at use.
    if (args.action === 'secret.use') throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
    if (me && holder.id !== me.id) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
    // Carry 1 (#3792, Ralion): the insert guard checks that a worker holder EXISTS, not that it belongs to this App.
    const held = await tx.$queryRaw<WorkerRow[]>`SELECT id, app_id, agent_id, retired_at FROM workers WHERE id = ${holder.id} FOR SHARE`;
    if (!held[0] || held[0].app_id !== appId || held[0].retired_at !== null) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  } else if (holder.kind === 'agent') {
    // The locked worker row names the role agent NOW; the caller anchored the agent it saw before locking. A role change between
    // the two (A to B) would otherwise accept an agent no anchor protects, so the holder must be both: refuse on drift. A manager
    // has no role agent: the caller anchored the named agent itself, so the holder must be exactly the anchored one.
    if ((me && holder.id !== me.agent_id) || args.heldAgentAnchor !== holder.id) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
    // Held by the agent in this App: installed, licensed and not deleted here, judged on the locked state.
    const agents = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM agents WHERE id = ${holder.id} AND deleted_at IS NULL FOR SHARE`;
    if (agents.length === 0 || !(await isAgentInstalledAndLicensed(tx, appId, holder.id))) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  } else if (holder.kind === 'app' && (args.action === 'secret.use' || APP_READ_ACTIONS.has(args.action)) && !me && holder.id === appId) {
    // Only this App's run may consume an App-held use grant; keep the holder alive until insertion.
    // #5455: a memory.read or memory.write grant also needs an INSTALLED App (an uninstalled App's runs read and write nothing).
    // `secret.use`, the other action this branch serves, keeps the rule it has on main (deleted only), so this adds it no refusal.
    const isSecretUse = args.action === 'secret.use';
    const apps = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM apps WHERE id = ${holder.id} AND deleted_at IS NULL AND (uninstalled_at IS NULL OR ${isSecretUse}) FOR SHARE`;
    if (apps.length === 0) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  } else if (holder.kind === 'user' && args.action === SECRET_REVEAL_ACTION) {
    // #3998: a PERSON holds a secret.reveal grant (the one action that reads its secret on a server-hosted passkey page). Live,
    // locked FOR SHARE so an erasure that comes next waits and ends the new row through endHeldGrants. No other action has a person holder.
    // hadron-internal#121 (cor:acl:140:05): a person holder is named only by a person who manages the App; a worker session asks for
    // itself or its role agent, and gets the one holder refusal here, before the person row is read.
    if (me) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
    const people = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE id = ${holder.id} AND deleted_at IS NULL FOR SHARE`;
    // hadron-internal#248: the person takes part in this App (the predicate issueSecretReadClient uses). A person who does not, a missing
    // one and a deleted one are the one refusal with the one text, so this door tells a manager nothing about who exists.
    if (people.length === 0 || !(await personTakesPartInApp(tx, holder.id, appId))) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  } else {
    throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED');
  }

  // The action: a registered one (no free-text stand-in). Its declared parameters are the values' whole boundary.
  // #9262 (QAAI = A, cor:acl:140:02): read as the code list defines it, and only while its stored row holds the same meaning
  // (`registeredDefinition`), as the issuer gate and the ceremony's sentence read it. A name the code does not know, or a row that
  // differs (a rolling deploy's lag), is the one unknown-action refusal, never a grant built from a second definition.
  const definition = await registeredDefinition(tx, args.action);
  if (!definition) throw new GrantCreateRefusal('GRANT_ACTION_UNKNOWN');
  const action: ActionRow = { name: definition.name, parameters: definition.parameters, max_uses: definition.maxUses ?? null };
  const declared = declaredParameters(action.parameters);
  if (!declared) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'action parameters unreadable');

  const values = args.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'values must be an object');
  // #5412 (cor:acl:140:09, the absent-key form): every key is a declared parameter, every required parameter has its key, and an optional
  // parameter's key is present only with a value its type admits (no null, "", [] or wildcard stands for its absence; the checks below
  // refuse each). A missing optional key is that parameter's absence, so the declared list below is narrowed to the keys present.
  const keys = Object.keys(values);
  const has = (name: string) => Object.prototype.hasOwnProperty.call(values, name);
  if (!keys.every((k) => declared.some((p) => p.name === k)) || !declared.every((p) => p.optional || has(p.name))) {
    throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'keys differ from the declared parameters');
  }
  const present = declared.filter((p) => has(p.name));
  for (const p of present) {
    const v = (values as Record<string, unknown>)[p.name];
    if (Array.isArray(v) && v.length > MAX_LIST_ENTRIES) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'LIST_TOO_LONG');
    if (!valueMatchesType(p.type, v)) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    if (p.refusesWildcard && v === '*') throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} refuses a wildcard`);
  }

  // V86 (#4067, ruling 0265, cor:acl:140:07): a grant may name only a node its REQUESTER can read. The signer shows every node as its
  // canonical URN, so an id that resolves to nothing could never be signed. A missing, deleted or unreadable node is the SAME refusal
  // (same code, same detail as a malformed id), so this is no existence oracle. Judged before the insert: a refusal stores nothing.
  for (const p of present) {
    if (p.type !== 'node-ref') continue;
    const v = (values as Record<string, unknown>)[p.name];
    const ids = [...new Set((Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x !== '*'))];
    if (ids.length === 0) continue;
    const nodes = await tx.node.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, memoryId: true } });
    let ok = nodes.length === ids.length;
    for (const memoryId of ok ? new Set(nodes.map((n) => n.memoryId)) : []) {
      if (!(await args.canReadMemory(memoryId))) { ok = false; break; }
    }
    if (!ok) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
  }

  // #4855: a worker-ref names a live worker of THIS App. A missing, other-App or retired worker is the same refusal as a malformed id
  // (no existence oracle, no cross-App naming). The worker rows are locked FOR SHARE, so a retirement that comes next waits for this
  // insert. (A retired HOLDER is reached by nothing, workersReachedByGrant; a retired TARGET named by a live grant is refused by the door as WORKER_RETIRED.)
  // A worker holder may not name itself (a worker never restarts itself, so that term could never be used).
  for (const p of present) {
    if (p.type !== 'worker-ref') continue;
    const v = (values as Record<string, unknown>)[p.name];
    const ids = [...new Set((Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string'))];
    if (ids.length === 0) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    if (args.holder.kind === 'worker' && ids.includes(args.holder.id)) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id IN (${Prisma.join(ids)}) AND app_id = ${appId} AND retired_at IS NULL ORDER BY id FOR SHARE`;
    if (rows.length !== ids.length) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
  }

  // #3998: a secret-ref names a secret of THIS App whose kind a model may read (an inject-only kind has no reveal client). A missing,
  // other-App, org, user or inject-only secret is the same refusal as a malformed id, so this is no existence oracle.
  for (const p of present) {
    if (p.type !== 'secret-ref') continue;
    const secretId = (values as Record<string, unknown>)[p.name] as string;
    // Judge ownership before locking, so a secret of another App is never locked on a requester's say-so.
    // #8528: for EVERY secret-ref action (`secret.reveal` too, which took no lock before): the secret row is locked before the grant is
    // written, so a delete that commits first is seen here (refused) and one that waits finds this grant and stamps it. The cap's
    // advisory lock below stays the last lock.
    if (!(await tx.secret.findFirst({ where: { id: secretId, ownerType: 'app', ownerId: appId }, select: { id: true } }))) {
      throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    }
    if (!(await lockSecretRow(tx, secretId))) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    const secret = await tx.secret.findFirst({ where: { id: secretId, ownerType: 'app', ownerId: appId }, select: { kind: true, metadata: true } });
    if (!secret || (action.name === 'secret.use' ? secret.kind !== 'webfetch-auth' : !isModelReadableKind(secret.kind))) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    if (action.name === 'secret.use') {
      try {
        const value = await currentAppSecretValue(tx, { id: secretId, ownerId: appId });
        assertSecretUseHeader((values as Record<string, unknown>)['binding-header'] as string, value, {});
        // The same judgment prepareSecretUse makes at use (blind seat P2-1, #4776): a grant whose signed prefix lies outside the secret's own
        // urlPrefix, or whose secret has no urlPrefix or a different auth type, could never be used, so it is never signable.
        const metadata = secret.metadata as Record<string, unknown> | null;
        if (!metadata || typeof metadata.urlPrefix !== 'string' || metadata.type !== (value as { type?: unknown }).type) throw new Error('metadata');
        assertUrlWithinPrefix((values as Record<string, unknown>)['binding-prefix'] as string, metadata.urlPrefix);
      } catch (e) {
        if (isStoreFault(e)) throw e; // #4775: a database outage is not an invalid binding
        throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'Invalid secret use binding');
      }
    }
  }

  // #5321 (cor:acl:140:02, two forms): a memory-ref value is either (a) the grant's App's OWN organization id, as a single value (anyone
  // may create it; an ADMIN or OWNER of that organization signs it), or (b) one or more memory ids, each a memory the requester can read
  // and that a read grant may name (memoryReadTargetRefusal, judged again at every read), none repeated. A missing, deleted, unreadable
  // or inadmissible target, another organization, and a repeat are the same refusal as a malformed id, so this is no existence oracle.
  // A read grant is held by the App only (the holder rule above refuses every other kind).
  // #5404 (cor:acl:140:02): `memory.write` has no organization form, and its targets are judged by the write rule
  // (memoryWriteTargetRefusal, judged again at every write); a loc `prefix` is allowed only when `memory` names exactly one memory.
  // #5412 (the gate's decision): `memory.read`'s `branch` only with form (b) naming exactly ONE memory, a single string that is not the
  // App's organization (form (a)); never with a list. `automation` names a live schedule or webhook of THIS App, exactly one row of the
  // two (a missing, deleted or other-App trigger is the same refusal as a malformed id: no existence oracle). Both re-judged at every read.
  if (action.name === MEMORY_READ_ACTION) {
    const vals = values as Record<string, unknown>;
    // The security seat's deploy-order must-fix: until the switch is on, a restricted grant is refused with the one answer, so no
    // row an older judge would read as the whole memory exists while such a judge may still serve.
    if ((has('branch') || has('automation')) && !memoryReadGrantOptionsEnabled()) {
      throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'keys differ from the declared parameters');
    }
    if (has('branch')) {
      const app = await tx.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { organizationId: true } });
      if (!app) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED'); // the holder gate above makes this unreachable; never fall through
      if (typeof vals.memory !== 'string' || (app.organizationId != null && vals.memory === app.organizationId)) {
        throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'branch is not a loc-prefix');
      }
    }
    if (has('automation')) {
      const id = vals.automation as string;
      const live = { id, appId, deletedAt: null };
      const [schedules, webhooks] = await Promise.all([tx.agentSchedule.count({ where: live }), tx.agentWebhook.count({ where: live })]);
      if (schedules + webhooks !== 1) throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'automation is not an automation-ref');
    }
  }
  const writes = action.name === MEMORY_WRITE_ACTION;
  if (writes) {
    const m = (values as Record<string, unknown>).memory;
    if (Array.isArray(m) && m.length !== 1 && (values as Record<string, unknown>).prefix !== WHOLE_MEMORY) {
      throw new GrantCreateRefusal('GRANT_VALUES_INVALID', 'prefix is not a loc-prefix');
    }
  }
  for (const p of present) {
    if (p.type !== 'memory-ref') continue;
    const v = (values as Record<string, unknown>)[p.name];
    const refuse = () => new GrantCreateRefusal('GRANT_VALUES_INVALID', `${p.name} is not a ${p.type}`);
    if (writes) {
      const ids = (Array.isArray(v) ? v : [v]) as string[];
      if (new Set(ids).size !== ids.length) throw refuse();
      const app = await tx.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { id: true, organizationId: true, ownerUserId: true } });
      if (!app) throw refuse();
      for (const id of ids) {
        const memory = await tx.memory.findFirst({ where: { id, deletedAt: null }, select: WRITE_GRANT_TARGET_SELECT });
        if (!memory || !(await args.canReadMemory(id)) || memoryWriteTargetRefusal(app, memory) !== null) throw refuse();
      }
      continue;
    }
    if (!Array.isArray(v)) {
      const app = await tx.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { organizationId: true } });
      if (!app) throw new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED'); // as above: never fall through to the memory check
      if (app.organizationId != null && v === app.organizationId) continue; // form (a)
    }
    const ids = (Array.isArray(v) ? v : [v]) as string[];
    if (new Set(ids).size !== ids.length) throw refuse();
    for (const id of ids) {
      const memory = await tx.memory.findFirst({ where: { id, deletedAt: null }, select: READ_GRANT_TARGET_SELECT });
      if (!memory || !(await args.canReadMemory(id)) || (await memoryReadTargetRefusal(tx as never, appId, memory)) !== null) throw refuse();
    }
  }

  // Count Unicode code points like task findings, with a UTF-16 fast bound so counting work is bounded.
  // Do NOT put this admission rule in grantTermsBytes: pre-existing larger rows must stay signable/verifiable.
  if (typeof args.reason === 'string' && (args.reason.length > MAX_REASON_CHARACTERS * 2 || Array.from(args.reason).length > MAX_REASON_CHARACTERS)) {
    throw new GrantCreateRefusal('GRANT_TERMS_INVALID', 'REASON_TOO_LONG');
  }

  // Every term is written exactly as the signature will cover it, so a row that cannot be written as `hadron-grant-terms-v1`
  // is refused now and never becomes a grant nobody can sign.
  const startsAt = args.startsAt ?? null;
  const expiresAt = args.expiresAt ?? null;
  const maxUses = args.maxUses ?? null;
  if (maxUses !== null && maxUses > MAX_GRANT_USES) throw new GrantCreateRefusal('GRANT_TERMS_INVALID', 'MAX_USES_TOO_LARGE');
  const limit = autoDeleteLimitRefusal(['secret.reveal', 'secret.use'].includes(args.action) && (values as Record<string, unknown>)['auto-delete'] === 'delete', expiresAt, maxUses);
  if (limit) throw new GrantCreateRefusal(limit.code);
  // #6406 (cor:acl:140:02): a described act always has an end date or a count, since nothing but the holder's judgement bounds it.
  if (action.name === DESCRIBED_ACT_ACTION && expiresAt === null && maxUses === null) throw new GrantCreateRefusal('GRANT_TERMS_INVALID', 'DESCRIBED_ACT_NEEDS_LIMIT');
  try {
    grantTermsBytes({ appId, holder, action: action.name, values, startsAt, expiresAt, maxUses, reason: args.reason });
  } catch (e) {
    if (e instanceof GrantTermsError) throw new GrantCreateRefusal(e.reason === 'BAD_VALUES' ? 'GRANT_VALUES_INVALID' : 'GRANT_TERMS_INVALID', e.reason);
    throw e;
  }
  if (startsAt && expiresAt && expiresAt.getTime() <= startsAt.getTime()) throw new GrantCreateRefusal('GRANT_TERMS_INVALID', 'expires must follow starts');
  // #4163 (cor:acl:140:02, V50): an action that limits its uses has its grants written to say so. The grant's own count can only
  // narrow the action's, and it must be stated, so the signed terms show the limit the signer is told of ("once") and the count is
  // spent on the row. A grant outside the bound is refused now and stores nothing.
  if (action.max_uses !== null && (maxUses === null || maxUses > action.max_uses)) {
    throw new GrantCreateRefusal('GRANT_TERMS_INVALID', 'MAX_USES_OUTSIDE_ACTION_LIMIT');
  }

  // #8390: a pending twin is returned FIRST and nothing is written, so a repeated ask at the cap gets its existing grant back and never
  // GRANT_LIMIT_REACHED (#8390).
  if (reuse) {
    const twin = await findPendingTwin(tx, appId, holder, action.name, values);
    if (twin) return { id: twin, existing: true };
  }
  // #8391: the cap, judged LAST, after every other refusal and the twin lookup, immediately before the insert (the first write), so a
  // refused ask writes nothing. An install's ask (an agent requester) is neither counted nor refused.
  if (!agentAsker && (await pendingCapReached(tx, appId, person ?? run!, holder))) throw new GrantCreateRefusal('GRANT_LIMIT_REACHED');

  const id = generateId();
  // (kind app is refused above; kind user only for secret.reveal)
  const userId = holder.kind === 'user' ? holder.id : null;
  const agentId = holder.kind === 'agent' ? holder.id : null;
  const workerId = holder.kind === 'worker' ? holder.id : null;
  const granteeAppId = holder.kind === 'app' ? holder.id : null;
  const asker = person ? { ...person, runId: null, agentId: null as string | null }
    : run ? { userId: null, workerId: null, sessionId: null, runId: run.runId, agentId: null as string | null }
      : { userId: null, workerId: null, sessionId: null, runId: null, agentId: agentAsker!.requestedByAgentId as string | null };
  await tx.$executeRaw`
    INSERT INTO grants (id, app_id, user_id, agent_id, worker_id, grantee_app_id, requested_by_user_id, requested_by_worker_id, requested_by_session_id, requested_by_run_id, requested_by_agent_id,
                        action, action_values, starts_at, expires_at, max_uses, reason, created_at, updated_at)
    VALUES (${id}, ${appId}, ${userId}, ${agentId}, ${workerId}, ${granteeAppId}, ${asker.userId}, ${asker.workerId}, ${asker.sessionId}, ${asker.runId}, ${asker.agentId},
            ${action.name}, ${JSON.stringify(values)}::jsonb, ${startsAt?.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC', ${expiresAt?.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC', ${maxUses}, ${args.reason},
            (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return { id, existing: false };
}

/**
 * #8391 (hrn:node:hadronmemory.com:specs:cor:acl:140:01, :05): whether this App already holds {@link MAX_PENDING_GRANTS_PER_APP} live
 * pending grants, or this requester {@link MAX_PENDING_GRANTS_PER_REQUESTER} of them in this App.
 *
 * PENDING is the one derivation's (`grantStateSql`, cor:acl:140:03): never activated, not withdrawn, revoked or holder-gone, and not past
 * its expiry. So a withdrawal, revocation, signature, expiry or departure frees a slot. Install-written grants (`requested_by_agent_id`)
 * are counted toward neither cap (an install is not a requester's ask).
 *
 * THE REQUESTER is the one the withdraw door matches (resolvers.grantManage.ts, `withdrawGrant`): a
 * worker by its worker id; a person by their user id on a request no worker made; a run-made grant by its HOLDER AGENT, so every run of
 * the agent is one requester and a fresh run per ask cannot start a new count. Counted within this App only.
 *
 * LOCK. The App's cap lock (exclusive advisory, {@link PENDING_GRANT_CAP_LOCK}) is taken here, the LAST lock the create takes, and held
 * to commit; the count then runs in a fresh READ COMMITTED snapshot, so it sees every ask that held the lock before. Two asks at the
 * boundary are serialized and cannot both write. Only counted creates take it: a withdrawal or signature only frees a slot, and an
 * install writes past it.
 *
 * The answer is a yes or no: the counts never leave this function, so no refusal names a number or another requester's grants.
 */
async function pendingCapReached(tx: Prisma.TransactionClient, appId: string, requester: GrantRequester | RunRequester, holder: { kind: GrantHolderKind; id: string }): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PENDING_GRANT_CAP_LOCK}), hashtext(${appId}))`;
  const mine = 'runId' in requester
    // A run asks only for its own agent (judged above), so the holder is the agent whose run-made grants these are.
    ? Prisma.sql`g.requested_by_run_id IS NOT NULL AND g.agent_id = ${holder.id}`
    : requester.workerId !== null
      ? Prisma.sql`g.requested_by_worker_id = ${requester.workerId}`
      : Prisma.sql`g.requested_by_worker_id IS NULL AND g.requested_by_user_id = ${requester.userId}`;
  const [row] = await tx.$queryRaw<Array<{ mine: number; app: number }>>`
    SELECT count(*) FILTER (WHERE ${mine})::int AS mine, count(*)::int AS app
      FROM grants g
     WHERE g.app_id = ${appId} AND g.requested_by_agent_id IS NULL AND g.activated_at IS NULL AND ${grantStateSql('g')} = 'PENDING'`;
  return (row?.mine ?? 0) >= MAX_PENDING_GRANTS_PER_REQUESTER || (row?.app ?? 0) >= MAX_PENDING_GRANTS_PER_APP;
}
