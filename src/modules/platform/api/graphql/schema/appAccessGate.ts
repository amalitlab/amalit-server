// The App access gate (hadron-server#6881, slice 17 of #6864): who acts in an App, whether they may read or manage it, and
// the refusals those answers share. Moved out of proj's task resolver byte-identically: the same checks in the same order,
// the same errors, no new reading. The task-level gates and the write transaction (`inTaskWriteTx`, which takes the team's
// stop fence and the task graph lock) stay in `proj/api/graphql/schema/resolvers.agentTask.ts`, which re-exports these
// names so its own callers keep their imports. Spec: cor:api:140:03 (who may read an Agent or App, the concealed
// not-found answer), cor:agt:050:21, cor:acl:010:01.

import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { type Context, type ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import type { ActAdmission, ActInstruction } from '../../../../core/lib/auth/actInstruction.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { isAppParticipant } from '../../../lib/auth/appParticipantRead.js';
import { managesApp, type AppManagerAct } from '../../../lib/auth/appManagement.js';
import { runMayReadTeam } from '../../../lib/auth/runTeamRead.js';
import { mayStillDriveWorkerApp } from '../../../lib/ownWorkerSessions.js';
import { appKeyCaller, refuseSessionBound } from '../../../lib/appKeyScopes/scopes.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { appendManagerInstructionEvent, type ManagerAct, type ManagerActSubject } from '../../../lib/agentTasks/events.js';
import { lockCallerSession, readActInstruction, requireInstructedActKeepingRuns } from './resolvers.instruction.js';
import { requireTransaction } from '../../../../../shared/integrations/db/dbClient.js';

// ── Errors ────────────────────────────────────────────────────────────────

export function taskError(code: string, message: string, ext: Record<string, unknown> = {}): GraphQLError {
  return new GraphQLError(message, { extensions: { code, ...ext } });
}

export const forbidden = (message = 'You are not a participant of this App.'): GraphQLError =>
  taskError('FORBIDDEN', message);

export const APP_SELECT = {
  id: true, name: true, urn: true, organizationId: true, ownerUserId: true,
  uninstalledAt: true, deletedAt: true,
} as const;
export type TaskApp = Prisma.AppGetPayload<{ select: typeof APP_SELECT }>;

/**
 * #3323 (S4a of #2483, hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the instruction a wired door was called with,
 * and what the App-manager arm made of it in the current attempt. `admitted` is set only when #3307's check admitted
 * the caller's held worker on its holder's right; the door records that act, after every refusal.
 */
export type ManagerInstruction = { claim: ActInstruction; admitted: Extract<ActAdmission, { kind: 'instructed-worker' }> | null };

/**
 * Who is acting on a task: a worker through its session, or a person as themselves. `instructed` is attached only by
 * a door wired for #3323 ({@link withInstruction}); every other caller resolves an actor without one.
 */
export type TaskActor =
  | { kind: 'worker'; workerId: string; agentId: string | null; userId: string | null; instructed?: ManagerInstruction }
  | { kind: 'user'; userId: string; instructed?: ManagerInstruction };

/** #3323: the actor a wired door acts as, carrying the instruction it was called with (none: the actor unchanged). */
export function withInstruction<A extends TaskActor>(actor: A, claim: ActInstruction | null | undefined): A {
  return claim == null ? actor : { ...actor, instructed: { claim, admitted: null } };
}

/**
 * #3323: one ids-only `app.manager-act` record for an act the instructed App-manager arm admitted (cor:agt:050:11).
 * Called by the door in the act's own transaction, after every refusal and only when the act changed something; a
 * person, and a worker admitted on another arm (owner, reportsTo, assignee, itself, the alarm chain), record nothing.
 */
export async function recordInstructedManagerAct(
  tx: Prisma.TransactionClient, appId: string, actor: TaskActor, act: ManagerAct,
  subject: ManagerActSubject = {},
): Promise<void> {
  const admission = actor.instructed?.admitted;
  if (admission) await appendManagerInstructionEvent(tx, { appId, admission, act, subject });
}

// ── The access gate ───────────────────────────────────────────────────────

/**
 * The actor for this request in `app`, or null when the caller is not a
 * participant. ONE computation for every read and write surface, built on the
 * shared participation predicate rather than a per-resolver gate.
 */
export async function resolveTaskActor(ctx: ContextBase, app: TaskApp): Promise<TaskActor | null> {
  if (app.deletedAt) return null;
  const bound = currentActor();
  if (bound.workerId) {
    // INTERIM until cor:agt:050:21 is ruled (Rook P2-1): no App key acts as a
    // worker, even through a validated session of its own App.
    if (!ctx.userId) return null;
    const worker = await ctx.db.worker.findUnique({
      where: { id: bound.workerId },
      select: { appId: true, retiredAt: true },
    });
    if (!worker || worker.appId !== app.id || worker.retiredAt) return null;
    // The credential must STILL be able to drive this App's workers (Rook P1-2).
    if (!(await mayStillDriveWorkerApp(ctx, app.id))) return null;
    return { kind: 'worker', workerId: bound.workerId, agentId: bound.agentId, userId: ctx.userId };
  }
  if (!ctx.userId) return null;
  if (!(await isAppParticipant(ctx, app))) return null;
  return { kind: 'user', userId: ctx.userId };
}

/**
 * The write-side preconditions every task mutation shares, after the actor resolved. `allowUninstalled` (#4167,
 * hrn:node:hadronmemory.com:specs:cor:acl:140:05, Holger 2026-11-14) is ONLY the revoke door: whoever manages the
 * App may end its grants also while the App is uninstalled (not deleted), so that door names the exception —
 * impersonation and a refused binding still refuse, and every other caller keeps the uninstalled refusal.
 */
export function requireWritable(ctx: ContextBase, app: TaskApp, options: { allowUninstalled?: boolean } = {}): void {
  if (ctx.impersonation) throw forbidden('Impersonation sessions are read-only.');
  if (ctx.sessionBindingRefused) {
    throw taskError(
      'SESSION_NOT_BOUND',
      'The session this request names is not one of your open sessions (it may have ended). ' +
        'Nothing was written. Bind a live session, or send no session to act as yourself.',
    );
  }
  if (app.uninstalledAt && !options.allowUninstalled) throw taskError('APP_UNINSTALLED', 'This App is uninstalled; its tasks are read-only.');
}

export async function loadApp(ctx: ContextBase, appId: string): Promise<TaskApp | null> {
  return ctx.db.app.findUnique({ where: { id: appId }, select: APP_SELECT });
}

// #5168: the refusal never relays the caller's ref (it is their own text, possibly a pasted secret).
export const appNotFound = (_appRef: string): GraphQLError => taskError('APP_NOT_FOUND', 'App not found.');

/**
 * Resolve an App ref the caller participates in. An App that does not exist
 * and one the caller may not read answer the SAME refusal (Rook P3-1).
 */
export async function resolveParticipatedApp(ctx: ContextBase, appRef: string): Promise<{ app: TaskApp; actor: TaskActor }> {
  let appId: string;
  try {
    ({ id: appId } = await resolveAppRef(ctx.db, appRef));
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw appNotFound(appRef);
    throw e;
  }
  const app = await loadApp(ctx, appId);
  if (!app) throw appNotFound(appRef);
  const actor = await resolveTaskActor(ctx, app);
  if (!actor) throw appNotFound(appRef);
  return { app, actor };
}

/**
 * cor:agt:050:21 (#1755): a pure App key reads the tasks and events of its OWN
 * App, and nothing else. READ-ONLY by construction: it yields no `TaskActor`,
 * so every write path (which needs one) still refuses it, and it never acts as a
 * worker. A foreign, deleted or revoked-key App answers like a missing one; only
 * then is a session refused, so a key learns nothing about an App not its own.
 * Judged on `ctx.db`, which for a key's read is the read's own transaction.
 */
export async function keyMayReadApp(ctx: ContextBase, app: TaskApp): Promise<boolean> {
  const key = appKeyCaller(ctx);
  if (!key || app.deletedAt || app.id !== key.appId) return false;
  const live = await ctx.db.appKey.findFirst({
    where: { id: key.appKeyId, appId: app.id, revokedAt: null },
    select: { id: true },
  });
  if (!live) return false;
  if (app.organizationId) {
    const org = await ctx.db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } });
    if (!org) return false;
  }
  // A key never narrows or widens its read through a session (Holger #8097).
  refuseSessionBound(ctx);
  if (currentActor().workerId) {
    throw taskError('APP_KEY_SESSION_BOUND', 'An App key does not act as a worker. Send no session.');
  }
  return true;
}

