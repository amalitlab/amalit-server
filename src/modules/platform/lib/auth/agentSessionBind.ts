/**
 * #7430 (hrn:node:hadronmemory.com:specs:cor:agt:020:03, the MCP line; Holger's QSE `install` and QTK `own`): who may bind
 * a session to an Agent over MCP, with or without a worker. {@link agentBindGround} is THE gate; every reference form
 * and both binds go through it.
 *
 * A caller may bind to an Agent that is
 *  - INSTALLED in the App the session starts in, by a usable install (installed, licensed and live), where the caller
 *    takes part in that App as the person they are; or
 *  - MANAGED by the caller in their own right (`managesAgentDefinition`: a person-owned Agent's owner, a live OWNER or
 *    ADMIN of an org-owned Agent's organization).
 *
 * It is deliberately NOT the Agent read gate (`requireAgentAccess`, `agent(ref:)`): reading an Agent, a PUBLIC one
 * included, does not allow a bind. The platform ADMIN/OWNER role counts in neither arm, because a bind returns the Agent's
 * instructions, which that role does not read (cor:dmo:050:13, #6715): participation is judged without it, as
 * `readAgentServedBootPrompt` judges it.
 *
 * Every refusal is the `AgentNotFoundError` an Agent that does not exist gets, so no answer tells which Agents exist.
 */
