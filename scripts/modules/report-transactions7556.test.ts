import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * #7556 (from the blind review of #7541): what the breadth bound's shorter-wins swap does at its edges: that it ends on a
 * cycle, what an evicted path leaves behind, what a `key!` marker does to a real path, and how a dotted key is shown.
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

function runCli(declarations: string, options: { json?: boolean; extra?: Record<string, string> } = {}) {
  const json = options.json ?? true;
  const root = mkdtempSync(join(tmpdir(), 'tx7556-'));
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

const through = (name: string, depth: number) => `${name}${Array.from({ length: depth }, (_, i) => `.k${i + 1}`).join('')}`;
const wide = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => `${prefix}${i}: tx`).join(', ');

const deep = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i}: { deep: tx }`).join(', ');
const write = (path: string) => `await ${path}.user.create({ data: {} });`;

describe('#7556 (1) the swap ends on a cycle at the bound', () => {
  it.each([
    ['a binding re-fed from itself', `var a = { ${wide(127)}, child: a };`],
    ['a binding re-fed from a second binding after it is full', `var a = { ${wide(127)}, child: b }; var b = { next: a, tx };`],
    ['a full binding whose shorter path arrives from the cycle', `var a = { ${deep(127)}, loop: b }; var b = { direct: tx, back: a };`],
    ['two full bindings feeding each other', `var a = { ${wide(128)}, other: b }; var b = { ${wide(128, 'q')}, other: a };`],
  ])('terminates and reports the omission: %s', (_name, declarations) => {
    const inv = runCli(`${declarations} ${write('tx')}`);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'paths per binding' })]));
  });
  it('reports a binding fed by a cycle once for the reason, however many paths the cycle offers it', () => {
    const inv = runCli(`var a = { ${deep(127)}, direct: b }; var b = { tx, back: a };`);
    expect(inv.truncatedPaths.filter((t: any) => t.binding === 'a' && t.reason === 'paths per binding')).toHaveLength(1);
  });
});

describe('#7556 (2) what an evicted path leaves behind', () => {
  // `o` is full with p0.deep (two segments) among 127 one-segment paths in the first pass. `...z` adds nothing yet (z is declared
  // after it), so the shorter path `direct` arrives in the second pass and evicts p0.deep. A spread, not a property, because a
  // property holding no client is a marker, and a path that arrives takes a marker's slot before a real path's (#7560).
  // `y` was read from `o.p0.deep` in the first pass, before the eviction.
  const declarations = `var o = { p0: { deep: tx }, ${wide(127, 'q')}, ...z }; const y = o.p0.deep; var z = { direct: tx };`;
  it('a binding derived before the eviction keeps what it derived: a write through it is reported', () => {
    const inv = runCli(`${declarations} ${write('y')}`);
    expect(inv.roots[0].writes).toEqual(['User']);
  });
  it('a write through the omitted path itself is not reported, and the omission is disclosed', () => {
    const inv = runCli(`${declarations} ${write('o.p0.deep')}`);
    expect(inv.roots[0].writes).toEqual([]);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ binding: 'o', reason: 'paths per binding', path: 'p0.deep' })]);
  });
  it('a derived binding is not itself reported as truncated: only `o` is disclosed', () => {
    const inv = runCli(`${declarations} ${write('y')}`);
    expect(inv.truncatedPaths.map((t: any) => t.binding)).toEqual(['o']);
  });
});

describe('#7556 (3) a `key!` marker at the bound', () => {
  it('does not evict a real path: a write through the longer real path is still reported', () => {
    // 128 two-segment real paths, then a marker (`m: 1` holds no client) of one segment, which is shorter.
    const inv = runCli(`const o = { ${deep(128)}, m: 1 }; ${write('o.p0.deep')}`);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ binding: 'o', reason: 'paths per binding', path: 'm!' })]);
  });
  it('two markers do not evict two real paths either', () => {
    const inv = runCli(`const o = { ${deep(127)}, m: 1, n: 1 }; ${write('o.p0.deep')}`);
    expect(inv.roots[0].writes).toEqual(['User']);
    // 127 real paths and the marker m! fill the 128; the marker n! is the one omitted.
    expect(inv.truncatedPaths.map((t: any) => t.path)).toEqual(['n!']);
  });
});

describe('#7556 (4) the displayed path of a dotted key', () => {
  // The one path the bound omitted; a test that finds more than one fails here and does not read whichever came first.
  const omitted = (declarations: string) => {
    const paths = runCli(declarations).truncatedPaths.map((t: any) => t.path);
    expect(paths).toHaveLength(1);
    return paths[0];
  };
  it('shows the key `a.b` as one bracketed segment, apart from the two segments a then b', () => {
    const dotted = omitted(`const o = { ${wide(128)}, 'a.b': { k: tx } };`);
    const plain = omitted(`const o = { ${wide(128)}, a: { b: { k: tx } } };`);
    expect(plain).toBe('a.b.k');
    expect(dotted).toBe('["a.b"].k');
    expect(dotted).not.toBe(plain);
  });
  it('shows a dotted key below plain segments as o.x["a.b"]', () => {
    expect(omitted(`const o = { ${wide(128)}, x: { 'a.b': { k: tx } } };`)).toBe('x["a.b"].k');
  });
  it('escapes a double quote and a backslash in a dotted key, as JSON does (#7725)', () => {
    expect(omitted(`const o = { ${wide(128)}, 'a"b.c': { k: tx } };`)).toBe('["a\\"b.c"].k');
    expect(omitted(`const o = { ${wide(128)}, 'a\\\\b.c': { k: tx } };`)).toBe('["a\\\\b.c"].k');
  });
});
