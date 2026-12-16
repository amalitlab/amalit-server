import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildTransactionInventory } from './report-transactions.mjs';

// #6663: the batch walker (`<client>.$transaction([...])`) attributes an operation only when its receiver is the batch
// client: the receiver itself, or a direct `const` alias of it resolved by lexical binding.
type Root = { kind: string; writes: string[]; reads: string[]; why: Record<string, string> };

function roots(code: string): Root[] {
  const root = mkdtempSync(join(tmpdir(), 'tx6663-'));
  const files: Record<string, string> = {
    'prisma/schema.prisma': 'model User {\n id String @id\n @@map("users")\n}\nmodel Node {\n id String @id\n @@map("nodes")\n}\nmodel App {\n id String @id\n @@map("apps")\n}\n',
    'scripts/modules/table-owners.tsv': 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\nApp\tapps\tplatform\tlisted\t\n',
    'src/shared/db.ts': 'export const db: any = {};\nexport const other: any = {};\n',
    'src/modules/auth/example.ts': `import { db, other } from '../../shared/db';\n${code}\n`,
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
const batch = (code: string) => {
  const result = roots(code).filter((r) => r.kind === 'batch');
  expect(result).toHaveLength(1);
  return result[0];
};

describe('#6663 batch receiver attribution', () => {
  it('1. reports only the model write on the batch client, not one through another client', () => {
    const r = batch('export const f = () => db.$transaction([other.user.create({data:{}}), db.node.create({data:{}})]);');
    expect(r.writes).toEqual(['Node']);
    expect(Object.keys(r.why)).toEqual(['Node']);
  });
  it('1. does not read a model through another client into the batch', () => {
    const r = batch('export const f = () => db.$transaction([other.user.findMany(), db.node.create({data:{}})]);');
    expect(r.reads).toEqual([]);
    expect(r.writes).toEqual(['Node']);
  });
  it('2. attributes a raw call through a direct const alias with a direct-client control', () => {
    const r = batch("export const f = () => { const alias = db; return db.$transaction([alias.$executeRawUnsafe('INSERT INTO users (id) VALUES (1)'), db.node.create({data:{}})]); };");
    expect(r.writes).toEqual(['Node', 'User']);
  });
  it('2. attributes a raw tagged template through a direct const alias with a direct-client control', () => {
    const r = batch('export const f = () => { const alias = db; return db.$transaction([alias.$executeRaw`UPDATE users SET id = 1`, db.$executeRaw`DELETE FROM nodes`]); };');
    expect(r.writes).toEqual(['Node', 'User']);
  });
  it('2. attributes a model write through a direct const alias', () => {
    const r = batch('const alias = db;\nexport const f = () => db.$transaction([alias.user.create({data:{}}), db.node.create({data:{}})]);');
    expect(r.writes).toEqual(['Node', 'User']);
  });
  it('3. a parameter that shadows the alias is not the client', () => {
    const r = batch("const alias = db;\nexport function f(alias: any) { return db.$transaction([alias.$executeRawUnsafe('INSERT INTO users (id) VALUES (1)'), alias.app.create({data:{}}), db.node.create({data:{}})]); }");
    expect(r.writes).toEqual(['Node']);
  });
  it('3. an alias of another client, in a nested scope, is not the client', () => {
    const r = batch('const alias = db;\nexport function f() { const alias = other; return db.$transaction([alias.$executeRaw`UPDATE users SET id = 1`, alias.app.create({data:{}}), db.node.create({data:{}})]); }');
    expect(r.writes).toEqual(['Node']);
  });
  it('3. a same-named alias in another function is not the client', () => {
    const r = batch("export function g() { const alias = db; return alias; }\nexport function f() { return db.$transaction([alias.user.create({data:{}}), db.node.create({data:{}})]); }\ndeclare const alias: any;");
    expect(r.writes).toEqual(['Node']);
  });
  it('3. an alias of a client the batch receiver shadows is not the client', () => {
    const r = batch('const alias = db;\nexport function f(db: any) { return db.$transaction([alias.user.create({data:{}}), alias.$executeRaw`DELETE FROM apps`, db.node.create({data:{}})]); }');
    expect(r.writes).toEqual(['Node']);
  });
  it('3. a mutable alias is not claimed', () => {
    const r = batch('export function f() { let alias = db; alias = other; return db.$transaction([alias.user.create({data:{}}), db.node.create({data:{}})]); }');
    expect(r.writes).toEqual(['Node']);
  });
  it('3. parenthesized and TypeScript-wrapped forms of the direct client stay recognized', () => {
    const r = batch("export const f = () => (db as any).$transaction([(db!).user.create({data:{}}), (db as any).$executeRaw`DELETE FROM nodes`, (db satisfies any).$executeRawUnsafe('INSERT INTO apps (id) VALUES (1)')]);");
    expect(r.writes).toEqual(['App', 'Node', 'User']);
  });
  it('4. a property-path client stays recognized and a different path is not the client', () => {
    const r = batch('export const f = (ctx: any) => ctx.db.$transaction([ctx.db.user.create({data:{}}), ctx.other.node.create({data:{}}), ctx.db.$executeRaw`DELETE FROM apps`]);');
    expect(r.writes).toEqual(['App', 'User']);
  });
  it('5. an alias of `this.db` taken in an outer ordinary function is not the inner function\'s `this.db` client', () => {
    const r = batch('export function outer(this: any) { const alias = this.db; return function inner(this: any) { return this.db.$transaction([alias.user.create({data:{}}), this.db.node.create({data:{}})]); }; }');
    expect(r.writes).toEqual(['Node']);
    expect(Object.keys(r.why)).toEqual(['Node']);
  });
  it('5. an alias of `this.db` taken in a method is not a nested function expression\'s `this.db` client', () => {
    const r = batch('export class K { db: any; m() { const alias = this.db; return function (this: any) { return this.db.$transaction([alias.user.create({data:{}}), this.db.node.create({data:{}})]); }; } }');
    expect(r.writes).toEqual(['Node']);
  });
  it('5. an arrow function inherits `this`, so an outer alias of `this.db` stays the client', () => {
    const r = batch('export function outer(this: any) { const alias = this.db; return () => this.db.$transaction([alias.user.create({data:{}}), this.db.node.create({data:{}})]); }');
    expect(r.writes).toEqual(['Node', 'User']);
  });
  it('5. `this.db` in one method is the batch client of `this.db` in the same method, also through a nested arrow', () => {
    const r = batch('export class K { db: any; m() { const alias = this.db; return this.db.$transaction([alias.app.create({data:{}}), (() => this.db.user.create({data:{}}))(), this.db.node.create({data:{}})]); } }');
    expect(r.writes).toEqual(['App', 'Node', 'User']);
  });
  it('5. an alias of `this.db` in another method is not the client', () => {
    const r = batch('export class K { db: any; a() { const alias = this.db; return alias; } b() { return this.db.$transaction([alias.user.create({data:{}}), this.db.node.create({data:{}})]); } }\ndeclare const alias: any;');
    expect(r.writes).toEqual(['Node']);
  });
});
