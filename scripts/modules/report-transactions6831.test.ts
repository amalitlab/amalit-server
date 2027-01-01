import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * #6831: the bounds on the client paths a binding may hold (depth 12, 128 paths per binding), how a bound is disclosed,
 * and the order of the disclosures. The bounds themselves are #6586 and #6812; their values do not change here.
 */
const script = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'report-transactions.mjs')).href;
const baseFiles = {
  'prisma/schema.prisma': 'model User {\n id String @id\n @@map("users")\n}\n',
  'scripts/modules/table-owners.tsv': 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\n',
  'src/shared/db.ts': 'export const db: any = {};\n',
};

/** The file the declarations sit in: they start on line 4, after three fixed lines. The fixture itself only reads, so a write is the declarations'. */
const source = (declarations: string) => `import { db } from '../../shared/db';
export async function example() {
  await db.$transaction(async (tx: any) => {
    ${declarations}
    await tx.user.findFirst();
  });
}`;
/** Where `${declarations}` begins in `source`: four spaces in. */
const FIRST_LINE = 4;
const INDENT = 4;

function runCli(declarations: string, options: { json?: boolean; extra?: Record<string, string> } = {}) {
  const json = options.json ?? true;
  const root = mkdtempSync(join(tmpdir(), 'tx6831-'));
  try {
    for (const [file, text] of Object.entries({ ...baseFiles, 'src/modules/auth/example.ts': source(declarations), ...options.extra })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const args = [fileURLToPath(script), '--root', root, ...(json ? ['--json'] : [])];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000 });
    expect(result.error?.message, `must terminate within 10 seconds: ${result.stderr}`).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return json ? JSON.parse(result.stdout) : (result.stdout as string);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** `{ k1: { k2: … { k<depth>: tx } } }`: the client at a path of `depth` segments. */
const nested = (depth: number) => {
  let out = 'tx';
  for (let i = depth; i >= 1; i--) out = `{ k${i}: ${out} }`;
  return out;
};
const through = (name: string, depth: number) => `${name}${Array.from({ length: depth }, (_, i) => `.k${i + 1}`).join('')}`;
const wide = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => `${prefix}${i}: tx`).join(', ');
const column = (declarations: string, name: string) => INDENT + declarations.indexOf(name) + 1;

describe('#6831 the two bounds are independent', () => {
  it('keeps a path of 12 segments and omits one of 13 as "path depth", under the breadth bound', () => {
    const kept = runCli(`const d12 = ${nested(12)}; await ${through('d12', 12)}.user.create({ data: {} });`);
    expect(kept.roots[0].writes).toEqual(['User']);
    expect(kept.truncatedPaths).toBeUndefined();
    const declarations = `const d13 = ${nested(13)};`;
    const cut = runCli(declarations);
    expect(cut.truncatedPaths).toEqual([
      { file: 'src/modules/auth/example.ts', line: FIRST_LINE, column: column(declarations, 'd13'), binding: 'd13', path: Array.from({ length: 13 }, (_, i) => `k${i + 1}`).join('.'), reason: 'path depth' },
    ]);
  });
  it('keeps 128 paths with no entry and omits the 129th as "paths per binding", under the depth bound', () => {
    expect(runCli(`const w = { ${wide(128)} };`).truncatedPaths).toBeUndefined();
    const declarations = `const w = { ${wide(129)} };`;
    expect(runCli(declarations).truncatedPaths).toEqual([
      { file: 'src/modules/auth/example.ts', line: FIRST_LINE, column: column(declarations, 'w'), binding: 'w', path: 'p128', reason: 'paths per binding' },
    ]);
  });
  it('a binding that hits both bounds has an entry for each, and counts as one binding', () => {
    const declarations = `const both = { ${wide(129)}, d: ${nested(13)} };`;
    const col = column(declarations, 'both');
    const inv = runCli(declarations);
    expect(inv.truncatedPaths).toEqual([
      { file: 'src/modules/auth/example.ts', line: FIRST_LINE, column: col, binding: 'both', path: `d.${Array.from({ length: 13 }, (_, i) => `k${i + 1}`).join('.')}`, reason: 'path depth' },
      { file: 'src/modules/auth/example.ts', line: FIRST_LINE, column: col, binding: 'both', path: 'p128', reason: 'paths per binding' },
    ]);
    const markdown = runCli(declarations, { json: false });
    expect(markdown).toContain('Client paths were truncated at 1 binding(s); additional paths and their accesses may be absent:');
    expect(markdown).toContain(`- \`auth/example.ts:${FIRST_LINE}:${col}\` \`both\`: path depth; omitted path \`d.${Array.from({ length: 13 }, (_, i) => `k${i + 1}`).join('.')}\` (and possibly others).`);
    expect(markdown).toContain(`- \`auth/example.ts:${FIRST_LINE}:${col}\` \`both\`: paths per binding; omitted path \`p128\` (and possibly others).`);
  });
});

