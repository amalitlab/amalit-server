/**
 * The MCP server type every Amalit tool file registers against (#2605, SDK 2.x step 1).
 *
 * SDK 2.x removed `McpServer.tool(name, description, shape, handler)`; its replacement is
 * `registerTool(name, { description, inputSchema }, handler)`. Amalit keeps the positional `server.tool(` call
 * shape on purpose:
 *
 * - every registration already passes through one gate in `createMcpServerInstance` (the error boundary, the
 *   `session` argument, the actor scope), and that gate is what calls the SDK;
 * - `server.tool(` is a cross-repo text contract: hadron-cli's `scripts/gen-tools-manifest.sh` scrapes it (see
 *   `src/shared/mcp/disabledTools.ts`).
 *
 * So `tool` here is Amalit's own method, installed by that gate, and the only place that names the SDK's
 * registration call is {@link registerLegacyTool}.
 */
import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';

/** A plain record of zod field schemas: the parameter shape a tool declares (a module-scope `SHAPE_*`, #2260). */
export type ToolParamShape = Record<string, z.ZodType>;

/** What a tool handler may return. */
export type ToolHandlerResult = CallToolResult | Promise<CallToolResult>;

/** `server.tool(name, description, shape, handler)`: the one registration form Amalit tools use. */
export type LegacyToolRegistrar = <Shape extends ToolParamShape>(
  name: string,
  description: string,
  shape: Shape,
  handler: (args: z.infer<z.ZodObject<Shape>>, ctx: ServerContext) => ToolHandlerResult,
) => void;

/** The SDK server plus Amalit's positional `tool` method. */
export type AmalitMcpServer = McpServer & { tool: LegacyToolRegistrar };

/**
 * One `z.object` per parameter shape for the life of the process. The shapes are module-scope objects shared by
 * every server instance (#2260); wrapping one per registration would rebuild an object schema per tool per instance.
 */
const objectSchemaByShape = new WeakMap<object, z.ZodObject<ToolParamShape>>();
export function objectSchemaFor(shape: ToolParamShape): z.ZodObject<ToolParamShape> {
  let schema = objectSchemaByShape.get(shape);
  if (!schema) {
    schema = z.object(shape);
    objectSchemaByShape.set(shape, schema);
  }
  return schema;
}

/**
 * Tools whose input schema REFUSES an argument it does not declare, instead of dropping it as every other tool does.
 * A batch write needs this: a caller who names `content` or a misspelt `dry_run` must not be told "1 updated" for a call
 * that silently ignored half of what was asked (#332, acceptance 6: a field outside the closed list is refused).
 *
 * #9739 (c): the ask refuses one too. MCP drops what a tool does not declare, so a misspelt `private` would share with the whole
 * team a question meant for one member, without a word. Keyed by the current name; a former `hadron_*` name is translated first.
 */
export const STRICT_INPUT_TOOLS: ReadonlySet<string> = new Set(['amalit_update_nodes', 'amalit_ask_question']);
const strictSchemaByShape = new WeakMap<object, z.ZodObject<ToolParamShape>>();
function inputSchemaFor(name: string, shape: ToolParamShape): z.ZodObject<ToolParamShape> {
  if (!STRICT_INPUT_TOOLS.has(name)) return objectSchemaFor(shape);
  let schema = strictSchemaByShape.get(shape);
  if (!schema) {
    schema = z.object(shape).strict() as unknown as z.ZodObject<ToolParamShape>;
    strictSchemaByShape.set(shape, schema);
  }
  return schema;
}

/**
 * Register a tool given in the positional form with the SDK. `args` is `(name, description, shape, handler)`; the
 * gate in `createMcpServerInstance` may have replaced the shape (the added `session` field) and the handler.
 */
export function registerLegacyTool(server: McpServer, args: readonly unknown[]): void {
  const [name, description, shape, handler] = args;
  if (args.length !== 4 || typeof name !== 'string' || typeof description !== 'string'
    || typeof shape !== 'object' || shape === null || typeof handler !== 'function') {
    throw new Error(`tool ${String(name)}: expected (name, description, shape, handler)`);
  }
  server.registerTool(
    name,
    { description, inputSchema: inputSchemaFor(name, shape as ToolParamShape) },
    handler as (args: Record<string, unknown>, ctx: ServerContext) => ToolHandlerResult,
  );
}

/**
 * Give an SDK server the positional `tool` method with no gate in front of it. `createMcpServerInstance` installs
 * its own gated method instead; this is for a tool file registered on a bare server (tests that exercise one file).
 */
export function withPositionalTool(server: McpServer): AmalitMcpServer {
  const hadron = server as AmalitMcpServer;
  hadron.tool = ((...args: unknown[]) => registerLegacyTool(server, args)) as LegacyToolRegistrar;
  return hadron;
}
