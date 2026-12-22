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
import { dirname, join, posix, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const src = new URL('../../', import.meta.url).pathname;
const PLATFORM_CALL = 'modules/platform/lib/workerWriteNeeds.ts';
const WORKER = 'modules/platform/api/graphql/schema/resolvers.worker.ts';
const ROSTER = 'modules/proj/api/graphql/schema/resolvers.agentTaskMatching.ts';
const TEAM_VIEW = 'modules/team/lib/workerTerminal.js';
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

/**
 * #7876: the scans below used to strip the comments of every file in every test, which took about 3.5 s a test on an
 * idle machine and passed the 5 s default on a loaded CI shard. Now a file is stripped only when its raw text holds the
 * name a test looks for (a file whose text lacks the name can hold no call, import or mention of it, so nothing is
 * missed), and at most once.
 */
const stripped = new Map<string, string>();
const codeOf = (file: { name: string; body: string }): string => {
  let out = stripped.get(file.name);
  if (out === undefined) stripped.set(file.name, (out = code(file.body)));
  return out;
};
/** The files whose raw text holds `name`: every file that could name it in code. */
const holding = (name: string) => files.filter((f) => f.body.includes(name));
/** Room for reading a few files on a loaded shard; the scans no longer touch the whole tree. */
const SCAN_TIMEOUT_MS = 30_000;

/**
 * The text without its comments, so a comment that mentions a name is no caller. Strings stay (none of these names is in
 * one). The TypeScript scanner tells a comment from a `/*` or `//` inside a string, a template or a line comment, which a
 * regex pass cannot; a regex literal is not told apart from a division, and none is in these files' calls.
 */
function code(body: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, body);
  const templates: number[] = []; // open `${` braces, per template being scanned
  let out = '';
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.TemplateHead) templates.push(0);
    else if (kind === ts.SyntaxKind.OpenBraceToken && templates.length > 0) templates[templates.length - 1]!++;
    else if (kind === ts.SyntaxKind.CloseBraceToken && templates.length > 0) {
      if (templates[templates.length - 1] === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === ts.SyntaxKind.TemplateTail) templates.pop();
      } else templates[templates.length - 1]!--;
    }
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) continue;
    out += scanner.getTokenText();
  }
  return out;
}

/** Whether `body`, the source of `name` (a path from `src/`), imports `target` (a path from `src/`), by a relative or a rooted specifier. */
function imports(name: string, body: string, target: string, stripped = code(body)): boolean {
  for (const [, specifier] of stripped.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bexport\s*\*\s*from\s*)['"]([^'"]+)['"]/g)) {
    const resolved = specifier!.startsWith('.') ? posix.join(dirname(name), specifier!) : specifier!;
    if (resolved === target || resolved.endsWith(`/${target}`)) return true;
  }
  return false;
}

