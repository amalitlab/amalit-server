import type { McpServer } from '@modelcontextprotocol/server';

/**
 * Test-only harness — invoke a registered MCP tool by name without
 * spinning up an HTTP transport. Behavioral tests use this to exercise
 * the full closure inside `createMcpServerInstance` (including `auth`
 * binding) while skipping the transport, JSON-RPC framing, and zod
 * validation that the SDK does in production.
 *
 * The SDK's `_registeredTools` is `private` at the type level but is a
 * plain object at runtime. Coupling is deliberately narrow — if the SDK
 * renames the field, this single helper breaks loudly, rather than
 * every behavioral test in the suite.
 */
export interface TestableMcpServer {
  callTool(
    name: string,
    args?: unknown,
  ): Promise<{ content: Array<{ type: string; text: string }> }>;
  callToolText(name: string, args?: unknown): Promise<string>;
  /**
   * A registered tool's DESCRIPTION — the prose an LLM reads when choosing the
   * tool, which is the only part of a tool that can rot with nothing going red
   * (#1034). Throws on an unregistered name rather than returning undefined, so
   * a renamed tool fails the assertion loudly instead of vacuously passing.
   */
  toolDescription(name: string): string;
  /** A parameter's registered zod schema — see the implementation (#1301). */
  toolParamSchema(name: string, param: string): { parse: (v: unknown) => unknown };
  toolParamDescription(name: string, param: string): string;
  /**
   * Every registered tool name (#1141).
   *
   * Exists so a test can assert an ABSENCE across the whole manifest rather
   * than name-by-name: `toolDescription` throws on an unregistered name, which
   * pins the eleven removed chatbot tools but says nothing about a twelfth one
   * being added later. A removal that can be undone by writing a new tool with
   * a new name is not a removal.
   */
  toolNames(): string[];
}

/**
 * The harness over one built SDK server: the full server's (`createTestableMcpServer`) and the memory-only server's
 * (`src/composition/memoryOnly/testable.ts`) both read their registered tools through it. It imports nothing but the SDK's type,
 * so the memory-only closure stays free of everything above `core`.
 */
export function testableOf(server: McpServer): TestableMcpServer {
  const tools = (server as unknown as {
    _registeredTools: Record<
      string,
      {
        handler: (
          args: unknown,
          extra: unknown,
        ) => Promise<{ content: Array<{ type: string; text: string }> }>;
        enabled: boolean;
        description?: string;
      }
    >;
  })._registeredTools;

  return {
    async callTool(name: string, args: unknown = {}) {
      const tool = tools[name];
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      if (!tool.enabled) throw new Error(`Tool disabled: ${name}`);
      return tool.handler(args, {});
    },
    toolDescription(name: string) {
      const tool = tools[name];
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.description ?? '';
    },
    toolNames() {
      return Object.keys(tools);
    },
    /**
     * A single PARAMETER's description (#1100).
     *
     * Tool descriptions were already testable; parameter descriptions were not,
     * and this repo leans on them heavily — `amalit_end_session.summary` read
     * "Summary of what was accomplished" while being display-only, which is a
     * footgun no test could see. Reads the registered zod shape rather than the
     * source text, so it tests what the CLIENT receives.
     *
     * Tolerates both shapes the SDK has used: an `inputSchema` ZodObject (has
     * `.shape`) and a bare raw-shape record. Throws rather than returning ''
     * for an unknown param — an empty string would make a missing description
     * indistinguishable from a wrong one, and this exists to catch wrong ones.
     */
    toolParamDescription(name: string, param: string) {
      const tool = tools[name] as unknown as {
        inputSchema?: { shape?: Record<string, { description?: string }> } & Record<
          string,
          unknown
        >;
      };
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      const schema = tool.inputSchema;
      const shape = (schema?.shape ?? schema) as
        | Record<string, { description?: string }>
        | undefined;
      const entry = shape?.[param];
      if (!entry) throw new Error(`Tool "${name}" has no parameter "${param}"`);
      return entry.description ?? '';
    },
    /**
     * A single parameter's registered zod SCHEMA. `callTool` invokes the
     * handler directly and skips the SDK's argument parsing, so a test that
     * needs to know what a tool ACCEPTS (a preprocessed shape such as
     * comma-separated tags) asks the schema instead (#1301).
     */
    toolParamSchema(name: string, param: string): { parse: (v: unknown) => unknown } {
      const tool = tools[name] as unknown as { inputSchema?: { shape?: Record<string, unknown> } & Record<string, unknown> };
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      const shape = (tool.inputSchema?.shape ?? tool.inputSchema) as Record<string, { parse: (v: unknown) => unknown }> | undefined;
      const entry = shape?.[param];
      if (!entry) throw new Error(`Tool "${name}" has no parameter "${param}"`);
      return entry;
    },
    async callToolText(name: string, args: unknown = {}) {
      const result = await this.callTool(name, args);
      return result.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
    },
  };
}
