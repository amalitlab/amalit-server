/**
 * hadron-server#6899, pull request 4: the memory-only server loads no code of a module above `core`.
 *
 * Pinned:
 * 1. the walk of every file its entry point (`src/composition/memoryOnly/index.ts`) loads reaches only `shared`, `auth`,
 *    `core`, the generated client and the composition's own files, never `hooks.ts`, `server.ts` or `modules.ts`; a planted
 *    import is found (the walk from the full entry point reaches `platform`);
 * 2. the entry point fills the registers (`./fill.js`) before it loads the server;
 * 3. the memory-only answers to `core`'s two error slots are the full server's, less the entries of the modules above: the
 *    full mapping list is the memory-only one, in its order, with the four upper entries where they were; and the federated
 *    URN's tool refusal is the same answer on both;
 * 4. `fed` re-exports the federation recogniser it moved to `shared`, so both servers judge the same way;
 * 5. (pull request 5) with `/mcp` mounted the walk still reaches no file of a module above `core`, reaches the parts both
 *    servers share, and never the full server's `/mcp` gate (`createMcpServerInstance`) or its transport registry.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUrn, UrnParseError } from '../../shared/lib/urn.js';
import * as shared from '../../shared/lib/urnFederation.js';
import * as fed from '../../modules/fed/lib/federationRefusal.js';
import { CLIENT_ERROR_MAPPINGS } from '../api/graphql/clientErrorMappings.js';
import * as memoryOnlyMappings from '../api/graphql/memoryOnlyErrorMappings.js';
import type { ClientErrorMapping } from '../../modules/core/lib/clientErrorMapping.js';
import { moduleToolRefusal } from '../mcp/toolRefusals.js';
import { memoryOnlyToolRefusal } from '../mcp/memoryOnlyToolRefusal.js';
import { reach } from './importWalk.js';

const { MEMORY_ONLY_CLIENT_ERROR_MAPPINGS } = memoryOnlyMappings;
const COMPOSITION = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(COMPOSITION, '../..');
const ENTRY = join(COMPOSITION, 'memoryOnly/index.ts');
/**
 * #8481: the walks below read and parse every file their entry point loads, synchronously (about 1.2 s from the memory-only
 * entry and 2.9 s from the full one on a quiet host). A loaded full test:all timed the full walk out at the 5 s default, so
 * each walk gets explicit headroom.
 */
const WALK_TIMEOUT = 30_000;

/** A file the memory-only server may load. */
function allowed(file: string): boolean {
  const path = relative(REPO, file);
  if (['src/composition/hooks.ts', 'src/composition/server.ts', 'src/composition/modules.ts'].includes(path)) return false;
  return ['src/shared/', 'src/modules/auth/', 'src/modules/core/', 'src/generated/', 'src/composition/'].some((p) => path.startsWith(p));
}

