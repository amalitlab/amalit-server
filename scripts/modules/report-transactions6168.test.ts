import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
    const result = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', source, root], { encoding: 'utf8', timeout: 3000 });
    expect(result.error?.message, `inventory must finish within 3 seconds: ${result.stderr}`).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const example = (inner: string) => `
import { db } from '../../shared/db';
export async function example() {
  return db.$transaction(async (tx: any) => {
    const wrapped = { child: tx };
    ${inner}
  });
}`;

describe('#6168 lexical transaction bindings', () => {
  it.each(['tx', 'inner'])('terminates and follows the wrapped client when the inner binding is %s', (name) => {
    const inv = runInventory(example(`{ const ${name} = wrapped; await ${name}.child.user.create({ data: {} }); }`));
    expect(inv.roots).toHaveLength(1);
    expect(inv.roots[0].writes).toEqual(['User']);
  });
  it('keeps the outer client usable after leaving the shadowing block', () => {
    const inv = runInventory(example('{ const tx = {}; await tx.user.create({ data: {} }); } await tx.user.findFirst();'));
    expect(inv.roots).toHaveLength(1);
    expect(inv.roots[0].writes).toEqual([]);
    expect(inv.roots[0].reads).toEqual(['User']);
  });
  it('does not attribute a shadowing parameter to the outer transaction', () => {
    const inv = runInventory(example('const other = (tx: any) => tx.user.create({ data: {} }); await other({});'));
    expect(inv.roots).toHaveLength(1);
    expect(inv.roots[0].writes).toEqual([]);
  });
  it.each(['function tx() {}', 'class tx {}'])('does not attribute a shadowing declaration (%s) to the client', (declaration) => {
    const inv = runInventory(example(`{ ${declaration} await tx.user.create({ data: {} }); }`));
    expect(inv.roots).toHaveLength(1);
    expect(inv.roots[0].writes).toEqual([]);
  });
  it('does not attribute a shadowing non-client binding to the outer transaction', () => {
    const inv = runInventory(example('{ const tx = {}; await tx.user.create({ data: {} }); }'));
    expect(inv.roots).toHaveLength(1);
    expect(inv.roots[0].writes).toEqual([]);
  });
});