import { GraphQLError } from 'graphql';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { withoutPlatformRole } from '../../../auth/lib/auth/platformRole.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { AgentNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { escapePrismaLikePattern } from '../../../../shared/integrations/db/likePattern.js';
import { refHasUnstorableChars, refNamesNothing } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { isId } from '../../../../shared/lib/entityRef/shape.js';
import { collapseLineBreaks } from '../../../../shared/lib/collapseLineBreaks.js';
import { safeEntityUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { resolveAgentRef } from '../entityRef/agentRef.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';
import { listAppInstallations } from '../appInstallations.js';
import { managesAgentDefinition } from './appManagement.js';
import { mayReadAsAppParticipant } from './appParticipantRead.js';
import { personalOrgAgentServeAllowed } from './personalOrgAgentInstall.js';

/** Which arm admitted the bind. `install` wins when both hold: the App's install decides which boot prompt is served. */
export type AgentBindGround = 'install' | 'manager';

/** Why the caller may bind a session of `appId` (null: a session in no App) to this Agent, or null when they may not. */
export async function agentBindGround(ctx: ContextBase, agentId: string, appId: string | null): Promise<AgentBindGround | null> {
  // An impersonated session acts as nobody of its own, and a run is not a person starting a chat.
  if (ctx.impersonation || isRunPrincipal(ctx)) return null;
  const agent = await ctx.db.agent.findFirst({
    where: { id: agentId, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!agent) return null;
  if (appId !== null && await hasUsableInstall(ctx, agent.id, appId)) return 'install';
  return await managesAgentDefinition(ctx, agent) ? 'manager' : null;
}

async function hasUsableInstall(ctx: ContextBase, agentId: string, appId: string): Promise<boolean> {
  const app = await ctx.db.app.findUnique({
    where: { id: appId },
    select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
  });
  if (!app || app.deletedAt || app.uninstalledAt) return false;
  if (!(await mayReadAsAppParticipant(withoutPlatformRole(ctx), app))) return false;
  if (!(await isAgentInstalledAndLicensed(ctx.db, appId, agentId))) return false;
  // #3653: on a personal App's install of an organization's Agent the reader must be a current member too, or the text
  // the bind returns would reach someone every other prompt read masks it from.
  return personalOrgAgentServeAllowed(ctx.db, app, agentId, ctx.userId);
}

/** {@link agentBindGround}, refusing as an Agent that does not exist. `ref` is what the caller named. */
export async function requireAgentBindable(ctx: ContextBase, agentId: string, appId: string | null, ref: string): Promise<AgentBindGround> {
  const ground = await agentBindGround(ctx, agentId, appId);
  if (!ground) throw new AgentNotFoundError(ref);
  return ground;
}

/**
 * Resolve the Agent a session start names, by id, URN, name or role, to an Agent the caller may bind to.
 *
 * The form is told by SHAPE, never by trying each in turn. An id or a URN names one Agent, which the gate then judges; a
 * ref that names nothing, however it fails to, answers as a refused one. A name or a role is looked up ONLY among the
 * Agents the caller may bind to, so neither "not found" nor "ambiguous" says anything about any other Agent.
 */
export async function resolveBindableAgentRef(ctx: Context, ref: string, appId: string | null): Promise<string> {
  if (refHasUnstorableChars(ref)) throw new AgentNotFoundError(ref);
  if (isId(ref) || ref.includes(':')) {
    let id: string;
    try {
      ({ id } = await resolveAgentRef(ctx.db, ref));
    } catch (e) {
      // Narrow: a database fault propagates. An ambiguous old address is concealed too: it would say two Agents hold it.
      if (refNamesNothing(e, { ambiguousNamesNothing: true })) throw new AgentNotFoundError(ref);
      throw e;
    }
    await requireAgentBindable(ctx, id, appId, ref);
    return id;
  }

  const matches: Array<{ id: string; name: string; urn: string }> = [];
  for (const candidate of await candidatesByLabel(ctx, ref, appId)) {
    if (await agentBindGround(ctx, candidate.id, appId)) matches.push(candidate);
  }
  if (matches.length === 0) throw new AgentNotFoundError(ref);
  if (matches.length > 1) {
    const lines = matches.map((m) => `- ${collapseLineBreaks(m.name)}: ${safeEntityUrnV2('agent', m.urn)}`);
    throw new GraphQLError(`More than one Agent you may bind to has that name or role. Name one by its URN:\n${lines.join('\n')}`, {
      extensions: { code: 'AGENT_REF_AMBIGUOUS', candidates: matches.map((m) => ({ id: m.id, name: m.name, urn: safeEntityUrnV2('agent', m.urn) })) },
    });
  }
  return matches[0].id;
}

/** The Agents called `label` (name or role, ignoring case) that the session's App installs or the caller may manage. The gate still judges each. */
async function candidatesByLabel(ctx: Context, label: string, appId: string | null) {
  const [installs, adminOf] = await Promise.all([
    appId !== null ? listAppInstallations(ctx.db, appId) : [],
    ctx.userId
      ? ctx.db.orgMember.findMany({
          where: { userId: ctx.userId, role: { in: ['ADMIN', 'OWNER'] }, ...LIVE_ORG_MEMBERSHIP },
          select: { organizationId: true },
        })
      : [],
  ]);
  // Case-insensitive `equals` is an ILIKE. Unescaped, `_` and `%` match other names, and a trailing backslash is a database
  // fault only where a row starts with the text before it, which may be an Agent the caller cannot see (PostgreSQL may
  // compare it before it applies the scope below): the fault would say that Agent exists.
  const literal = { equals: escapePrismaLikePattern(label), mode: 'insensitive' as const };
  const rows = await ctx.db.agent.findMany({
    where: {
      deletedAt: null,
      AND: [
        { OR: [{ name: literal }, { personaRole: literal }] },
        { OR: [
          { id: { in: installs.map((i) => i.agentId) } },
          { organizationId: { in: adminOf.map((m) => m.organizationId) } },
          ...(ctx.userId ? [{ ownerUserId: ctx.userId }] : []),
        ] },
      ],
    },
    select: { id: true, name: true, urn: true, personaRole: true },
    orderBy: { urn: 'asc' },
  });
  // The text itself decides, so a pattern character can never widen a match.
  const wanted = label.toLowerCase();
  return rows.filter((r) => r.name.toLowerCase() === wanted || r.personaRole?.toLowerCase() === wanted);
}
