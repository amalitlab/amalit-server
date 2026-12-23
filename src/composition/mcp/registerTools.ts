/**
 * #46 seam B — the chat register tools (spec 049 Phase 5): list, add and remove a register entry. Moved out of
 * `createMcpServerInstance` with no change of behavior. Thin over the SAME resolvers GraphQL serves
 * (`resolvers.register.ts`).
 *
 * All three tools are disabled in the MCP team cut (#3082), so they register through `off`, which registers nothing:
 * the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(` (see src/shared/mcp/disabledTools.ts).
 * `scopeCtx` and `scopeErrorResult` stay defined in `createMcpServerInstance` (the scope and channel tools share them),
 * so they arrive through `deps`.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds as gqlAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { normalizeUrnForLookup } from '../../shared/lib/urn.js';
import { composeWorkerUrn } from '../../shared/lib/entityRef/workerUrn.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { refusalResult } from '../../modules/core/mcp/toolError.js';
import { SHAPE_HADRON_REGISTER_LIST, SHAPE_HADRON_REGISTER_ADD, SHAPE_HADRON_REGISTER_REMOVE } from '../../modules/team/mcp/teamToolShapes.js';

export function registerChatRegisterTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    scopeCtx: () => Context;
    scopeErrorResult: (e: unknown) => ReturnType<typeof refusalResult>;
  },
): void {
  const { auth, scopeCtx, scopeErrorResult } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  /**
   * Register rows as lines: owner · channel · attendee · role. The Channel's
   * name and address are shown only when the caller may read its host memory
   * — the same gate `RegisterEntry.channel` applies (Codex P1 on PR #1166: an
   * owner-side reader gets the row, never a foreign Channel's details).
   * Attendees are batch-loaded, one query per kind (Copilot).
   */
  const renderRegisterRows = async (
    ctx: Context,
    rows: Array<{ id: string; organizationId: string | null; appId: string | null; channelId: string; attendeeWorkerId: string | null; attendeeAgentId: string | null; role: string; mentionOnly: boolean; installDefault: boolean; description: string | null }>,
  ) => {
    const accessible = await gqlAccessibleMemoryIds(ctx);
    const channels = new Map(
      (await ctx.db.channel.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.channelId))] } }, select: { id: true, name: true, loc: true, memoryId: true } })).map((c) => [c.id, c]),
    );
    const workerIds = [...new Set(rows.map((r) => r.attendeeWorkerId).filter((x): x is string => !!x))];
    const agentIds = [...new Set(rows.map((r) => r.attendeeAgentId).filter((x): x is string => !!x))];
    const workers = new Map(
      (workerIds.length
        ? await ctx.db.worker.findMany({ where: { id: { in: workerIds } }, select: { id: true, slug: true, app: { select: { urn: true } } } })
        : []
      ).map((w) => [w.id, w]),
    );
    const agents = new Map(
      (agentIds.length ? await ctx.db.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, urn: true } }) : []).map((a) => [a.id, a]),
    );
    const attendeeOf = (r: { attendeeWorkerId: string | null; attendeeAgentId: string | null }) => {
      if (r.attendeeWorkerId) {
        const w = workers.get(r.attendeeWorkerId);
        try {
          return w ? composeWorkerUrn(normalizeUrnForLookup(w.app.urn), w.slug) : r.attendeeWorkerId;
        } catch {
          return r.attendeeWorkerId;
        }
      }
      if (r.attendeeAgentId) return agents.get(r.attendeeAgentId)?.urn ?? r.attendeeAgentId;
      return 'every attendee';
    };
    return rows.map((r) => {
      const ch = channels.get(r.channelId);
      const readable = !!ch && accessible.includes(ch.memoryId);
      const channel = readable ? `${ch!.name} (${ch!.loc})` : `channel ${r.channelId} (host memory not readable to you)`;
      return `- ${channel} ← ${attendeeOf(r)} — ${r.role}${r.mentionOnly ? ', mention-only' : ''}${r.installDefault ? ', install default' : ''}\n  owner: ${r.appId ? `App ${r.appId}` : `organization ${r.organizationId}`} · id ${r.id}${r.description ? `\n  ${r.description}` : ''}`;
    });
  };

  off(
    'amalit_register_list',
    'List the chat REGISTER (spec 049): which attendee (a Worker, or an Agent in an App — or everyone in the owner\'s context) takes part in which Channel, as declared by the App or its organization. Intent, never permission: what an attendee may actually read or post is the Channel\'s host memory\'s decision. Default: the active App\'s rows. Every install carries a materialised default row for the App\'s `team` Channel.',
    SHAPE_HADRON_REGISTER_LIST,
    async ({ owner, channel, attendee, limit, offset }) => {
      if (!auth.userId && !auth.appId) return refusalResult('Not authenticated.');
      const ctx = scopeCtx();
      const ownerRef = owner ?? (channel || attendee ? undefined : (auth.appId ?? undefined));
      if (!ownerRef && !channel && !attendee) return refusalResult('[bad_user_input] Pass owner, channel or attendee, or select an App with amalit_set_active_app first.');
      try {
        const page = await resolvers.Query.registerEntries({}, { filter: { ownerRef, channelRef: channel, attendeeRef: attendee }, limit, offset }, ctx);
        if (page.total === 0) return textResult('No register entries you may read there.');
        const lines = await renderRegisterRows(ctx, page.items);
        return textResult(`${page.total} register entr${page.total === 1 ? 'y' : 'ies'}:\n\n${lines.join('\n')}`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  off(
    'amalit_register_add',
    'Declare that an attendee takes part in a Channel (spec 049 register). Owner: an App (org ADMIN, or the owner of a user-owned App) or an organization (CONTRIBUTOR+); defaults to the active App. attendee: a Worker or an Agent in the owner\'s context; omit it for every attendee there. Intent, never permission — the row grants nothing.',
    SHAPE_HADRON_REGISTER_ADD,
    async ({ channel, attendee, owner, role, mentionOnly, description }) => {
      if (!auth.userId) return refusalResult('Not authenticated — register rows are written by a user, not an App key.');
      const ctx = scopeCtx();
      const ownerRef = owner ?? auth.appId;
      if (!ownerRef) return refusalResult('[bad_user_input] No owner: pass owner, or select an App with amalit_set_active_app first.');
      try {
        const row = await resolvers.Mutation.createRegisterEntry(
          {},
          { input: { ownerRef, channelRef: channel, attendeeRef: attendee, role, mentionOnly, description } },
          ctx,
        );
        const lines = await renderRegisterRows(ctx, [row]);
        return textResult(`Added.\n\n${lines.join('\n')}`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  off(
    'amalit_register_remove',
    'Remove a register entry you own (spec 049): each owner removes its own rows — an App may remove its install-created default, never an organization\'s row.',
    SHAPE_HADRON_REGISTER_REMOVE,
    async ({ entry }) => {
      if (!auth.userId) return refusalResult('Not authenticated — register rows are written by a user, not an App key.');
      try {
        await resolvers.Mutation.deleteRegisterEntry({}, { ref: entry }, scopeCtx());
        return textResult('Removed.');
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );
}
