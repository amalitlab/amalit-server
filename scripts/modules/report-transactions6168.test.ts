import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Each case below starts a Node subprocess that may take up to 10 seconds: the describes that do so allow 15.
const SUBPROCESS_TIMEOUT = { timeout: 15_000 };

const script = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'report-transactions.mjs')).href;
const files = {
  'prisma/schema.prisma': 'model User {\n id String @id\n @@map("users")\n}\n',
  'scripts/modules/table-owners.tsv': 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\n',
  'src/shared/db.ts': 'export const db: any = {};\n',
};

function runInventory(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'tx6168-'));
  try {
    for (const [file, text] of Object.entries({ ...files, 'src/modules/auth/example.ts': body })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const source = `import { buildTransactionInventory } from ${JSON.stringify(script)}; console.log(JSON.stringify(buildTransactionInventory(process.argv[1])));`;
    const result = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', source, root], { encoding: 'utf8', timeout: 10_000 });
    expect(result.error?.message, `inventory must finish within 10 seconds: ${result.stderr}`).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The one root the example opens, whatever `inner` does inside its callback. */
function rootOf(inner: string) {
  const inv = runInventory(example(inner));
  expect(inv.roots).toHaveLength(1);
  return inv.roots[0];
}

const example = (inner: string) => `
import { db } from '../../shared/db';
export async function example() {
  return db.$transaction(async (tx: any) => {
    const wrapped = { child: tx };
    ${inner}
  });
}`;

describe('#6168 lexical transaction bindings', SUBPROCESS_TIMEOUT, () => {
  it.each(['tx', 'inner'])('terminates and follows the wrapped client when the inner binding is %s', (name) => {
    expect(rootOf(`{ const ${name} = wrapped; await ${name}.child.user.create({ data: {} }); }`).writes).toEqual(['User']);
  });
  it.each<[string, string, string[]]>([
    ['shorthand client', 'const obj = { tx }; await obj.tx.user.create({ data: {} });', ['User']],
    ['shadowed shorthand', '{ const tx = {}; const obj = { tx }; await obj.tx.user.create({ data: {} }); }', []],
    ['object destructuring', 'const { child: local } = wrapped; await local.user.create({ data: {} });', ['User']],
    ['array destructuring', 'const [local] = [tx]; await local.user.create({ data: {} });', ['User']],
    ['destructured shadow', '{ const { tx } = { tx: {} }; await tx.user.create({ data: {} }); }', []],
    ['catch shadow', 'try { throw {}; } catch (tx) { await tx.user.create({ data: {} }); }', []],
    ['for-of shadow', 'for (const tx of [{}]) { await tx.user.create({ data: {} }); }', []],
    ['for-in shadow', 'for (const tx in {}) { await tx.user.create({ data: {} }); }', []],
    ['for-loop head shadow', 'for (let tx = {}; ;) { await tx.user.create({ data: {} }); break; }', []],
    ['switch case shadow', 'switch (1) { case 1: const tx = {}; await tx.user.create({ data: {} }); }', []],
    // A `var` inside a block belongs to the whole function, so the `tx` the helper reads is its own, not the client.
    ['var hoist', 'function helper() { { var tx = {}; } return tx.user.create({ data: {} }); } await helper();', []],
    // Control of the case above: without the `var`, the helper reads the client of the enclosing callback.
    ['var hoist control: no var, the outer client is used', 'function helper() { return tx.user.create({ data: {} }); } await helper();', ['User']],
    // The callback's result is discarded, but the closure is still part of the static inventory.
    ['closure capture', '[1].map(() => tx.user.create({ data: {} }));', ['User']],
    ['renamed helper', 'async function helper(t: any) { await t.user.create({ data: {} }); } await helper(tx);', ['User']],
    ['declaration after reference', '{ await tx.user.create({ data: {} }); const tx = {}; }', []],
    // Control of the case above: without the later declaration, the reference is the client.
    ['declaration after reference control: no declaration', '{ await tx.user.create({ data: {} }); }', ['User']],
  ])('tracks %s', (_label, inner, writes) => {
    expect(rootOf(inner).writes).toEqual(writes);
  });
  it('keeps the outer client usable after leaving the shadowing block', () => {
    const root = rootOf('{ const tx = {}; await tx.user.create({ data: {} }); } await tx.user.findFirst();');
    expect(root.writes).toEqual([]);
    expect(root.reads).toEqual(['User']);
  });
  it('does not attribute a shadowing parameter to the outer transaction', () => {
    expect(rootOf('const other = (tx: any) => tx.user.create({ data: {} }); await other({});').writes).toEqual([]);
  });
  it.each(['function tx() {}', 'class tx {}', 'enum tx { A }'])('does not attribute a shadowing declaration (%s) to the client', (declaration) => {
    expect(rootOf(`{ ${declaration} await tx.user.create({ data: {} }); }`).writes).toEqual([]);
  });
  it('does not attribute a shadowing non-client binding to the outer transaction', () => {
    expect(rootOf('{ const tx = {}; await tx.user.create({ data: {} }); }').writes).toEqual([]);
  });
});

describe('#6586 cyclic variable initializers', SUBPROCESS_TIMEOUT, () => {
  const source = (declarations: string) => `import { db } from '../../shared/db';
export async function example() {
  await db.$transaction(async (tx: any) => {
    ${declarations}
    await tx.user.create({ data: {} });
  });
}`;
  function runCli(declarations: string, json = true) {
    const root = mkdtempSync(join(tmpdir(), 'tx6586-'));
    try {
      for (const [file, text] of Object.entries({ ...files, 'src/modules/auth/example.ts': source(declarations) })) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      const args = [fileURLToPath(script), '--root', root, ...(json ? ['--json'] : [])];
      const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000 });
      expect(result.error?.message, `must terminate within 10 seconds: ${result.stderr}`).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      return json ? JSON.parse(result.stdout) : result.stdout;
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  it.each([
    ['mutual', 'var first = { tx, child: second }; var second = { child: first };'],
    ['self', 'var a = { tx, child: a };'],
    ['three', 'var a = { tx, child: b }; var b = { child: c }; var c = { child: a };'],
  ])('terminates and reports omitted paths for a %s cycle', (_name, declarations) => {
    const inv = runCli(declarations);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'src/modules/auth/example.ts', binding: expect.any(String), path: expect.any(String) })]));
    expect(runCli(declarations, false)).toContain('truncated');
  });
  it('reports the breadth bound for a wide, acyclic binding', () => {
    const fields = Array.from({ length: 140 }, (_, i) => `p${i}: tx`).join(', ');
    const inv = runCli(`const wide = { ${fields} };`);
    expect(inv.truncatedPaths).toEqual(expect.arrayContaining([
      expect.objectContaining({ binding: 'wide', reason: 'paths per binding', path: expect.any(String) }),
    ]));
  });
  it.each([
    'var first = { tx, child: second }; var second = { other: 1 };',
    'let second; let first = { tx, child: second }; second = { child: first };',
    'const first = { tx }; const second = { child: first };',
  ])('keeps the acyclic control inventory unchanged: %s', (declarations) => {
    const inv = runCli(declarations);
    expect(inv.roots[0].writes).toEqual(['User']);
    expect(inv.truncatedPaths).toBeUndefined();
    expect(inv).toEqual(runCli(''));
  });
});
