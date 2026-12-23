/**
 * #7902 (#7927 P3 1, LOCAL Bronwyn issuecomment-7962548489, SECURITY Riana issuecomment-7964636372): every MCP tool context
 * takes its session through `mcpContextSessionFields(auth)` (auth/mcp/requestSession.ts), which keeps a pure App key's
 * refused binding and its `initialize` session. A context that copies `sessionId: auth.sessionId ?? undefined` by hand
 * drops `sessionBindingRefused`, so a refused key's call would read as unbound.
 *
 * One table over the files that build tool contexts, read as source (the change-manager scope: a pin, not a runtime test
 * per tool). Mutant: any one spread below turned back into the raw copy turns this red twice (the count and the scan).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

/** Each file that builds an MCP tool context, and how many contexts it spreads the session fields into. */
const SPREADS: Array<[file: string, count: number]> = [
  ['composition/mcp/server.ts', 12],
  ['modules/core/mcp/assetTools.ts', 1],
  ['modules/core/mcp/bulkWriteTools.ts', 2],
  ['modules/core/mcp/callContext.ts', 2],
  ['modules/core/mcp/commentTools.ts', 1],
  ['modules/core/mcp/memoryCreateTools.ts', 1],
  ['modules/core/mcp/nodeDataTools.ts', 1],
  ['modules/core/mcp/nodeFindTools.ts', 1],
  ['modules/core/mcp/signingTools.ts', 1],
  ['modules/platform/mcp/agentDefinitionTools.ts', 1],
  ['modules/platform/mcp/questionTools.ts', 1],
  ['modules/proj/mcp/automationTeamSnapshotGrantTools.ts', 1],
];

const SPREAD = /\.\.\.mcpContextSessionFields\(auth\)/g;
/** The hand copy the helper replaced (a bare `sessionId: auth.sessionId` elsewhere feeds a gate's ask, not a context). */
const RAW_COPY = /\bsessionId:\s*auth\.sessionId\s*\?\?\s*undefined\b/;

/** Every source file of an MCP tool directory: the composition's and each module's. */
function mcpSourceFiles(): string[] {
  const dirs = ['composition/mcp', ...readdirSync(join(root, 'modules')).map((m) => `modules/${m}/mcp`)];
  return dirs.flatMap((dir) => {
    let names: string[];
    try { names = readdirSync(join(root, dir)); } catch { return []; }
    return names.filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts')).map((n) => `${dir}/${n}`);
  });
}

describe('#7902: MCP tool contexts take the session through mcpContextSessionFields(auth)', () => {
  it.each(SPREADS)('%s spreads it into %i context(s)', (file, count) => {
    expect(read(file).match(SPREAD)?.length ?? 0).toBe(count);
  });

  it('every MCP source file that spreads it is in the table (a new one is added there)', () => {
    const spreading = mcpSourceFiles().filter((f) => read(f).match(SPREAD) !== null);
    expect(spreading.sort()).toEqual(SPREADS.map(([f]) => f).sort());
  });

  it('no MCP source file copies the session by hand, outside the helper itself', () => {
    const copying = mcpSourceFiles().filter((f) => f !== 'modules/auth/mcp/requestSession.ts' && RAW_COPY.test(read(f)));
    expect(copying).toEqual([]);
  });
});