describe('#6899 PR 4: the memory-only server loads nothing of a module above core', () => {
  it('reaches only shared, auth, core, the generated client and the composition\'s own files from its entry point', () => {
    const reached = reach([ENTRY]);
    const outside = [...reached].filter(([file]) => !allowed(file)).map(([, path]) => path.map((f) => relative(REPO, f)).join(' -> '));
    expect(outside).toEqual([]);
    const files = [...reached.keys()].map((f) => relative(REPO, f));
    // The walk is real: it reaches the server, its fills and answers, and into auth and core.
    for (const file of ['src/composition/memoryOnly/fill.ts', 'src/composition/memoryOnly/server.ts', 'src/composition/memoryOnly/answers.ts', 'src/composition/lib/serve.ts']) {
      expect(files, file).toContain(file);
    }
    expect(files.some((f) => f.startsWith('src/modules/core/'))).toBe(true);
    expect(files.some((f) => f.startsWith('src/modules/auth/'))).toBe(true);
  }, WALK_TIMEOUT);

  it('with /mcp mounted (pull request 5) it reaches the parts both servers share, and not the full server\'s /mcp', () => {
    const files = [...reach([ENTRY]).keys()].map((f) => relative(REPO, f));
    for (const file of [
      'src/composition/memoryOnly/mcp.ts', 'src/composition/mcp/sessionlessServing.ts', 'src/composition/mcp/toolServing.ts',
      'src/composition/mcp/sessionArgument.ts', 'src/shared/mcp/sessionNames.ts', 'src/modules/core/mcp/coreTools.ts',
    ]) expect(files, file).toContain(file);
    // The full server's gate and its transport registry reach `platform`, `proj` and `team`: neither is loaded here.
    for (const file of ['src/composition/mcp/server.ts', 'src/composition/mcp/transportRegistry.ts']) expect(files, file).not.toContain(file);
    // `createMcpServerInstance` is never imported by this server's `/mcp`.
    const source = readFileSync(join(COMPOSITION, 'memoryOnly/mcp.ts'), 'utf8');
    const imports = source.split('\n').filter((l) => l.startsWith('import ') || l.startsWith('} from '));
    expect(imports.filter((l) => /mcp\/server\.js|transportRegistry|createMcpServerInstance/.test(l))).toEqual([]);
  }, WALK_TIMEOUT);

  it('a planted import of a module above core is found (the walk from the full entry point reaches platform)', () => {
    const files = [...reach([join(COMPOSITION, 'index.ts')]).keys()].map((f) => relative(REPO, f));
    expect(files).toContain('src/composition/hooks.ts');
    expect(files.some((f) => f.startsWith('src/modules/platform/'))).toBe(true);
  }, WALK_TIMEOUT);

  it('fills the registers before it loads the server', () => {
    const entry = readFileSync(ENTRY, 'utf8');
    const fill = entry.indexOf("import './fill.js';");
    expect(fill).toBeGreaterThan(-1);
    expect(fill).toBeLessThan(entry.indexOf("from './server.js';"));
    expect(entry.indexOf("import '../instrument.js';")).toBeLessThan(fill);
  });
});

describe('#6899 PR 4: the memory-only refusals are the full server\'s, less the modules above', () => {
  it('the full mapping list is the memory-only list in its order, with four upper entries added', () => {
    const lower = new Set(MEMORY_ONLY_CLIENT_ERROR_MAPPINGS);
    expect(CLIENT_ERROR_MAPPINGS.filter((m) => lower.has(m))).toEqual([...MEMORY_ONLY_CLIENT_ERROR_MAPPINGS]);
    // The counts are read off the files, not typed here: every entry the memory-only file exports is in its list, and the
    // full server's own entries are the `mapping(` calls written in `clientErrorMappings.ts` itself.
    const written = Object.values(memoryOnlyMappings).filter((v): v is ClientErrorMapping => typeof v === 'object' && v !== null && !Array.isArray(v));
    expect(new Set(written)).toEqual(lower);
    expect(MEMORY_ONLY_CLIENT_ERROR_MAPPINGS).toHaveLength(written.length);
    const upper = readFileSync(join(COMPOSITION, 'api/graphql/clientErrorMappings.ts'), 'utf8').match(/^ {2}mapping\($/gm)?.length ?? 0;
    expect(upper).toBeGreaterThan(0);
    expect(CLIENT_ERROR_MAPPINGS.filter((m) => !lower.has(m))).toHaveLength(upper);
  });

  it('answers a federated URN with the same tool refusal as the full server', () => {
    let error: unknown;
    try { parseUrn('hrn:node:example.com:mem:loc@elsewhere.example'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(UrnParseError);
    expect(shared.isFederationRefusal(error)).toBe(true);
    const lower = memoryOnlyToolRefusal(error);
    expect(lower).not.toBeNull();
    expect(lower).toEqual(moduleToolRefusal(error));
    expect(memoryOnlyToolRefusal(new Error('something else'))).toBeNull();
  });

  it('fed judges with the recogniser it moved to shared', () => {
    expect(fed.isFederationRefusal).toBe(shared.isFederationRefusal);
    expect(fed.FEDERATION_CODE).toBe(shared.FEDERATION_CODE);
    expect(fed.FEDERATION_REASON).toBe(shared.FEDERATION_REASON);
  });
});
