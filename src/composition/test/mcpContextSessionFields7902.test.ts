/**
 * #7902 (#7927): every MCP tool context
 * takes its session through `mcpContextSessionFields(auth)` (auth/mcp/requestSession.ts), which keeps a pure App key's
 * refused binding and its `initialize` session. A context that copies `sessionId: auth.sessionId ?? undefined` by hand
 * drops `sessionBindingRefused`, so a refused key's call would read as unbound.
 *
 * One table over the files that build tool contexts, read as source (a pin, not a runtime test per tool). Mutant: any one
 * spread below turned back into a raw copy turns this red twice (the count and the scan). #8164 item 7: the scan reads
 * every subdirectory of an `mcp/` directory, reads each file whole (a wrapped copy is found), and catches the copy spelled
 * `?? null` or by destructuring too; a line that is none of the contexts says so in `NOT_A_CONTEXT`.
 */
import { readFileSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

/** Each file that builds an MCP tool context, and how many contexts it spreads the session fields into. */
const SPREADS: Array<[file: string, count: number]> = [
  ['composition/mcp/server.ts', 1], // #46 slice 4: the other nine moved with the disabled team-cut tools (same ten in all)
  ['composition/mcp/resumeAndCastTools.ts', 3],
  ['composition/mcp/teamChatTools.ts', 1],
  ['composition/mcp/workerRosterTools.ts', 3],
  ['composition/mcp/workRecordTools.ts', 2],
  ['composition/mcp/sessionTools.ts', 2], // #46 slice 2: amalit_start_session and amalit_end_session moved here from server.ts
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
/**
 * The hand copies of the session a tool context takes from `auth`: the one the helper replaced (`sessionId: auth.sessionId
 * ?? undefined`), the same with `?? null`, and a destructuring of `sessionId` out of `auth`. A bare `sessionId:
 * auth.sessionId` elsewhere feeds a gate's ask, not a context, and is not matched.
 */
const RAW_COPY = new RegExp([
  String.raw`\bsessionId:\s*auth\.sessionId\s*\?\?\s*(?:undefined|null)\b`,
  String.raw`\{[^}]*\bsessionId\b[^}]*\}\s*=\s*auth\b`,
].join('|'));

/**
 * A match of RAW_COPY that is not an MCP tool context, with the reason. Each line is the file and the exact text, so a
 * second copy in the same file is still found.
 */
const NOT_A_CONTEXT: Array<[file: string, line: string, why: string]> = [
  ['composition/mcp/runTools.ts', 'sessionId: auth.sessionId ?? null,', 'the `sessionId` column of the action-run usage event, not a tool context'],
];

/** Every source file under an MCP tool directory, subdirectories included: the composition's and each module's. */
function mcpSourceFiles(): string[] {
  const walk = (dir: string): string[] => {
    let entries: Dirent[];
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return []; }
    return entries.flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [`${dir}/${e.name}`] : []));
  };
  return ['composition/mcp', ...readdirSync(join(root, 'modules')).map((m) => `modules/${m}/mcp`)].flatMap(walk);
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The hand copies of the session in `file`, less those `NOT_A_CONTEXT` names. The whole text is scanned, not line by line,
 * so a copy a formatter wraps over several lines (`sessionId: auth.sessionId` then `?? undefined` on the next, or a
 * destructuring spread over lines) is found as before; a hit is compared to the allowlist with its whitespace squashed.
 */
function rawCopies(file: string, text: string = read(file)): string[] {
  const allowed = NOT_A_CONTEXT.filter(([f]) => f === file).map(([, line]) => squash(line));
  const hits = [...text.matchAll(new RegExp(RAW_COPY.source, 'g'))].map((m) => squash(m[0]));
  return hits.filter((hit) => !allowed.some((line) => line.includes(hit)));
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
    const copying = mcpSourceFiles().filter((f) => f !== 'modules/auth/mcp/requestSession.ts' && rawCopies(f).length > 0);
    expect(copying).toEqual([]);
  });

  it('the scan sees what it is for: each spelling of a hand copy matches, a gate\'s bare ask does not', () => {
    for (const copy of [
      'sessionId: auth.sessionId ?? undefined', 'sessionId: auth.sessionId ?? null,', 'const { sessionId } = auth;', 'const { userId, sessionId, appId } = auth',
      'sessionId: auth.sessionId\n  ?? undefined', 'const {\n  userId,\n  sessionId,\n} = auth;',
    ]) {
      expect(RAW_COPY.test(copy), copy).toBe(true);
    }
    for (const fine of ['sessionId: auth.sessionId', '...mcpContextSessionFields(auth)', 'const { userId } = auth;']) {
      expect(RAW_COPY.test(fine), fine).toBe(false);
    }
  });

  it('rawCopies finds a wrapped copy, and clears an allowlisted one with its whitespace squashed (#8217)', () => {
    const wrapped = 'ctx = {\n  sessionId: auth.sessionId\n    ?? undefined,\n};';
    expect(rawCopies('composition/mcp/other.ts', wrapped)).toEqual(['sessionId: auth.sessionId ?? undefined']);

    // The allowlisted line, wrapped by a formatter: cleared in its own file, still a hit in any other file.
    const [allowedFile, allowedLine] = NOT_A_CONTEXT[0];
    const wrappedAllowed = allowedLine.replace('auth.sessionId ?? null', 'auth.sessionId\n    ?? null');
    expect(wrappedAllowed).not.toBe(allowedLine);
    expect(rawCopies(allowedFile, `x = {\n  ${wrappedAllowed}\n};`)).toEqual([]);
    expect(rawCopies('composition/mcp/other.ts', `x = {\n  ${wrappedAllowed}\n};`)).toEqual(['sessionId: auth.sessionId ?? null']);
  });

  it('every NOT_A_CONTEXT line still exists in its file (a stale entry is removed)', () => {
    for (const [file, line] of NOT_A_CONTEXT) expect(read(file).split('\n').map((l) => l.trim()), `${file}: ${line}`).toContain(line);
  });
});
