/**
 * #3690 PR 2 (Grants S2a create): `createGrant`, the one grant writer on GraphQL. A BOUND WORKER SESSION in its own App may
 * call it, for itself or its role agent (src/lib/grants/create.ts holds the rule); and (#3711, S2b) a PERSON who manages the App
 * may, naming it by `appRef`, for any worker of it or an agent installed and licensed in it, recorded as that person; a new row is born pending (a repeat of a pending ask
 * returns that grant, and once it has ended the same ask is a new one). The caller gate is
 * the one grant read gate (`resolveGrantReader`: a worker session driven by a person, not an App key, a run or an impersonated
 * session), re-run inside the transaction under the App, person and (for an agent holder) agent anchors. MCP: the person-manager arm
 * only (`amalit_create_grant`, ruling 0255 item 21); a worker never creates over MCP. Behind PASSKEY_SIGNING_ENABLED with the rest of signing: no grant can be
 * created where it could not be signed (deploymentSchema's removal set).
 */
import { GraphQLError } from 'graphql';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { isMemoryReadableCached, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { resolveGrantPerson, resolveGrantReader } from './resolvers.grant.js';
import { lockCallerSession } from './resolvers.instruction.js';
import { manageRefusal, resolveGrantManager, sessionOpen } from './resolvers.grantManage.js';
import { GrantManageRefusal } from '../../../lib/grants/manage.js';
import { getGrantForManager } from '../../../lib/grants/read.js';
import { lockAppManagerMemberships, managesApp } from '../../../lib/auth/appManagement.js';
import { askPendingGrant, GrantCreateRefusal, GrantRunGone } from '../../../lib/grants/create.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { getGrantForWorker } from '../../../lib/grants/read.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';

interface CreateGrantInput {
  appRef?: string | null;
  action: string;
  values: unknown;
  holderKind: 'USER' | 'AGENT' | 'WORKER' | 'APP';
  holderRef: string;
  startsAt?: Date | string | null;
  expiresAt?: Date | string | null;
  maxUses?: number | null;
  reason: string;
}

function refusal(error: GrantCreateRefusal): GraphQLError {
  return new GraphQLError(error.message, { extensions: { code: error.code } });
}

const notWorker = () => refusal(new GrantCreateRefusal('GRANT_REQUESTER_NOT_WORKER'));

function asDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw refusal(new GrantCreateRefusal('GRANT_TERMS_INVALID', 'time'));
  return d;
}

export const grantCreateMutations = {
  createGrant: async (_: unknown, { input }: { input: CreateGrantInput }, ctx: Context) => {
    const reader = await resolveGrantReader(ctx);
    if (!reader) return createAsManager(ctx, input);
    if (!ctx.userId) throw notWorker();
    // A worker session creates in its OWN App: an appRef naming another is refused as the worker gate refuses everything else.
    if (input.appRef) {
      // #3914 / cor:api:140:01: normalize and follow published aliases through the shared resolver.
      // Scope the lookup to the caller's App so foreign alias history cannot disclose ambiguity.
      let named: { id: string };
      try {
        named = await resolveAppRef(ctx.db, input.appRef, { scope: { id: reader.appId } });
      } catch (error) {
        if (isAppRefResolutionFailure(error)) throw notWorker();
        throw error; // An operational lookup fault is not an absent or unauthorized App.
      }
      if (named.id !== reader.appId) throw notWorker();
    }
    const userId = ctx.userId;
    const kind = input.holderKind.toLowerCase() as 'user' | 'agent' | 'worker' | 'app';
    const startsAt = asDate(input.startsAt);
    const expiresAt = asDate(input.expiresAt);
    // An agent holder takes the agent's own anchor, before the worker row (agent before worker, as every departure door does).
    // Only the caller's OWN role agent is anchored: any other id falls through to the one GRANT_HOLDER_NOT_ALLOWED answer, so the
    // refusal cannot tell an agent that exists from one that does not.
    const self = await ctx.db.worker.findUnique({ where: { id: reader.workerId }, select: { agentId: true } });
    const anchors: AuthorityAnchor[] = [{ kind: 'app', id: reader.appId }, ...(kind === 'agent' && self?.agentId === input.holderRef ? [{ kind: 'agent' as const, id: input.holderRef }] : [])];
    try {
      return await withAuthorizedTx(
        ctx, anchors,
        async (txCtx, tx) => {
          // #8379: the caller's session row is fenced through commit before the judgement, as revokeGrant and withdrawGrant do, so a session
          // end cannot commit between it and the insert; one that has already ended is refused as every other worker-gate refusal is.
          // The worker row is taken FIRST, shared, as the session-superseding bind and withdrawGrant order them (worker, then session): the
          // reverse order deadlocks with that bind. A session superseded inside this window is refused as GRANT_REQUESTER_NOT_WORKER;
          // SESSION_SUPERSEDED is the answer for one already ended when the request binds.
          await tx.$queryRaw`SELECT id FROM workers WHERE id = ${reader.workerId} FOR SHARE`;
          await lockCallerSession(tx, ctx.sessionId);
          if (!(await sessionOpen(tx, ctx.sessionId))) throw notWorker();
          const again = await resolveGrantReader(txCtx);
          if (!again || again.appId !== reader.appId || again.workerId !== reader.workerId) throw notWorker();
        },
        async (tx, txCtx) => {
          const { id } = await askPendingGrant(tx, {
            canReadMemory: (memoryId) => isMemoryReadableCached(txCtx, memoryId),
            appId: reader.appId,
            requester: { userId, workerId: reader.workerId, sessionId: ctx.sessionId ?? null },
            holder: { kind, id: input.holderRef },
            heldAgentAnchor: anchors.find((a) => a.kind === 'agent')?.id ?? null,
            action: input.action, values: input.values, startsAt, expiresAt, maxUses: input.maxUses ?? null, reason: input.reason,
          });
          const view = await getGrantForWorker(tx, reader, id);
          if (!view) throw notWorker();
          return view;
        },
      );
    } catch (error) {
      if (error instanceof GrantCreateRefusal) throw refusal(error);
      if (error instanceof GraphQLError && error.extensions?.code === 'FORBIDDEN') throw notWorker();
      if (error instanceof Error && error.message === 'Forbidden') throw notWorker();
      throw error;
    }
  },
};

