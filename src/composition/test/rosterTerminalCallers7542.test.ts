/**
 * hadron-server#7542 (F2 of #7509's blind review): since #6891 (slice 27 of #6864) the roster's terminal field
 * (`TeamRosterEntry.terminal`, `proj`'s `resolvers.agentTaskMatching.ts`) answers through `platform`'s slot `workerTerminal`,
 * so it returns a PROMISE, as `Worker.terminal` already did. GraphQL awaits a field's answer, so a client sees no
 * difference; a source file that called either one directly and used the answer as it comes would read a pending promise.
 *
 * This pin holds who calls them, by reading the source (as the importer lists of `platformTeamSlots6883.test.ts` do):
 *
 * - `platform`'s `workerTerminalView` (`platform/lib/workerWriteNeeds.ts`, the asynchronous call through the slot) is
 *   called by the two field resolvers and nowhere else;
 * - the resolver map's `TeamRosterEntry` is named, outside the SDL, only where it is defined, so no source file reaches
 *   for its `terminal` field.
 *
 * A new caller fails here: make it await the answer, then list it.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = new URL('../../', import.meta.url).pathname;
const PLATFORM_CALL = 'modules/platform/lib/workerWriteNeeds.ts';
const WORKER = 'modules/platform/api/graphql/schema/resolvers.worker.ts';
const ROSTER = 'modules/proj/api/graphql/schema/resolvers.agentTaskMatching.ts';
const SDL = 'composition/api/graphql/schema/typeDefs.ts';

/** Every non-test source file under `src/`, by its path from `src/` with `/` separators. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== 'generated' && entry !== 'node_modules') out.push(...sourceFiles(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(path);
  }
  return out;
}
const files = sourceFiles(src).map((file) => ({ name: relative(src, file).split(sep).join('/'), body: readFileSync(file, 'utf8') }));

/** The text without its comments, so a comment that mentions a name is no caller. Strings stay (none of these names is in one). */
const code = (body: string): string => body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

describe("#7542 the roster's terminal field and platform's workerTerminalView have no caller that could forget to await them", () => {
  it("platform's workerTerminalView is called by the two field resolvers only, once each, and they hand its promise to GraphQL", () => {
    const callers: Record<string, number> = {};
    for (const { name, body } of files) {
      if (name === PLATFORM_CALL) continue; // its definition, which only asks the slot
      // A file that takes the name from platform's call file (an import, a re-export or an import()).
      if (!/['"][^'"]*\/workerWriteNeeds\.js['"]/.test(body) || !/\bworkerTerminalView\b/.test(code(body))) continue;
      callers[name] = (code(body).match(/\bworkerTerminalView\s*\(/g) ?? []).length;
    }
    expect(callers).toEqual({ [WORKER]: 1, [ROSTER]: 1 });
    // Each call is the field resolver's whole answer: returned as it is, never read on.
    const worker = files.find((f) => f.name === WORKER)!.body;
    expect(worker).toContain('      return workerTerminalView(worker.terminal);\n');
    const roster = files.find((f) => f.name === ROSTER)!.body;
    expect(roster).toContain('    terminal: (r: RosterRow) => workerTerminalView(r.terminal),\n');
  });

  it("team's own workerTerminalView is reached by the slot's two fillers only (the server's and the test setup's)", () => {
    const importers = files
      .filter(({ body }) => /['"][^'"]*\/team\/lib\/workerTerminal\.js['"]/.test(body) && /\bworkerTerminalView\b/.test(code(body)))
      .map(({ name }) => name);
    expect(importers.sort()).toEqual(['composition/hooks.ts', 'composition/test/registerHooks.ts']);
  });

  it('the resolver map\'s TeamRosterEntry is named in code only where it is defined', () => {
    const naming = files.filter(({ name, body }) => name !== SDL && /\bTeamRosterEntry\b/.test(code(body))).map(({ name }) => name);
    expect(naming).toEqual([ROSTER]);
    const roster = code(files.find((f) => f.name === ROSTER)!.body);
    expect(roster.match(/\bTeamRosterEntry\b/g)).toHaveLength(1);
    expect(roster).toMatch(/\n {2}TeamRosterEntry: \{\n/);
  });
});