/**
 * #1708 — may this caller read the App's tasks and events (cor:agt:050:21)? The arms of `withReadableApp`,
 * as a boolean: a participant (a person, or a worker session whose credential may still drive the App), or
 * the App's own live key. App-wide: whoever reads one of the App's tasks reads them all.
 */
export async function mayReadAppTasks(ctx: ContextBase, appId: string): Promise<boolean> {
  const app = await loadApp(ctx, appId);
  if (!app || app.deletedAt) return false;
  if (isRunPrincipal(ctx) && !ctx.userId) return runMayReadTeam(ctx, app);
  if (appKeyCaller(ctx)) return keyMayReadApp(ctx, app);
  return (await resolveTaskActor(ctx, app)) !== null;
}

/** The App-manager arm's own refusal inside #3307's check; the door answers with its own refusal. */
class ManagerArmRefused extends Error {}

/**
 * Whoever manages the App — cor:acl:010:01 as Holger ruled it on 2026-10-10 (`managesApp`, #1731). Called with the
 * transaction context, so it reads committed state under the write's anchors, with platform roles re-read.
 *
 * #3323 (S4a of #2483, hrn:node:hadronmemory.com:specs:cor:dmo:050:12): a worker's session acts with its holder's
 * manager right ONLY when the door passes the instruction it was called with (`instructed`, an explicit input). With
 * none, a worker actor is refused exactly as before: every caller not wired for S4a (the grant and key-scope doors,
 * the stop-signal, ticker, settings, host and wake doors until #3321) passes none, so widening this helper widens no
 * door no slice has re-read. With one, #3307's shared check decides on the live transaction (the caller's session row
 * fenced first): the request user holds the worker, the session is hand-started in this App, the claim is valid, and
 * `managesApp` holds for that holder. An admitted worker is noted in `instructed.admitted` for the door's record.
 * A person with an instruction is judged by the same check (a present claim is validated), and records nothing.
 * `act` is `managesApp`'s (#1734): it decides only a platform admin's reach into a user-owned App.
 */