describe('#6831 a shorter path is never omitted for a longer one', () => {
  const deep = (n: number) => Array.from({ length: n }, (_, i) => `p${i}: { deep: tx }`).join(', ');
  it('keeps `direct` after 128 deeper paths, whatever the order', () => {
    for (const declarations of [`const o = { ${deep(128)}, direct: tx };`, `const o = { direct: tx, ${deep(128)} };`]) {
      const inv = runCli(`${declarations} await o.direct.user.create({ data: {} });`);
      expect(inv.roots[0].writes).toEqual(['User']);
      // The binding is still over its bound: a deeper path is the one given up.
      expect(inv.truncatedPaths).toEqual([expect.objectContaining({ binding: 'o', reason: 'paths per binding', path: expect.stringMatching(/^p\d+\.deep$/) })]);
    }
  });
  it('keeps a path of the same length as one it would drop, in discovery order (a tie)', () => {
    const inv = runCli(`const o = { ${wide(129)} };`);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'p128' })]);
  });
});

describe('#6831 one entry per binding declaration and reason', () => {
  it('two same-named bindings on one line that both truncate give two entries, and count as two bindings', () => {
    const declarations = `{ const w = { ${wide(129)} }; } { const w = { ${wide(129)} }; }`;
    const first = INDENT + declarations.indexOf('w') + 1;
    const second = INDENT + declarations.lastIndexOf('w =') + 1;
    const inv = runCli(declarations);
    expect(inv.truncatedPaths.map((t: any) => [t.line, t.column, t.binding, t.reason])).toEqual([
      [FIRST_LINE, first, 'w', 'paths per binding'],
      [FIRST_LINE, second, 'w', 'paths per binding'],
    ]);
    expect(runCli(declarations, { json: false })).toContain('Client paths were truncated at 2 binding(s)');
  });
});

describe('#6831 a property key with a dot is one segment', () => {
  it('reaches `{ \'a.b\': tx }` as o["a.b"], not as o.a.b', () => {
    expect(runCli(`const o = { 'a.b': tx }; await o.a.b.user.create({ data: {} });`).roots[0].writes).toEqual([]);
    expect(runCli(`const o = { 'a.b': tx }; await o['a.b'].user.create({ data: {} });`).roots[0].writes).toEqual(['User']);
  });
  it('costs depth 1: a key of 13 dotted parts is kept, and used as o["…"] records the write', () => {
    const key = Array.from({ length: 13 }, (_, i) => `x${i + 1}`).join('.');
    const inv = runCli(`const o = { '${key}': tx }; await o['${key}'].user.create({ data: {} });`);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toBeUndefined();
  });
  it('a dotted key under 11 plain segments is 12 deep, and one more plain segment is 13', () => {
    const key = 'a.b.c';
    const at = (plain: number) => `const o = ${nested(plain).replace('tx', `{ '${key}': tx }`)};`;
    expect(runCli(at(11)).truncatedPaths).toBeUndefined();
    expect(runCli(at(12)).truncatedPaths).toEqual([expect.objectContaining({ binding: 'o', reason: 'path depth' })]);
  });
});

describe('#6831 the disclosures are in code-unit order', () => {
  it('puts `B` before `a` when `B` comes first on the line, and an upper-case file name before a lower-case one', () => {
    const declarations = `const B = { ${wide(129)} }; const a = { ${wide(129)} };`;
    expect(runCli(declarations).truncatedPaths.map((t: any) => t.binding)).toEqual(['B', 'a']);
    // `localeCompare` puts `a.ts` before `B.ts`; by code unit `B` (66) is before `a` (97).
    const decl = `const w = { ${wide(129)} };`;
    const inv = runCli(decl, { extra: { 'src/modules/auth/a.ts': source(decl), 'src/modules/auth/B.ts': source(decl) } });
    expect(inv.truncatedPaths.map((t: any) => t.file)).toEqual(['src/modules/auth/B.ts', 'src/modules/auth/a.ts', 'src/modules/auth/example.ts']);
  });
});