describe("#7542 the roster's terminal field and platform's workerTerminalView have no caller that could forget to await them", () => {
  it("platform's workerTerminalView is called by the two field resolvers only, once each, and they hand its promise to GraphQL", () => {
    const callers: Record<string, number> = {};
    for (const file of holding('workerTerminalView')) {
      const { name, body } = file;
      if (name === PLATFORM_CALL) continue; // its definition, which only asks the slot
      // A file that takes the name from platform's call file (an import, a re-export or an import()).
      if (!imports(name, body, PLATFORM_CALL.replace(/\.ts$/, '.js'), codeOf(file)) || !/\bworkerTerminalView\b/.test(codeOf(file))) continue;
      callers[name] = (codeOf(file).match(/\bworkerTerminalView\s*\(/g) ?? []).length;
    }
    expect(callers).toEqual({ [WORKER]: 1, [ROSTER]: 1 });
    // Each call is the field resolver's whole answer: returned as it is, never read on.
    const worker = files.find((f) => f.name === WORKER)!.body;
    expect(worker).toMatch(/\n\s*return\s+workerTerminalView\(worker\.terminal\);\n/);
    const roster = files.find((f) => f.name === ROSTER)!.body;
    expect(roster).toMatch(/\n\s*terminal:\s*\(r: RosterRow\)\s*=>\s*workerTerminalView\(r\.terminal\),\n/);
  }, SCAN_TIMEOUT_MS);

  it("team's own workerTerminalView is reached by the slot's two fillers only (the server's and the test setup's)", () => {
    const importers = holding('workerTerminalView')
      .filter((file) => imports(file.name, file.body, TEAM_VIEW, codeOf(file)) && /\bworkerTerminalView\b/.test(codeOf(file)))
      .map(({ name }) => name);
    expect(importers.sort()).toEqual(['composition/hooks.ts', 'composition/test/fillAboveCore.ts']);
  }, SCAN_TIMEOUT_MS);

  it('the resolver map\'s TeamRosterEntry is named in code only where it is defined', () => {
    const naming = holding('TeamRosterEntry').filter((file) => file.name !== SDL && /\bTeamRosterEntry\b/.test(codeOf(file))).map(({ name }) => name);
    expect(naming).toEqual([ROSTER]);
    const roster = code(files.find((f) => f.name === ROSTER)!.body);
    expect(roster.match(/\bTeamRosterEntry\b/g)).toHaveLength(1);
    expect(roster).toMatch(/\n {2}TeamRosterEntry: \{\n/);
  }, SCAN_TIMEOUT_MS);
});

describe('the pin\'s own readers (#7747)', () => {
  it('code() drops comments but not code after a `/*` inside a string, a template or a line comment', () => {
    const body = [
      "const glob = 'modules/*'; workerTerminalView(a);",
      '// see modules/* here',
      'workerTerminalView(b); /* block */ workerTerminalView(c);',
      'const t = `x ${ {a: 1}.a } /* y */`; workerTerminalView(d);',
      '/* workerTerminalView(gone); */',
    ].join('\n');
    const out = code(body);
    expect(out.match(/workerTerminalView\(/g)).toHaveLength(4);
    expect(out).not.toContain('gone');
    expect(out).not.toContain('see modules');
    expect(out).toContain('/* y */'); // inside a template string: text, not a comment
  });

  it('code() counts the braces of an object inside a `${ }`, so a comment after it is still dropped (#7805 L-2)', () => {
    const out = code('const t = `a ${ {k: 1}.k /* gonecomment */ } b`; keep(1);');
    expect(out).not.toContain('gonecomment');
    expect(out).toContain('keep(1)');
    expect(out).toContain('b`'); // the template's own tail survives
  });

  it('imports() resolves a relative specifier against the importing file, and still takes a rooted one', () => {
    const target = 'modules/team/lib/workerTerminal.js';
    expect(imports('modules/team/api/x.ts', "import { a } from '../lib/workerTerminal.js';", target)).toBe(true);
    expect(imports('modules/team/lib/x.ts', "export * from './workerTerminal.js';", target)).toBe(true);
    expect(imports('modules/team/lib/x.ts', "const m = await import('./workerTerminal.js');", target)).toBe(true);
    expect(imports('composition/hooks.ts', "import { a } from '../modules/team/lib/workerTerminal.js';", target)).toBe(true);
    expect(imports('modules/proj/lib/x.ts', "import { a } from './workerTerminal.js';", target)).toBe(false);
    expect(imports('modules/team/lib/x.ts', "// import { a } from './workerTerminal.js';", target)).toBe(false);
  });

  it('imports() takes a rooted specifier, with or without a prefix before the path from src/, and not a longer name (#7805 L-1)', () => {
    const target = 'modules/team/lib/workerTerminal.js';
    expect(imports('x.ts', "import { a } from 'modules/team/lib/workerTerminal.js';", target)).toBe(true);
    expect(imports('x.ts', `import { a } from 'src/${target}';`, target)).toBe(true);
    expect(imports('x.ts', `import { a } from 'xmodules/team/lib/workerTerminal.js';`, target)).toBe(false);
    expect(imports('x.ts', "import { a } from 'modules/team/lib/other.js';", target)).toBe(false);
  });
});