export async function actorManagesApp(ctx: ContextBase, app: TaskApp, actor: TaskActor, act: AppManagerAct, instructed?: ManagerInstruction): Promise<boolean> {
  if (ctx.impersonation) return false;
  if (!instructed) return actor.kind === 'user' && managesApp(ctx, app, act);
  return admitOnHolderRight(ctx, app, actor, instructed, () => managesApp(ctx, app, act));
}

/**
 * #3321: the manager arm of a door whose own arms need no instruction (the ticker's owner, the worker itself, a grant).
 * Those decide first for a worker, so a worker admitted on its own arm spends no instruction and writes no record
 * (acceptance 5). A person is asked as before: whether they manage decides which authority a door reports.
 */
export async function managerArmAfterOwn(ctx: ContextBase, app: TaskApp, actor: TaskActor, ownArm: () => boolean): Promise<boolean> {
  if (actor.kind === 'worker' && ownArm()) return false;
  return actorManagesApp(ctx, app, actor, 'manage', actor.instructed);
}

/**
 * #3307's check for one right of the holder: `holderRight` is judged on the holder, never on a worker grant. Sets
 * `instructed.admitted` only for the same worker the door is acting as.
 */
export async function admitOnHolderRight(
  ctx: ContextBase, app: TaskApp, actor: TaskActor, instructed: ManagerInstruction, holderRight: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (ctx.impersonation) return false;
  await lockCallerSession(requireTransaction(ctx.db), ctx.sessionId);
  let admission: ActAdmission;
  try {
    admission = await requireInstructedActKeepingRuns(
      ctx, app.id, instructed.claim, async () => holderRight(), readActInstruction, () => new ManagerArmRefused(),
    );
  } catch (e) {
    if (e instanceof ManagerArmRefused) return false;
    throw e;
  }
  if (actor.kind === 'user') return admission.kind === 'person';
  if (admission.kind !== 'instructed-worker' || admission.workerId !== actor.workerId) return false;
  instructed.admitted = admission;
  return true;
}
