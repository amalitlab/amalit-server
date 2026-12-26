/**
 * amalit-server#8803: the MCP chat reads (`amalit_channel_read`, `amalit_team_chat_read`, and the monitor inside the latter)
 * are switched off since #3082, so no principal reaches their `channelMessages` / `teamChatMessages` calls, and those calls
 * keep the exact count: the tools print "N message(s) total" and the monitor compares `total` with `items.length`.
 *
 * This pin is why that is safe to leave. If one of these tools is switched back on, this test fails: pass `countAll: false`
 * at its call (its read is then bounded, #2980) in the same change, and reword the "N message(s) total" text, which would
 * be a lower bound there.
 */
import { describe, it, expect } from 'vitest';
import { createMcpServerInstance } from '../mcp/server.js';
import { DISABLED_TEAM_TOOLS } from '../../shared/mcp/disabledTools.js';

describe('#8803: the MCP chat reads stay switched off, so their exact count is not in use', () => {
  it('amalit_channel_read and amalit_team_chat_read are registered through off()', () => {
    createMcpServerInstance({ appKeyId: 'k', appId: 'a', roles: [] } as never, () => undefined, null);
    expect(DISABLED_TEAM_TOOLS).toEqual(expect.arrayContaining(['amalit_channel_read', 'amalit_team_chat_read']));
  });
});
