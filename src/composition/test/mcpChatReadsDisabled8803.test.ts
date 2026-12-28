/**
 * amalit-server#8803: the MCP chat reads (`amalit_channel_read`, `amalit_team_chat_read`, and the monitor inside the latter)
 * are switched off since #3082, so no principal reaches their `channelMessages` / `teamChatMessages` calls, and those calls
 * keep the exact count: the tools print "N message(s) total" and the monitor compares `total` with `items.length`.
 *
 * `off()` (src/shared/mcp/disabledTools.ts) only records the name and registers nothing with the SDK, so the built server's
 * registered tools (what `tools/list` serves) lack these two. The run tool's own read, the one live caller, is pinned by the '#8803'
 * describe of resolvers.teamChatMentionsScan2980.test.ts.
 *
 * This pin is why that is safe to leave. If one of these tools is switched back on, this test fails: pass `countAll: false`
 * at its call (its read is then bounded, #2980) in the same change, and reword the "N message(s) total" text, which would
 * be a lower bound there.
 */
import { describe, it, expect } from 'vitest';
import { createMcpServerInstance } from '../mcp/server.js';
import { DISABLED_TEAM_TOOLS } from '../../shared/mcp/disabledTools.js';

describe('#8803: the MCP chat reads stay switched off, so their exact count is not in use', () => {
  it('amalit_channel_read and amalit_team_chat_read are registered through off() and not with the SDK', () => {
    const instance = createMcpServerInstance({ appKeyId: 'k', appId: 'a', roles: [] } as never, () => undefined, null) as unknown as {
      _registeredTools?: Record<string, unknown>;
    };
    expect(DISABLED_TEAM_TOOLS).toEqual(expect.arrayContaining(['amalit_channel_read', 'amalit_team_chat_read']));
    // What tools/list serves: a live tool is here, the two chat reads are not.
    const live = Object.keys(instance._registeredTools ?? {});
    expect(live).toContain('amalit_whoami');
    expect(live).not.toContain('amalit_channel_read');
    expect(live).not.toContain('amalit_team_chat_read');
  });
});
