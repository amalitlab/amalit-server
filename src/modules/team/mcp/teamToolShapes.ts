import { z } from 'zod';

/**
 * #46 seam D — the MCP input shapes (`SHAPE_HADRON_*`) of the action-register tools, moved beside their tools out of
 * `src/composition/mcp/toolShapes.ts` with no change: every description and constraint is byte-identical, and the tool
 * golden (`__golden__/toolSurface2260.json`) pins it.
 */

export const SHAPE_HADRON_REGISTER_LIST = {
  owner: z.string().optional().describe('An App or organization (URN or id). Defaults to the active App.'),
  channel: z.string().optional().describe('Only rows for this Channel (its id or address).'),
  attendee: z.string().optional().describe('Only rows naming this Worker or Agent (URN or id).'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Page offset.'),
};

export const SHAPE_HADRON_REGISTER_ADD = {
  channel: z.string().describe('The Channel — its id, or its address (the chat root node URN amalit_list_channels prints). Copy one of those; a ref naming nothing reads as a Channel you may not see.'),
  attendee: z.string().optional().describe('A Worker or Agent (URN or id). Omit = every attendee in the owner\'s context.'),
  owner: z.string().optional().describe('An App or organization (URN or id). Defaults to the active App.'),
  role: z.enum(['WATCH', 'POST', 'BOTH']).optional().describe('Default BOTH.'),
  mentionOnly: z.boolean().optional().describe('Only messages mentioning the attendee count as new for it.'),
  description: z.string().optional().describe('Why — the human\'s intent.'),
};

export const SHAPE_HADRON_REGISTER_REMOVE = { entry: z.string().describe('The register entry id (from amalit_register_list).') };