/**
 * #3711: a PERSON who manages the App creates a PENDING grant in it, recorded as that person (no worker, no session). Anything else
 * (not a person, no App named, an App they do not manage, an unknown App) is the one GRANT_NOT_MANAGER answer. The agent holder is
 * anchored under its own authority anchor (agent after the App, as every door orders them) only when it is installed and licensed in
 * the App; any other id falls through to the one GRANT_HOLDER_NOT_ALLOWED refusal inside the transaction. The manager predicate is re-judged under the locks.
 */
async function createAsManager(ctx: Context, input: CreateGrantInput) {
  // No App named: this is the worker door's caller (a person with no bound worker session, a retired worker, a bad session) and it keeps
  // its #3690 answer; only a call that names an App is judged as a manager's.
  if (!input.appRef) throw notWorker();
  const manager = await resolveGrantManager(ctx, input.appRef, { refuseAmbiguity: true });
  if (!manager) throw notManager();
  const { userId, app } = manager;
  const kind = input.holderKind.toLowerCase() as 'user' | 'agent' | 'worker' | 'app';
  const startsAt = asDate(input.startsAt);
  const expiresAt = asDate(input.expiresAt);
  // #8380 (cor:acl:140:05, :06; cor:api:140:02): anchor the named agent only if this App may name it, installed and licensed here, by the
  // core's own holder rule. A foreign tenant's agent is never locked, and it, a deleted agent and an unknown id all take no anchor and
  // fall through to the one holder refusal (Beckett D2 on 294693a9: a manager must get that, not the anchor's refusal). The core judges
  // the install again under the locks.
  const agentAnchor = kind === 'agent' && typeof input.holderRef === 'string' && (await isAgentInstalledAndLicensed(ctx.db, app.id, input.holderRef)) ? input.holderRef : null;
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ...(agentAnchor ? [{ kind: 'agent' as const, id: agentAnchor }] : []),
  ];
  try {
    return await withAuthorizedTx(
      ctx, anchors,
      async (txCtx) => {
        if ((await resolveGrantPerson(txCtx)) !== userId) throw notManager();
        const fresh = await txCtx.db.app.findUnique({ where: { id: app.id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
        if (!fresh || fresh.deletedAt || !(await managesApp(txCtx, fresh, 'grant-give'))) throw notManager();
      },
      async (tx, txCtx) => {
        const { id } = await askPendingGrant(tx, {
          canReadMemory: (memoryId) => isMemoryReadableCached(txCtx, memoryId),
          appId: app.id,
          requester: { userId, workerId: null, sessionId: null },
          holder: { kind, id: input.holderRef },
          heldAgentAnchor: agentAnchor,
          action: input.action, values: input.values, startsAt, expiresAt, maxUses: input.maxUses ?? null, reason: input.reason,
        });
        const view = await getGrantForManager(tx, app.id, id, true, await managesApp(txCtx, app, 'content'));
        if (!view) throw notManager();
        return view;
      },
      { afterLock: (tx) => lockAppManagerMemberships(tx, userId, app) },
    );
  } catch (error) {
    if (error instanceof GrantCreateRefusal) throw refusal(error);
    if (error instanceof GraphQLError && error.extensions?.code === 'FORBIDDEN') throw notManager();
    if (error instanceof GrantManageRefusal) throw manageRefusal(error);
    if (error instanceof Error && error.message === 'Forbidden') throw notManager();
    throw error;
  }
}

const notManager = () => manageRefusal(new GrantManageRefusal('GRANT_NOT_MANAGER'));

export interface RunGrantInput {
  action: string;
  values: unknown;
  reason: string;
  startsAt?: Date | string | null;
  expiresAt?: Date | string | null;
  maxUses?: number | null;
}

/**
 * #3753 (Grants S2c; cor:acl:140:05 S5, ruling 0255 item 21): a headless run names its agent and asks for a PENDING grant held by that
 * agent in the run's own App. The run tool's one door onto the shared create core; never the GraphQL `createGrant`, which refuses a run
 * principal on every arm (a run carries its on-behalf-of person, who may manage the App, and the person's calls stay the person's, S9).
 *
 * The holder and the App come from the run row, never from input. The principal must be THIS run's; every way it is not, an App or run
 * that is gone, an agentless run, or a run that finished, is the one concealing APP_NOT_FOUND (the createRootTaskForRun answer). An agent
 * that is deleted, uninstalled or unlicensed is the holder refusal, so it reads like naming any holder the run may not have. The agent
 * is anchored with the App, its org and owner; the core then locks the run row FOR SHARE and judges it, and the install, before the insert.
 */
export async function createGrantForRun(principal: Context, run: { id: string; appId: string; agentId: string | null }, input: RunGrantInput): Promise<{ id: string }> {
  const gone = () => new GraphQLError('App not found.', { extensions: { code: 'APP_NOT_FOUND' } });
  if (!isRunPrincipal(principal) || principal.appId !== run.appId || principal.clientId !== `run:${run.id}`) throw gone();
  const agentId = run.agentId;
  if (!agentId) throw gone();
  const startsAt = asDate(input.startsAt);
  const expiresAt = asDate(input.expiresAt);
  const app = await principal.db.app.findUnique({ where: { id: run.appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
  if (!app || app.deletedAt) throw gone();
  const holderGone = () => refusal(new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED'));
  if (!(await principal.db.agent.findFirst({ where: { id: agentId, deletedAt: null }, select: { id: true } }))) throw holderGone();
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    { kind: 'agent', id: agentId },
  ];
  try {
    const id = await withAuthorizedTx(
      principal, anchors,
      async () => { /* the run itself is judged by the core under these locks */ },
      async (tx, txCtx) => (await askPendingGrant(tx, {
        canReadMemory: (memoryId) => isMemoryReadableCached(txCtx, memoryId),
        appId: app.id,
        requester: { runId: run.id, agentId },
        holder: { kind: 'agent', id: agentId },
        heldAgentAnchor: agentId,
        action: input.action, values: input.values, startsAt, expiresAt, maxUses: input.maxUses ?? null, reason: input.reason,
      })).id,
    );
    return { id };
  } catch (error) {
    if (error instanceof GrantCreateRefusal) throw refusal(error);
    if (error instanceof GrantRunGone) throw gone();
    if ((error instanceof GraphQLError && error.extensions?.code === 'FORBIDDEN') || (error instanceof Error && error.message === 'Forbidden')) {
      // An anchor refused under the lock: the agent was deleted first (the holder refusal), or the App, org or owner went (concealed).
      // Re-read each anchor: a Forbidden while every anchor is still live is NOT an anchor refusal and propagates unchanged.
      const agent = await principal.db.agent.findFirst({ where: { id: agentId, deletedAt: null }, select: { id: true } });
      if (!agent) throw holderGone();
      const liveApp = await principal.db.app.findFirst({ where: { id: app.id, deletedAt: null }, select: { id: true } });
      const liveOrg = !app.organizationId || (await principal.db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } }));
      const liveOwner = !app.ownerUserId || (await principal.db.user.findFirst({ where: { id: app.ownerUserId, deletedAt: null }, select: { id: true } }));
      if (!liveApp || !liveOrg || !liveOwner) throw gone();
    }
    throw error;
  }
}
