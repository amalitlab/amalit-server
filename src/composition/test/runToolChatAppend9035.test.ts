/**
 * #9035: no run tool tells the model to append a chat message with a node tool. A run's `amalit_create_node` is the generic node
 * surface, and a Channel's address is not writable there (cor:dmo:090:02): a create at it is refused LOC_PROTECTED whatever the
 * nodeType, and a record or chat-message outside a Channel refuses an explicit `seq` (SEQ_PROTECTED). The tool text used to say the
 * opposite ("To append a chat message to a Channel pass nodeType record"; `seq`: "set this when appending ordered items like chat
 * messages"), which sent a model to a call that always fails. A run has no tool that posts to a Channel (a posting tool is its own
 * feature), so the text names no posting operation either: the model would look for a tool it cannot call.
 */
import { describe, expect, it } from 'vitest';
import { ALWAYS_ON_TOOLS, RUN_TOOL_NAMES, resolveRunTools } from '../lib/runner/tools/index.js';
import { amalitCreateNode, amalitUpdateNode } from '../../modules/platform/lib/runner/tools/nodeTools.js';
import type { RunToolDef } from '../../modules/platform/lib/runner/tools/types.js';

/** Every description in a tool's definition: its own, and each argument's, however deep. */
function descriptions(tool: RunToolDef): string[] {
  const out: string[] = [tool.description];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v === null || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'description' && typeof x === 'string') out.push(x);
      else walk(x);
    }
  };
  walk(tool.inputSchema);
  return out;
}

const allTools = (): RunToolDef[] => {
  const byName = new Map<string, RunToolDef>();
  for (const t of [...ALWAYS_ON_TOOLS, ...resolveRunTools(RUN_TOOL_NAMES).tools]) byName.set(t.name, t);
  return [...byName.values()];
};

/** A clause (up to a full stop or a semicolon) that joins appending and a chat message, in either order. */
const APPEND_CHAT = /(\bappend\w*\b[^.;]*\bchat[- ]messages?\b|\bchat[- ]messages?\b[^.;]*\bappend\w*\b)/i;
/** Telling the model a Channel is reached with a node type. */
const CHANNEL_WITH_TYPE = /\bChannel\b[^.]*\bpass nodeType\b|\bpass nodeType\b[^.]*\bChannel\b/i;

describe('no run tool tells the model to append a chat message with a node tool (#9035)', () => {
  it('sees the node tools and the rest of the registry', () => {
    const names = allTools().map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['amalit_create_node', 'amalit_update_node', 'amalit_read_node', 'amalit_log']));
    expect(names.length).toBeGreaterThan(10);
  });

  it('no description or argument text of any run tool joins appending and a chat message, or reaches a Channel by a nodeType', () => {
    const hits: string[] = [];
    for (const tool of allTools()) {
      for (const d of descriptions(tool)) {
        if (APPEND_CHAT.test(d) || CHANNEL_WITH_TYPE.test(d)) hits.push(`${tool.name}: ${d.slice(0, 120)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('the create tool says it cannot post to a Channel, and why a seq is refused, and names no posting operation it lacks', () => {
    const text = descriptions(amalitCreateNode).join('\n');
    expect(text).toMatch(/cannot post to a Channel/);
    expect(text).toMatch(/LOC_PROTECTED/);
    expect(text).toMatch(/SEQ_PROTECTED/);
    for (const tool of [amalitCreateNode, amalitUpdateNode]) {
      const all = descriptions(tool).join('\n');
      expect(all, tool.name).not.toMatch(/createTeamChatMessage|team chat post|createChannelMessage/);
    }
  });

  it('the shared seq argument is sort order among siblings, refused for a record or chat-message', () => {
    for (const tool of [amalitCreateNode, amalitUpdateNode]) {
      const seq = (tool.inputSchema.properties as Record<string, { description: string }>).seq.description;
      expect(seq, tool.name).toBe('Sort order among siblings (lower first). Set it when appending ordered items of an ordinary node type; refused for a record or chat-message.');
    }
  });
});
