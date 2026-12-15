// #6160 (p03f2): the preload resolves the MCP registry seam inside the repository. Before the fix its import climbed
// one directory too far (`../../../src/...` from scripts/diagnose/ is outside the checkout), the import's rejection
// was swallowed, and every sample read `mcp: 'not sampled'`. This is a real process: tsx registered, the preload
// loaded, a stand-in entry named index.ts kept alive for a few samples.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

test('after tsx is registered the preload samples the MCP registry, not "not sampled"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'diag-6160-'));
  try {
    // The preload acts only when argv[1] ends in index.ts; this one idles long enough for the lazy import and samples.
    const entry = join(dir, 'index.ts');
    writeFileSync(entry, 'setTimeout(() => {}, 6000);\n');
    const samples = join(dir, 'samples.jsonl');
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(here, 'preload.mjs'), entry], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, DIAG_SAMPLES_PATH: samples, DIAG_SAMPLE_MS: '200', HADRON_DIAG_KEY: 'synthetic-not-a-key' },
    });
    expect(r.status, r.stderr).toBe(0);
    const rows = readFileSync(samples, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.kind === 'sample');
    expect(rows.length).toBeGreaterThan(0);
    const sampled = rows.filter((o) => typeof o.mcp === 'object' && o.mcp !== null);
    expect(sampled.length, `mcp values: ${JSON.stringify(rows.map((o) => o.mcp))}`).toBeGreaterThan(0);
    expect(sampled[0].mcp).toMatchObject({ sessions: 0, inFlight: 0 });
    // #5845: the sessionless in-flight counters are sampled too, as counts only.
    const sl = rows.filter((o) => typeof o.sessionless === 'object' && o.sessionless !== null);
    expect(sl.length, `sessionless values: ${JSON.stringify(rows.map((o) => o.sessionless))}`).toBeGreaterThan(0);
    expect(sl[0].sessionless).toEqual({ inFlight: 0, principals: 0, maxPerPrincipal: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

// scripts/modules/check-slot-readers.mjs exempts the preload because it loads the server's modules only inside the
// server's own process, which composes itself. That holds while every load of a src/ file sits under this condition.
test('the preload loads src/ files only inside its test for the server entry (the slot-reader exemption rests on it)', () => {
  const file = ts.createSourceFile('preload.mjs', readFileSync(join(here, 'preload.mjs'), 'utf8'), ts.ScriptTarget.Latest, true);
  const ENTRY_TEST = String.raw`/index\.ts$/.test(process.argv[1] ?? '') || process.argv.includes('src/composition/index.ts')`;
  const guarded = file.statements.filter((s) => ts.isIfStatement(s) && s.expression.getText(file) === ENTRY_TEST).map((s) => s.thenStatement);
  expect(guarded).toHaveLength(1);
  const loads = [];
  const visit = (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) loads.push(n);
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || /^(?:require|createRequire)$/.test(n.expression.getText(file)))) loads.push(n);
    ts.forEachChild(n, visit);
  };
  visit(file);
  // A load that is not a plain literal naming a node: builtin or a sibling counts as a load of src/.
  const target = (n) => { const s = n.moduleSpecifier ?? n.arguments[0]; return s && ts.isStringLiteralLike(s) ? s.text : null; };
  const ofSrc = loads.filter((n) => !/^(?:node:|\.\/[\w.-]+$)/.test(target(n) ?? ''));
  // #5845: the sessionless in-flight counters are a second seam, under the same guard.
  // #5845: each seam is tried at the checkout depth (scripts/diagnose/) and then at the staged depth (scripts/e2e/diagnose/).
  expect(ofSrc.map(target)).toEqual(['../../src/composition/mcp/server.ts', '../../../src/composition/mcp/server.ts',
    '../../src/composition/mcp/sessionlessInFlight.ts', '../../../src/composition/mcp/sessionlessInFlight.ts']);
  for (const n of ofSrc) expect(n.pos >= guarded[0].pos && n.end <= guarded[0].end, n.getText(file)).toBe(true);
});
