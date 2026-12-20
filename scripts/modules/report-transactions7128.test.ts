import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildTransactionInventory } from './report-transactions.mjs';

// #7128: a call through a slot of a module's register (`<register>.use('<slot>')(…)`, a member of the record it answers
// with, a filler taken from `<register>.each('<slot>')`) is followed into the functions the composition fills the slot
// with, so what they write is counted for the transaction of the caller.
type Root = { in: string; kind: string; writes: string[]; unresolved: string[]; why: Record<string, string> };

const SCHEMA =
  'model User {\n id String @id\n @@map("users")\n}\nmodel Node {\n id String @id\n @@map("nodes")\n}\nmodel App {\n id String @id\n @@map("apps")\n}\n';
const OWNERS = 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\nApp\tapps\tplatform\tlisted\t\n';

function inventory(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'tx7128-'));
  const all: Record<string, string> = {
    'prisma/schema.prisma': SCHEMA,
    'scripts/modules/table-owners.tsv': OWNERS,
    'src/shared/db.ts': 'export const db: any = {};\n',
    'src/modules/auth/needs.ts': 'export const authNeeds: any = {};\n',
    ...files,
  };
  try {
    for (const [file, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    return buildTransactionInventory(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function rootOf(files: Record<string, string>, name: string): Root {
  const found = (inventory(files).roots as Root[]).filter((r) => r.in === name);
  expect(found).toHaveLength(1);
  return found[0];
}

const CALLER_HEAD = "import { db } from '../../shared/db';\nimport { authNeeds } from './needs';\n";
const writeNode = "export const writeNode = async (tx: any) => { await tx.node.create({ data: {} }); };\n";
const writeApp = "export const writeApp = async (tx: any) => { await tx.app.create({ data: {} }); };\n";

describe('#7128 a call through a slot is followed to what fills it', () => {
  it('a function slot: the filler writes, the caller owns the transaction', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await tx.user.create({ data: {} }); await authNeeds.use('afterUser')(tx); });\n`,
        'src/modules/core/writer.ts': writeNode,
        'src/composition/hooks.ts': "import { authNeeds } from '../modules/auth/needs';\nimport { writeNode } from '../modules/core/writer';\nexport function fill() { authNeeds.provide('afterUser', 'core', writeNode); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['Node', 'User']);
    expect(r.why.Node).toContain('writeNode');
    expect(r.unresolved).toEqual([]);
  });

  it('a function slot filled by an inline function', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await authNeeds.use('afterUser')(tx); });\n`,
        'src/composition/hooks.ts': "import { authNeeds } from '../modules/auth/needs';\nexport function fill() { authNeeds.provide('afterUser', 'composition', async (tx: any) => { await tx.app.update({ where: {}, data: {} }); }); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['App']);
  });

  it('a record slot: a member of what the slot answers, through a local function that reads the slot', () => {
    const r = rootOf(
      {
        'src/modules/auth/slots.ts': "import { authNeeds } from './needs';\nconst rec = () => authNeeds.use('rec')();\nexport const touch = async (tx: any, id: string) => (await rec()).touch(tx, id);\n",
        'src/modules/auth/caller.ts': `${CALLER_HEAD}import { touch } from './slots';\nexport const caller = () => db.$transaction(async (tx: any) => { await tx.user.create({ data: {} }); await touch(tx, 'a'); });\n`,
        'src/modules/core/writer.ts': "export const touch = async (tx: any, _id: string) => { await tx.node.update({ where: {}, data: {} }); };\n",
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nimport { touch } from '../modules/core/writer';\nconst coreRec = Object.freeze({ touch });\nexport function fill() { authNeeds.provide('rec', 'core', async () => coreRec); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['Node', 'User']);
    expect(r.unresolved).toEqual([]);
  });

  it('a record slot read inline, with the record typed and the member written as a method', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await (await authNeeds.use('rec')()).touch(tx); });\n`,
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nconst rec: any = Object.freeze<any>({ async touch(tx: any) { await tx.node.delete({ where: {} }); } });\nexport function fill() { authNeeds.provide('rec', 'core', async () => rec); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['Node']);
  });

  it('a slot of several fillers: each one is followed', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { for (const filler of authNeeds.each('afterUser')) await filler(tx); });\n`,
        'src/modules/core/writer.ts': writeNode,
        'src/modules/platform/writer.ts': writeApp,
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nimport { writeNode } from '../modules/core/writer';\nimport { writeApp } from '../modules/platform/writer';\nexport function fill() { authNeeds.provide('afterUser', 'core', writeNode); authNeeds.provide('afterUser', 'platform', writeApp); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['App', 'Node']);
  });

  it('a record slot whose filler returns a record on two paths: the member of each is followed', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await (await authNeeds.use('rec')()).touch(tx); });\n`,
        'src/modules/core/writer.ts': "export const touchNode = async (tx: any) => { await tx.node.update({ where: {}, data: {} }); };\n",
        'src/modules/platform/writer.ts': "export const touchApp = async (tx: any) => { await tx.app.update({ where: {}, data: {} }); };\n",
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nimport { touchNode } from '../modules/core/writer';\nimport { touchApp } from '../modules/platform/writer';\nconst a: any = Object.freeze({ touch: touchNode });\nconst b: any = Object.freeze({ touch: touchApp });\nexport function fill() { authNeeds.provide('rec', 'core', async (flag?: boolean) => { if (flag) return a; return b; }); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['App', 'Node']);
    expect(r.unresolved).toEqual([]);
  });

  it('a slot with one filler that resolves and one that does not: the first is followed and the call is still named', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { for (const filler of authNeeds.each('afterUser')) await filler(tx); });\n`,
        'src/modules/core/writer.ts': writeNode,
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nimport { writeNode } from '../modules/core/writer';\nconst pick: any = () => undefined;\nexport function fill() { authNeeds.provide('afterUser', 'core', writeNode); authNeeds.provide('afterUser', 'platform', pick()); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['Node']);
    expect(r.unresolved.join(' ')).toContain('1 filler of the slot not followed');
  });

  it('a provider name that is a constant, not a literal, still fills the slot (the appRowActs shape)', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await authNeeds.use('afterUser')(tx); });\n`,
        'src/modules/core/writer.ts': writeNode,
        'src/composition/hooks.ts':
          "import { authNeeds } from '../modules/auth/needs';\nimport { writeNode } from '../modules/core/writer';\nconst PROVIDER = 'core+platform';\nexport function fill() { authNeeds.provide('afterUser', PROVIDER, writeNode); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['Node']);
  });

  it('a filler that calls a member of a lazily imported module: `(await events()).append(tx)` is followed', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await authNeeds.use('rec')(tx); });\n`,
        'src/modules/core/record.ts': "const events = () => import('./events');\nexport const record = async (tx: any) => (await events()).append(tx);\n",
        'src/modules/core/events.ts': 'export const append = async (tx: any) => { await tx.app.create({ data: {} }); };\n',
        'src/composition/hooks.ts': "import { authNeeds } from '../modules/auth/needs';\nimport { record } from '../modules/core/record';\nexport function fill() { authNeeds.provide('rec', 'core', record); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['App']);
    expect(r.unresolved).toEqual([]);
  });

  it('a callback a filler calls with the client is not followed: named, not counted (a stated limit)', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await authNeeds.use('run')(tx, async (t: any) => { await t.node.create({ data: {} }); }); });\n`,
        'src/composition/hooks.ts': "import { authNeeds } from '../modules/auth/needs';\nconst filler = async (tx: any, run: any) => { await run(tx); };\nexport function fill() { authNeeds.provide('run', 'core', filler); }\n",
      },
      'caller',
    );
    expect(r.unresolved.join(' ')).toContain('callback #1 of filler');
  });

  it('a slot nobody fills in the source stays a call that could not be followed, counted and named', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await tx.user.create({ data: {} }); await authNeeds.use('nobody')(tx); });\n`,
        'src/composition/hooks.ts': "import { authNeeds } from '../modules/auth/needs';\nexport function fill() { authNeeds.provide('other', 'core', async () => undefined); }\n",
      },
      'caller',
    );
    expect(r.writes).toEqual(['User']);
    expect(r.unresolved.join(' ')).toContain("authNeeds.use('nobody')");
  });

  it('a slot of another register with the same name is not mixed up with it', () => {
    const r = rootOf(
      {
        'src/modules/auth/caller.ts': `${CALLER_HEAD}export const caller = () => db.$transaction(async (tx: any) => { await authNeeds.use('afterUser')(tx); });\n`,
        'src/modules/core/writer.ts': writeNode,
        'src/composition/hooks.ts':
          "import { coreNeeds } from '../modules/core/needs';\nimport { writeNode } from '../modules/core/writer';\nexport function fill() { coreNeeds.provide('afterUser', 'core', writeNode); }\n",
        'src/modules/core/needs.ts': 'export const coreNeeds: any = {};\n',
      },
      'caller',
    );
    expect(r.writes).toEqual([]);
    expect(r.unresolved.join(' ')).toContain("authNeeds.use('afterUser')");
  });
});
