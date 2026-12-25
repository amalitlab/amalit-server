/**
 * Files that call a module's own resolver maps (`*Queries` / `*Mutations`) instead of the composed GraphQL map.
 * #6870 (#6153, slice 06): team's and proj's MCP tools, and two of team's test fixtures. #6877 (slice 13): platform's
 * job dependencies (`jobs/appRunDeps.ts`), a run tool (`lib/runner/tools/memorySearchTools.ts`), three of its MCP tool
 * files and two of its test helpers, which call platform's and core's maps.
 *
 * Calling a module's own map is only the same behaviour while the composed map serves the very same functions, so this
 * pins it: for every `*Queries` / `*Mutations` map one of those files imports, each resolver in it is the function
 * object the composition serves under that name. A later override in the composed spread (a wrapper, a second map with
 * the same name spread after it) fails here, naming the file and the field.
 *
 * The maps are read from the files' own import lines, so a map added to one of them later is pinned without an edit
 * here.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { commentFieldResolvers } from '../../modules/core/api/graphql/schema/resolvers.comments.js';
import { recoveryFieldResolvers } from '../../modules/core/api/graphql/schema/resolvers.recovery.js';
import { scopeFieldResolvers } from '../../modules/core/api/graphql/schema/resolvers.scope.js';
import { signingFieldResolvers } from '../../modules/core/api/graphql/schema/resolvers.signing.js';
import { coreTypeResolvers } from '../../modules/core/api/graphql/schema/resolvers.types.js';

/** Each file, and how many resolver maps it imports today (a floor: the scan must not silently find nothing). */
const FILES: Array<[file: string, maps: number]> = [
  ['src/modules/team/mcp/stopSignalTools.ts', 2],
  ['src/modules/team/mcp/tickerTools.ts', 12],
  ['src/modules/proj/mcp/agentTaskTools.ts', 5],
  ['src/modules/team/test/contextResetFixture.ts', 8],
  ['src/modules/team/test/tickRegister2733.ts', 2],
  // #6877
  ['src/modules/platform/jobs/appRunDeps.ts', 1],
  ['src/modules/platform/lib/runner/tools/memorySearchTools.ts', 1],
  ['src/modules/platform/mcp/agentDefinitionTools.ts', 3],
  ['src/modules/platform/mcp/questionTools.ts', 2],
  ['src/modules/platform/mcp/webPollTools.ts', 2],
  ['src/modules/platform/test/encryptMemoryWithSecret.ts', 1],
  ['src/modules/platform/test/startWorkerSessionGql.ts', 1],
  // #7499
  ['src/modules/core/mcp/commentTools.ts', 2],
  ['src/modules/core/mcp/edgeTools.ts', 1],
  ['src/modules/core/mcp/matchPathsTools.ts', 1],
  ['src/modules/core/mcp/nodeFindTools.ts', 1],
  ['src/modules/core/mcp/objectTools.ts', 2],
  ['src/modules/core/mcp/recoveryTools.ts', 2],
  ['src/modules/core/mcp/scopeTools.ts', 2],
  ['src/modules/core/mcp/signingTools.ts', 2],
  // #7499 PR 3
  ['src/modules/core/mcp/bulkWriteTools.ts', 1],
  ['src/modules/core/mcp/contentValidationTools.ts', 1],
  ['src/modules/core/mcp/governedDoorTools.ts', 1],
  ['src/modules/core/mcp/memoryCreateTools.ts', 1],
  ['src/modules/core/mcp/nodeDataTools.ts', 1],
  ['src/modules/core/mcp/nodeWriteTools.ts', 1],
  // #7902 item 8: MCP files that import a module's map and were not listed (edgeWriters.ts moved with #7499's edge tools).
  ['src/modules/core/mcp/edgeWriters.ts', 1],
  ['src/modules/platform/mcp/automationPinTools.ts', 2],
  ['src/modules/platform/mcp/grantTools.ts', 1],
  ['src/modules/platform/mcp/grantUseTools.ts', 1],
  ['src/modules/platform/mcp/secretTools.ts', 1],
  ['src/modules/proj/mcp/automationTeamSnapshotGrantTools.ts', 2],
];

const ROOT = new URL('../../../', import.meta.url);
const composed = resolvers as unknown as Record<'Query' | 'Mutation', Record<string, unknown>>;

/** The `*Queries` / `*Mutations` names a file imports from a `resolvers.*.js` file, with that file's URL. */
function importedMaps(file: string): Array<{ name: string; kind: 'Query' | 'Mutation'; from: URL }> {
  const source = readFileSync(new URL(file, ROOT), 'utf8');
  const found: Array<{ name: string; kind: 'Query' | 'Mutation'; from: URL }> = [];
  for (const [, names, path] of source.matchAll(/^import \{([^}]+)\} from '([^']*\/resolvers\.[^']+)\.js';$/gm)) {
    for (const raw of names.split(',')) {
      const name = raw.trim().replace(/^type\s+/, '');
      const kind = name.endsWith('Queries') ? 'Query' : name.endsWith('Mutations') ? 'Mutation' : null;
      if (kind) found.push({ name, kind, from: new URL(`${path}.ts`, new URL(file, ROOT)) });
    }
  }
  return found;
}

describe('#6870, #6877: the module maps these files call are what the composed GraphQL map serves', () => {
  it.each(FILES)('%s', async (file, floor) => {
    const source = readFileSync(new URL(file, ROOT), 'utf8');
    expect(source, 'the file no longer reads the composed map').not.toMatch(/composition\/api\/graphql\/schema\/resolvers\.js/);
    const maps = importedMaps(file);
    expect(maps.length, 'resolver maps found in the import lines').toBeGreaterThanOrEqual(floor);
    let pinned = 0;
    for (const { name, kind, from } of maps) {
      const map = ((await import(/* @vite-ignore */ from.href)) as Record<string, Record<string, unknown>>)[name];
      expect(map, `${name} is exported by ${from.pathname}`).toBeTypeOf('object');
      for (const [field, fn] of Object.entries(map)) {
        expect(composed[kind][field] === fn, `${kind}.${field}: the composition serves ${name}.${field} itself (${file})`).toBe(true);
        pinned++;
      }
    }
    expect(pinned).toBeGreaterThan(0);
  });

  // #7499: core's tools also call these field resolvers (a comment's author, an asset's link, a scope's owner kind).
  it.each([
    ['Asset', coreTypeResolvers.Asset],
    ['Comment', commentFieldResolvers.Comment],
    ['NodeSignature', signingFieldResolvers.NodeSignature],
    ['RecoveryNode', recoveryFieldResolvers.RecoveryNode],
    ['Scope', scopeFieldResolvers.Scope],
    ['SigningRequest', signingFieldResolvers.SigningRequest],
  ] as Array<[string, Record<string, unknown>]>)('the composition serves core\'s own %s fields', (type, own) => {
    const served = (resolvers as unknown as Record<string, Record<string, unknown>>)[type];
    expect(Object.keys(own).length).toBeGreaterThan(0);
    for (const [field, fn] of Object.entries(own)) expect(served[field] === fn, `${type}.${field}`).toBe(true);
  });
});
