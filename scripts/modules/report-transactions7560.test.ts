import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * #7560 (and #7556 item 3): at the breadth bound (128 paths per binding) a marker (a path ending `!`: a property known
 * not to be the client) must never take the place of a real client path, because that loses a write.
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
  const root = mkdtempSync(join(tmpdir(), 'tx7560-'));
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

const deep = (n: number) => Array.from({ length: n }, (_, i) => `p${i}: { deep: tx }`).join(', ');
const wide = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => `${prefix}${i}: tx`).join(', ');

describe('#7560 a marker never evicts a real client path', () => {
  it('keeps the write through p0.deep when a non-client value arrives after 128 deeper real paths', () => {
    const inv = runCli(`const other = { y: 1 }; const o = { ${deep(128)}, x: other }; await o.p0.deep.user.create({ data: {} });`);
    expect(inv.roots[0].writes).toEqual(['User']);
    // The marker is the one given up.
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ binding: 'o', reason: 'paths per binding', path: 'x.y!' })]);
  });
  it('gives the same answer for `x: other.y` and `x: { y: other }`', () => {
    for (const value of ['other.y', '{ y: other }']) {
      const inv = runCli(`const other: any = { y: 1 }; const o = { ${deep(128)}, x: ${value} }; await o.p0.deep.user.create({ data: {} });`);
      expect(inv.roots[0].writes, value).toEqual(['User']);
    }
  });
  it('a real path still takes the place of a marker that holds a slot', () => {
    const inv = runCli(`const other = { y: 1 }; const o = { x: other, ${wide(128)} }; await o.p127.user.create({ data: {} });`);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'x.y!' })]);
  });
});

describe('#7560 the other branches of the eviction at the bound', () => {
  it('a marker shorter than a held real path is displaced by a shorter real path, not the real path (red on main: the old rule evicts the longest, `d.e`)', () => {
    const inv = runCli(`const other = { y: 1 }; const o = { ${wide(126)}, d: { e: tx }, m: other.y, r: tx }; await o.d.e.user.create({ data: {} });`);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'm!' })]);
  });
  it('branch coverage, not a regression pin: a real path longer than every real path held, with no marker held, is not admitted', () => {
    const inv = runCli(`const o = { ${wide(128)}, z: { a: tx } };`);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'z.a' })]);
  });
  // `m: other.y` holds `m!` (1 segment). `n: nest` holds `n.a.b.y!` (4 segments) and each of its prefixes, `n.a.b!`, `n.a!` and `n!`, so five markers
  // are held. 123 real paths and those five fill the bound, and the real path `r` is the one that arrives at it. The longest marker, `n.a.b.y!`, is
  // the one given up, whichever of `m` and `n` was found first: replacing `longestOf(markers)` with the first marker held turns the first order red,
  // with the last turns both red. (With fewer real paths a marker reaches the bound itself, or a prefix has already displaced the longer marker, so
  // `r` would meet two markers of one length: the tie rule, not the length rule.)
  for (const [order, held] of [
    ['the short marker found first', 'm: other.y, n: nest'],
    ['the long marker found first', 'n: nest, m: other.y'],
  ] as const) {
    it(`with two markers of different lengths held, a real path takes the place of the longest marker (${order})`, () => {
      const inv = runCli(`const other = { y: 1 }; const nest = { a: { b: other } }; const o = { ${wide(123)}, ${held}, r: tx }; await o.r.user.create({ data: {} });`);
      expect(inv.roots[0].writes).toEqual(['User']);
      expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'n.a.b.y!' })]);
    });
  }
  it('a marker is not admitted when a marker as long is held, and no real path is given up for it', () => {
    // 127 real paths and two markers of the same length: one marker goes (the entry names it; which of the two is the tie rule's), never a real one.
    const inv = runCli(`const other = { y: 1 }; const o = { ${wide(127)}, n: other, m: other };`);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: expect.stringMatching(/^[mn]\.y!$/) })]);
  });
});

describe('#7560 which of two equally long paths is evicted', () => {
  it('a shorter path evicts the first-discovered of the longest (ties keep the earliest-discovered path out)', () => {
    // 126 one-segment paths, then a.deep and b.deep are both two segments (128 in all); `direct` is shorter than both and arrives last.
    const inv = runCli(`const o = { ${wide(126, 'q')}, a: { deep: tx }, b: { deep: tx }, direct: tx };`);
    expect(inv.truncatedPaths).toEqual([expect.objectContaining({ path: 'a.deep' })]);
  });
});
