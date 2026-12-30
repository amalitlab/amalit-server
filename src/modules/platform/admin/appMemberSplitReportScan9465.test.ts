/**
 * amalit-server#9465: a split test that calls the raw `applyMemberSplitGroup` gets no lock-holder report on a SPLIT_TABLES_BUSY
 * (#9356). This source scan holds the convention: every `appMemberSplit*.test.ts` that imports the apply must call it only through
 * `withSplitRefusalReport`, except the files named in {@link RAW_APPLY_ALLOWED}.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** Files that call the raw apply on purpose, each with its reason. */
const RAW_APPLY_ALLOWED: Record<string, string> = {
  'appMemberSplitTablesBusy9361.test.ts': 'pins the typed SPLIT_TABLES_BUSY refusal itself, which the wrapper would re-wrap',
};

/** The problems in one test file's source: an unwrapped use of the imported apply, or an import with no wrapper call. */
export function rawApplyProblems(src: string): string[] {
  const imp = /import\s*\{([^}]*)\}\s*from\s*'\.\/appMemberSplitExecutor\.js'/.exec(src);
  const binding = imp && /\bapplyMemberSplitGroup(?:\s+as\s+(\w+))?/.exec(imp[1]);
  if (!imp || !binding) return [];
  const name = binding[1] ?? 'applyMemberSplitGroup';
  const rest = src.replace(imp[0], '');
  const uses = [...rest.matchAll(new RegExp(`(?<![\\w.])${name}\\b`, 'g'))];
  const wrapped = [...rest.matchAll(new RegExp(`withSplitRefusalReport\\(\\s*${name}\\b`, 'g'))];
  const problems: string[] = [];
  if (wrapped.length === 0) problems.push(`imports ${name} but never calls withSplitRefusalReport(${name}, …)`);
  if (uses.length > wrapped.length) problems.push(`uses ${name} outside withSplitRefusalReport(…)`);
  return problems;
}

describe('#9465 split tests use withSplitRefusalReport', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  // This file holds synthetic sources in strings, so it does not scan itself.
  const files = readdirSync(dir).filter((f) => /^appMemberSplit.*\.test\.ts$/.test(f) && f !== basename(fileURLToPath(import.meta.url)));

  it('finds the split tests and the allow-list names only real files', () => {
    expect(files.length).toBeGreaterThan(4);
    for (const f of Object.keys(RAW_APPLY_ALLOWED)) expect(files).toContain(f);
  });

  it('no split test outside the allow-list calls the raw apply', () => {
    const bad = files.filter((f) => !(f in RAW_APPLY_ALLOWED)).flatMap((f) => rawApplyProblems(readFileSync(join(dir, f), 'utf8')).map((p) => `${f}: ${p}`));
    expect(bad).toEqual([]);
  });

  it('the allow-listed file really uses the raw apply (an entry that stops being true is removed)', () => {
    for (const f of Object.keys(RAW_APPLY_ALLOWED)) expect(rawApplyProblems(readFileSync(join(dir, f), 'utf8')).length).toBeGreaterThan(0);
  });

  it('the scan goes red on a test that imports the apply without wrapping it, and passes the wrapped shapes', () => {
    const imp = "import { applyMemberSplitGroup } from './appMemberSplitExecutor.js';\n";
    expect(rawApplyProblems(imp + 'await applyMemberSplitGroup(db, input);')).not.toEqual([]);
    const aliased = "import { applyMemberSplitGroup as raw } from './appMemberSplitExecutor.js';\n";
    expect(rawApplyProblems(aliased + 'const applyMemberSplitGroup = withSplitRefusalReport(raw, T); await raw(db, i);')).not.toEqual([]);
    expect(rawApplyProblems(aliased + 'const applyMemberSplitGroup = withSplitRefusalReport(raw, T);')).toEqual([]);
    expect(rawApplyProblems("import { previewMemberSplitGroup } from './appMemberSplitExecutor.js';")).toEqual([]);
  });
});
