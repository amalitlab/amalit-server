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
  'appMemberSplitChatbotValues6332.test.ts': 'its fence case pins the typed SPLIT_TABLES_BUSY refusal on chatbot_values (#6332 A6), which the wrapper would re-wrap',
};

/** The executor module as a test imports it: either quote style, with or without the `.js`. */
const EXECUTOR = `['"]\\./appMemberSplitExecutor(?:\\.js)?['"]`;
const NAMED_IMPORT = new RegExp(`import\\s*(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*${EXECUTOR}`, 'g');
const NAMESPACE_IMPORT = new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)\\s*from\\s*${EXECUTOR}`, 'g');
const escaped = (name: string) => name.replace(/\./g, '\\.');

/**
 * The problems in one test file's source: an unwrapped use of the imported apply, an import with no wrapper call, or a mention
 * of the apply with no executor import that parses (a re-exporting helper, a dynamic import, a spelling this scan cannot read).
 */
export function rawApplyProblems(src: string): string[] {
  // Each way the apply can be bound: its own or an aliased name (named import), or `<namespace>.applyMemberSplitGroup`.
  const bound: Array<{ name: string; statement: string }> = [];
  for (const m of src.matchAll(NAMED_IMPORT)) {
    const binding = /\bapplyMemberSplitGroup(?:\s+as\s+(\w+))?/.exec(m[1]);
    if (binding) bound.push({ name: binding[1] ?? 'applyMemberSplitGroup', statement: m[0] });
  }
  for (const m of src.matchAll(NAMESPACE_IMPORT)) bound.push({ name: `${m[1]}.applyMemberSplitGroup`, statement: m[0] });
  if (bound.length === 0) {
    return /\bapplyMemberSplitGroup\b/.test(src) ? ['mentions applyMemberSplitGroup but no import from ./appMemberSplitExecutor parses'] : [];
  }
  const problems: string[] = [];
  for (const { name, statement } of bound) {
    const rest = src.replace(statement, '');
    const uses = [...rest.matchAll(new RegExp(`(?<![\\w.])${escaped(name)}\\b`, 'g'))];
    const wrapped = [...rest.matchAll(new RegExp(`withSplitRefusalReport\\(\\s*${escaped(name)}\\b`, 'g'))];
    if (wrapped.length === 0) problems.push(`imports ${name} but never calls withSplitRefusalReport(${name}, …)`);
    if (uses.length > wrapped.length) problems.push(`uses ${name} outside withSplitRefusalReport(…)`);
  }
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

  // #9536: the executor import in any spelling is parsed, and a file that mentions the apply with no import that parses is a problem.
  // The sources are built from parts: written whole, the repository's line scanner (#6962) would count them as this file's imports.
  const named = (spec: string, binding = 'applyMemberSplitGroup') => ['import', `{ ${binding} }`, 'from', spec].join(' ') + ';\n';
  const namespace = (spec: string) => ['import', '* as exec', 'from', spec].join(' ') + ';\n';
  const call = 'await applyMemberSplitGroup(db, i);';
  const wrapped = 'const apply = withSplitRefusalReport(applyMemberSplitGroup, T);';

  it('reads the import in double quotes, with no .js, and as a namespace', () => {
    expect(rawApplyProblems(named('"./appMemberSplitExecutor.js"') + call)).not.toEqual([]);
    expect(rawApplyProblems(named("'./appMemberSplitExecutor'") + call)).not.toEqual([]);
    expect(rawApplyProblems(namespace("'./appMemberSplitExecutor.js'") + 'await exec.applyMemberSplitGroup(db, i);')).not.toEqual([]);
  });

  it('passes each spelling when the apply is wrapped', () => {
    expect(rawApplyProblems(named('"./appMemberSplitExecutor"') + wrapped)).toEqual([]);
    expect(rawApplyProblems(namespace("'./appMemberSplitExecutor'") + 'const apply = withSplitRefusalReport(exec.applyMemberSplitGroup, T);')).toEqual([]);
    expect(rawApplyProblems(namespace('"./appMemberSplitExecutor.js"') + 'const apply = withSplitRefusalReport(exec.applyMemberSplitGroup, T);')).toEqual([]);
  });

  it('fails a file that mentions the apply but has no import that parses', () => {
    // A re-exporting helper and a dynamic import both leave the apply unchecked.
    expect(rawApplyProblems(named("'./splitHelpers.js'") + call)).not.toEqual([]);
    expect(rawApplyProblems(['const { applyMemberSplitGroup } = await', 'import', "('./appMemberSplitExecutor.js');"].join(' '))).not.toEqual([]);
  });
});
