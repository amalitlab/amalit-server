/**
 * #7430 (hrn:node:hadronmemory.com:specs:cor:agt:020:03, :040:10): the boot prompt a session bound to an Agent with no worker is given.
 *
 * The one serve resolver every bind, chat and run uses decides it, with its typed refusals, so an agent-only bind is
 * refused exactly where a worker bind would be. The install's prompt (then the Agent's) is served when the App's install
 * admitted the bind; an Agent the caller manages that this App does not install serves its own.
 *
 * Self-guarding: it judges {@link requireAgentBindable} itself, so no caller can read a prompt through it that a bind
 * would refuse. It records no ServedPrompt: that table's rows name a worker for every bind (chk_served_prompts_shape).
 */
import type { ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireAgentBindable } from '../auth/agentSessionBind.js';
import { applyPlatformVariables } from '../personaDescription.js';
import { clientReportedChatModel } from './chatModel.js';
import { resolveServedBootPrompt } from './serve.js';
import { noWorkerVariables } from './variables.js';

export async function readAgentBindBriefing(
  ctx: ContextBase,
  bind: { agentId: string; appId: string | null; llmModel: string | null; ref: string },
): Promise<{ agent: { name: string; urn: string }; text: string }> {
  const llmModel = clientReportedChatModel(bind.llmModel);
  const ground = await requireAgentBindable(ctx, bind.agentId, bind.appId, bind.ref);
  const agent = await ctx.db.agent.findUniqueOrThrow({
    where: { id: bind.agentId },
    select: { id: true, name: true, urn: true, personaRole: true },
  });
  const served = await resolveServedBootPrompt(ctx.db, {
    surface: 'bind', appId: ground === 'install' ? bind.appId : null, agent: { id: agent.id, name: agent.name }, workerId: null,
  });
  return { agent: { name: agent.name, urn: agent.urn }, text: applyPlatformVariables(served.content, noWorkerVariables(agent, llmModel)) };
}
