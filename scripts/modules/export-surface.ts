/**
 * The server's surface, as files a diff can read (hadron-server#6865, part of #6153).
 *
 * Every slice of the module work must leave what a client sees unchanged. This writes that surface, so "unchanged" is
 * an empty `diff -r` of two directories instead of a sentence in a pull request:
 *
 *   pnpm modules:surface --out /tmp/surface-before     # on main
 *   pnpm modules:surface --out /tmp/surface-after      # on the branch
 *   diff -r /tmp/surface-before /tmp/surface-after     # empty when the surface is unchanged
 *
 * Three files:
 *
 * - `graphql.sdl`: the whole GraphQL schema, exactly what `pnpm schema:export` prints (sorted, from `typeDefs`).
 * - `auth-v1.sdl`: the schema of auth's own endpoint, `/auth/v1/graphql`, built the way the server builds it.
 * - `mcp-tools.json`: what `tools/list` answers over MCP, for one principal of each kind that changes which tools
 *   register. Per tool: name, description, input schema, annotations. Tools are sorted by name and object keys are
 *   sorted, so the file does not depend on registration order.
 *
 * **Which switches.** Both schemas are the full text, before a deployment's switches prune it (`deploymentSchema.ts`
 * removes the signing and registration surface where a switch is off), so they do not depend on the environment.
 * The MCP list is taken with the environment the command runs in. Run both sides of a comparison the same way; the
 * tests run it under the values `vitest.config.ts` pins. A tool the server switches off for every deployment
 * (`offTeamTool`) is not registered and so is not listed.
 *
 * No database statement is made: a server instance is built and asked for its tool list, nothing is called.
 *
 * Run through `pnpm modules:surface` only: the imports below need tsx.
 */
import '../../src/composition/hooks.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSchema, lexicographicSortSchema, printSchema } from 'graphql';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { typeDefs } from '../../src/composition/api/graphql/schema/typeDefs.js';
import { moduleSchemaParts } from '../../src/composition/api/graphql/schema/moduleSchema.js';
import { createMcpServerInstance } from '../../src/composition/mcp/server.js';
import { authModule } from '../../src/modules/auth/module.js';
import type { AuthContext } from '../../src/modules/auth/middleware/auth.js';
import { isProcessEntry } from '../../src/shared/jobs/isProcessEntry.js';

/** One MCP server instance, as `createMcpServerInstance` answers it. */
export type McpServerInstance = ReturnType<typeof createMcpServerInstance>;

/**
 * One principal of each kind that changes which tools register: a signed-in user, a user of one App, an App key
 * alone, and an administrator acting as a user. The same four the tool-surface golden pins
 * (`src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`).
 */
export const SURFACE_PRINCIPALS: Readonly<Record<string, Record<string, unknown>>> = {
  user: { userId: 'u-a', roles: ['ADMIN'], clientId: 'github:a' },
  userWithApp: { userId: 'u-b', roles: ['READER'], clientId: 'github:b', appId: 'app-b', organizationId: 'org-b' },
  appKeyOnly: { appId: 'app-c', appKeyId: 'key-c', roles: [] },
  impersonation: {
    userId: 'u-d', roles: ['READER'], clientId: 'github:d',
    impersonation: { sessionId: 's', actorUserId: 'admin', orgId: 'o', expiresAt: new Date('2099-01-01') },
  },
};

/** The server instance a principal gets, built as the MCP endpoint builds it. */
export function buildMcpServer(auth: Record<string, unknown>): McpServerInstance {
  return createMcpServerInstance(auth as unknown as AuthContext, () => undefined, { kind: 'multi-app' });
}

/** A schema text as the export prints it: built, sorted, printed. */
export function sortedSdl(schemaText: string): string {
  return printSchema(lexicographicSortSchema(buildSchema(schemaText))) + '\n';
}

/** JSON with every object's keys sorted, so two runs print the same bytes whatever order the keys were set in. */
export function stableJson(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as object).sort().map((key) => [key, sorted((v as Record<string, unknown>)[key])]));
    }
    return v;
  };
  return JSON.stringify(sorted(value), null, 1) + '\n';
}

/** What `tools/list` answers for one server instance, sorted by tool name. Closes the instance. */
export async function mcpToolList(server: McpServerInstance): Promise<Array<{ name: string; description: string | null; inputSchema: unknown; annotations: unknown }>> {
  const client = new Client({ name: 'modules-surface', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const { tools } = await client.listTools();
    return tools
      .map((tool) => ({ name: tool.name, description: tool.description ?? null, inputSchema: tool.inputSchema, annotations: tool.annotations ?? null }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } finally {
    await client.close();
    await server.close();
  }
}

/** The surface: file name to file content. */
export async function collectSurface(build: (auth: Record<string, unknown>) => McpServerInstance = buildMcpServer): Promise<Record<string, string>> {
  const tools: Record<string, unknown> = {};
  for (const [principal, auth] of Object.entries(SURFACE_PRINCIPALS)) tools[principal] = await mcpToolList(build(auth));
  return {
    'graphql.sdl': sortedSdl(typeDefs),
    'auth-v1.sdl': sortedSdl(moduleSchemaParts(authModule.graphql).typeDefs),
    'mcp-tools.json': stableJson(tools),
  };
}

/** The directory named after `--out`, or null. */
export function outDirOf(argv: readonly string[]): string | null {
  const at = argv.indexOf('--out');
  const dir = at >= 0 ? argv[at + 1] : undefined;
  return dir && !dir.startsWith('--') ? dir : null;
}

async function main(): Promise<void> {
  const dir = outDirOf(process.argv.slice(2));
  if (!dir) {
    console.error('Usage: pnpm modules:surface --out <directory>   (writes graphql.sdl, auth-v1.sdl and mcp-tools.json there)');
    process.exit(2);
  }
  const files = await collectSurface();
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  console.log(`Wrote ${Object.keys(files).join(', ')} to ${dir}`);
  // The database client and the job timers the server modules set up would keep the process alive.
  process.exit(0);
}

if (isProcessEntry(import.meta.url)) {
  main().catch((error) => {
    console.error('✗ The surface could not be exported:');
    console.error(error);
    process.exit(1);
  });
}
