/**
 * The server's surface, as files a diff can read (hadron-server#6865, part of #6153).
 *
 * Every slice of the module work must leave what a client sees unchanged. This writes that surface, so "unchanged" is
 * an empty `diff -r` of two directories instead of a sentence in a pull request:
 *
 *   pnpm modules:surface --out /tmp/surface-before     # on the commit the branch left main at
 *   pnpm modules:surface --out /tmp/surface-after      # on the branch
 *   diff -r /tmp/surface-before /tmp/surface-after     # empty when the surface is unchanged
 *
 * Six files:
 *
 * - `graphql.sdl`: the whole GraphQL schema, exactly what `pnpm schema:export` prints (sorted, from `typeDefs`).
 * - `auth-v1.sdl`: the schema of auth's own endpoint, `/auth/v1/graphql`, built the way the server builds it.
 * - `core-v1.sdl`: the schema of core's own endpoint, `/core/v1/graphql` (#7910; #7860 left it out), built the way the
 *   server builds it: core's part and the types of auth it names (`moduleSchemaParts` with auth below it).
 * - `graphql-owners.json` and `graphql-inventory.json` (#7910, slice 1 of #7906): the module of every GraphQL field,
 *   from the code (`graphql-owners.ts`). The first is the clients' table, root fields only; the second is the slices'.
 *   Generated, never edited by hand.
 * - `mcp-tools.json`: what `tools/list` answers over MCP, for one principal of each kind that changes which tools
 *   register (`MCP_SURFACE_PRINCIPALS`, the same record the tool golden reads). Per tool: everything the server
 *   answers for it (name, description, input schema, annotations, and a title, output schema or `_meta` if a tool
 *   ever has one). Tools are sorted by name and object keys are sorted, so the file does not depend on
 *   registration order.
 *
 * **Which switches.** Both schemas are the full text, before a deployment's switches prune it (`deploymentSchema.ts`
 * removes the signing and registration surface where a switch is off), so they do not depend on the environment.
 * The MCP list is taken with the environment the command runs in. Run both sides of a comparison the same way; the
 * tests run it under the values `vitest.config.ts` pins. A tool the server switches off for every deployment
 * (`offTeamTool`, in the MCP folder's `disabledTools.ts`) is not registered and so is not listed.
 *
 * No database statement is made and no environment variable is needed: a server instance is built and asked for its
 * tool list, nothing is called. The test runs the command with an empty environment and a database address nothing
 * answers on, and two such runs write the same bytes.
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
import { resolvers } from '../../src/composition/api/graphql/schema/resolvers.js';
import { modules } from '../../src/composition/modules.js';
import { authModule } from '../../src/modules/auth/module.js';
import { coreModule } from '../../src/modules/core/module.js';
import { collectOwners } from './graphql-owners.js';
import type { AuthContext } from '../../src/modules/auth/middleware/auth.js';
import { isProcessEntry } from '../../src/shared/jobs/isProcessEntry.js';
import { MCP_SURFACE_PRINCIPALS } from '../../src/shared/test/mcpSurfacePrincipals.js';

/** One MCP server instance, as `createMcpServerInstance` answers it. */
export type McpServerInstance = ReturnType<typeof createMcpServerInstance>;

/**
 * The server instance a principal gets, built as the MCP endpoint builds it.
 *
 * `{ kind: 'multi-app' }` is the App resolution of a user with several Apps, the value the tool golden builds with.
 * Which one is passed does not change the list: the server reads it when a tool is called (`requireAppScope`), never
 * when tools register.
 */
export function buildMcpServer(auth: Record<string, unknown>): McpServerInstance {
  return createMcpServerInstance(auth as unknown as AuthContext, () => undefined, { kind: 'multi-app' });
}

/** A schema text as the export prints it: built, sorted, printed. */
export function sortedSdl(schemaText: string): string {
  return printSchema(lexicographicSortSchema(buildSchema(schemaText))) + '\n';
}

/**
 * JSON with every object's keys sorted, so two runs print the same bytes whatever order the keys were set in. The
 * value is taken as JSON prints it first, so a date is its ISO text and not an object with no keys.
 */
export function stableJson(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as object).sort().map((key) => [key, sorted((v as Record<string, unknown>)[key])]));
    }
    return v;
  };
  return JSON.stringify(sorted(JSON.parse(JSON.stringify(value))), null, 1) + '\n';
}

/**
 * What `tools/list` answers for one server instance: every tool, whole, sorted by name. Closes the instance.
 *
 * Each tool is kept as the server answered it, so a field this file does not know (a title, an output schema, `_meta`)
 * is in the list and a change to it shows in the diff. Every page is read: the MCP client walks the pages itself when
 * no cursor is passed, and throws if they do not end.
 */
export async function mcpToolList(server: McpServerInstance): Promise<Array<{ name: string }>> {
  const client = new Client({ name: 'modules-surface', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const { tools } = await client.listTools();
    return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } finally {
    await client.close();
    await server.close();
  }
}

/** The surface: file name to file content. */
export async function collectSurface(build: (auth: Record<string, unknown>) => McpServerInstance = buildMcpServer): Promise<Record<string, string>> {
  const tools: Record<string, unknown> = {};
  for (const [principal, auth] of Object.entries(MCP_SURFACE_PRINCIPALS)) tools[principal] = await mcpToolList(build(auth));
  const { owners, inventory } = await collectOwners({ typeDefs, resolvers, manifests: modules });
  return {
    'graphql.sdl': sortedSdl(typeDefs),
    'auth-v1.sdl': sortedSdl(moduleSchemaParts(authModule.graphql).typeDefs),
    'core-v1.sdl': sortedSdl(moduleSchemaParts(coreModule.graphql, [authModule.graphql]).typeDefs),
    'mcp-tools.json': stableJson(tools),
    'graphql-owners.json': stableJson(owners),
    'graphql-inventory.json': stableJson(inventory),
  };
}

/** The directory named by `--out <directory>` or `--out=<directory>`, or null. */
export function outDirOf(argv: readonly string[]): string | null {
  const joined = argv.find((arg) => arg.startsWith('--out='));
  if (joined !== undefined) return joined.slice('--out='.length) || null;
  const at = argv.indexOf('--out');
  const dir = at >= 0 ? argv[at + 1] : undefined;
  return dir && !dir.startsWith('--') ? dir : null;
}

async function main(): Promise<void> {
  const dir = outDirOf(process.argv.slice(2));
  if (!dir) {
    console.error('Usage: pnpm modules:surface --out <directory>   (writes the surface files there; see scripts/modules/README.md)');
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
