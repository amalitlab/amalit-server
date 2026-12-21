import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildTransactionInventory } from './report-transactions.mjs';

function roots(code: string) {
  const root = mkdtempSync(join(tmpdir(), 'tx6169-'));
  const files: Record<string, string> = {
    'prisma/schema.prisma': 'model User {\n id String @id\n @@map("users")\n}\nmodel Node {\n id String @id\n @@map("nodes")\n}\n',
    'scripts/modules/table-owners.tsv': 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\n',
    'src/shared/db.ts': 'export const db: any = {};\n',
    'src/modules/auth/example.ts': `import { db } from '../../shared/db';\n${code}\n`,
  };
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    return buildTransactionInventory(root).roots;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('#6169 transaction roots and batch SQL', () => {
  it('keeps same-line transactions and their writes separate', () => {
    const result = roots('export const f = () => { db.$transaction(async tx => tx.user.create({data:{}})); db.$transaction(async tx => tx.node.create({data:{}})); };');
    expect(result).toHaveLength(2);
    expect(result.map((r: { writes: string[] }) => r.writes)).toEqual([['User'], ['Node']]);
    expect(result[0].line).toBe(result[1].line);
  });
  it('counts an unsafe raw SQL call alongside model operations in a batch', () => {
    const result = roots("export const f = () => db.$transaction([db.$executeRawUnsafe('INSERT INTO users (id) VALUES (1)'), db.node.create({data:{}})]);");
    expect(result).toHaveLength(1);
    expect(result[0].writes).toEqual(['Node', 'User']);
  });
  it('reads raw queries and does not attribute another receiver to the batch', () => {
    const result = roots("declare const other: any; export const f = () => db.$transaction([db.$queryRawUnsafe('SELECT * FROM users'), other.$executeRawUnsafe('INSERT INTO nodes VALUES (1)')]);");
    expect(result).toHaveLength(1);
    expect(result[0].reads).toEqual(['User']);
    expect(result[0].writes).toEqual([]);
  });
  it('ignores a non-Prisma tagged template while keeping a Prisma tag', () => {
    const result = roots('declare const log: any; export const f = () => db.$transaction([log`INSERT INTO users VALUES (1)`, db.$executeRaw`UPDATE nodes SET id = 1`]);');
    expect(result).toHaveLength(1);
    expect(result[0].writes).toEqual(['Node']);
  });
});
