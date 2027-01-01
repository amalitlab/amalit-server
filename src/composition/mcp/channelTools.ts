/**
 * #46 seam B — the channel tools (spec 049 Phase 4): list and create a Channel. Moved out of `createMcpServerInstance`
 * with no change of behavior. Thin over the SAME resolvers GraphQL serves (`resolvers.channel.ts`).
 *
 * Both tools are disabled in the MCP team cut (#3082), so they register through `off`, which registers nothing:
 * the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(` (see src/shared/mcp/disabledTools.ts).
 * `scopeCtx` and `scopeErrorResult` stay defined in `createMcpServerInstance` (the scope and register tools share them),
 * so they arrive through `deps`.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { nodeUrnRoundTrips, safeNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { safeEmitEntityUrnV2 } from '../../modules/core/mcp/urnResolution.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { refusalResult } from '../../modules/core/mcp/toolError.js';
import { SHAPE_HADRON_LIST_CHANNELS, SHAPE_HADRON_CREATE_CHANNEL } from '../../modules/platform/mcp/platformToolShapes.js';

export function registerChannelTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    scopeCtx: () => Context;
    scopeErrorResult: (e: unknown) => ReturnType<typeof refusalResult>;
  },
): void {
  const { auth, scopeCtx, scopeErrorResult } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  /** One Channel as a line: id · name · loc · host memory · watermark. */
  const renderChannels = async (ctx: Context, rows: Array<{ id: string; name: string; loc: string; memoryId: string; lastSeq: number; lastMessageAt: Date | null; description: string | null }>) => {
    const memories = await ctx.db.memory.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.memoryId))] } },
      select: { id: true, urn: true },
    });
    const urnOf = new Map(memories.map((m) => [m.id, safeEmitEntityUrnV2('memory', m.urn)]));
    // #1171: the chat root's node URN is the Channel's ADDRESS — every
    // channelRef accepts it, so print it rather than leaving the id as the
    // only thing a caller can pass back. A host memory whose stored urn
    // predates v2 has no address that round-trips, and says so rather than
    // printing one the server would reject (Copilot on PR #1172).
    const bareUrnOf = new Map(memories.map((m) => [m.id, m.urn]));
    const addressLine = (memoryId: string, loc: string) => {
      const bare = bareUrnOf.get(memoryId);
      if (bare === undefined) return [];
      return nodeUrnRoundTrips(bare, loc)
        ? [`  address: ${safeNodeUrnV2(bare, loc)}`]
        : ['  address: none emitted — no flat-v2 address is safe to advertise for this host memory; address it by id'];
    };
    return rows.map((r) =>
      [
        `- ${r.name} (${r.loc}) — id ${r.id}`,
        ...addressLine(r.memoryId, r.loc),
        `  memory: ${urnOf.get(r.memoryId) ?? r.memoryId}`,
        `  messages: seq ≤ ${r.lastSeq}${r.lastMessageAt ? `, last ${r.lastMessageAt.toISOString()}` : ''}`,
        ...(r.description ? [`  ${r.description}`] : []),
      ].join('\n'),
    );
  };

  off(
    'amalit_list_channels',
    'List the Channels (spec 049 — durable, server-ordered message streams; each hosted at ONE reserved address in ONE memory) whose host memory you may read. Default: the active App\'s. Every App has a default Channel `team` at chats:team — what amalit_team_chat_post writes to. A Channel\'s address is PROTECTED: generic node writes under it are refused ([loc_protected]).',
    SHAPE_HADRON_LIST_CHANNELS,
    async ({ app, memory, limit, offset }) => {
      if (!auth.userId && !auth.appId) return refusalResult('Not authenticated.');
      const ctx = scopeCtx();
      const appRef = memory ? undefined : (app ?? auth.appId ?? undefined);
      if (!appRef && !memory) return refusalResult('[bad_user_input] Pass app or memory, or select an App with amalit_set_active_app first.');
      try {
        const page = await resolvers.Query.channels({}, { filter: { appRef, memoryRef: memory }, limit, offset }, ctx);
        if (page.total === 0) return textResult('No channels you may read there.');
        const lines = await renderChannels(ctx, page.items);
        return textResult(`${page.total} channel${page.total === 1 ? '' : 's'}:\n\n${lines.join('\n')}`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  off(
    'amalit_create_channel',
    'Create a named Channel WITH its chat root (spec 049), in ANY memory class you may write — the host memory\'s own audience decides who reads and posts (cor:acl:030:01), so a Channel in a private memory is private. `loc` is the reserved address (e.g. chats:release) — it must not overlap an existing Channel\'s. Every App already has `team` at chats:team. Creating at a DELETED Channel\'s address reuses it and starts CLEAN: the old transcript is tombstoned, the empty Channel watermarks reset, and its first new message resumes above the old seq maximum so old read cursors cannot hide it (#1226).',
    SHAPE_HADRON_CREATE_CHANNEL,
    async ({ memory, loc, name, description }) => {
      if (!auth.userId) return refusalResult('Not authenticated — Channels are created by a user, not an App key.');
      const ctx = scopeCtx();
      try {
        const row = await resolvers.Mutation.createChannel({}, { input: { memoryRef: memory, loc, name, description } }, ctx);
        const lines = await renderChannels(ctx, [row]);
        return textResult(`Created.\n\n${lines.join('\n')}\n\nThe address ${row.loc} is now protected: only the Channel's own operations write there.`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );
}
