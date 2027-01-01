/**
 * #6153 — the short-name rule (1-64 lower-case letters, digits, '-' or '_', starting with a letter or digit) at every
 * place that judges a name by it: a memory-config template's name at `core`'s two doors (`createMemoryConfigTemplate`,
 * `updateMemoryConfigTemplate`), an AI configuration's name (`platform/lib/aiConfig.ts`, `validateAiConfigName`), a
 * scope's name (`core/lib/scopes.ts`, `SCOPE_NAME_RE` and `assertScopeName`), and the rename a user merge gives a
 * colliding template (`auth`'s `collisionFreeTemplateName`, which trims to the rule's 64 characters).
 *
 * The golden file beside this one (`shortNameRule6153.golden.json`) was recorded in the commit that added this file,
 * on the code as it was: the template doors called `platform`'s AI-configuration check and swapped its words for their
 * own, the scope check held a second copy of the same pattern, and the merge held the 64 as a number of its own. The
 * table is the proof that each place answers the same, word for word, wherever the rule is written down.
 *
 * In the table: a template door's `stored` is the name the row holds after the call; any other value is the refusal's
 * code, message and field.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { validateAiConfigName } from '../../modules/platform/lib/aiConfig.js';
import { assertScopeName, SCOPE_NAME_RE } from '../../modules/core/lib/scopes.js';
import { collisionFreeTemplateName } from '../../modules/auth/controller/operations/mergeUsers.js';

/** The answers as recorded on the code before the rule was written down once: `shortNameRule6153.golden.json`. */
const RECORDED = JSON.parse(readFileSync(fileURLToPath(new URL('./shortNameRule6153.golden.json', import.meta.url)), 'utf8')) as Record<string, unknown>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

/** The names asked, by a label that says what each one tries. */
const CASES: Record<string, string> = {
  'plain word': 'default',
  'one letter': 'a',
  'one digit': '0',
  'digit first': '9lives',
  'dash and underscore inside': 'claude-3_5',
  'doubled dash and underscore': 'a--b__c',
  'trailing dash': 'trailing-',
  'trailing underscore': 'trailing_',
  'spaces around': ' frontier ',
  'tab and newline around': '\tfast\n',
  '64 characters': 'a'.repeat(64),
  '64 characters with spaces around': ` ${'b'.repeat(64)} `,
  '65 characters': 'a'.repeat(65),
  'empty': '',
  'spaces only': '   ',
  'upper-case first': 'Fast',
  'upper-case inside': 'fAst',
  'dash first': '-leading-dash',
  'underscore first': '_leading',
  'space inside': 'has space',
  'colon': 'colon:name',
  'dot': 'dot.name',
  'slash': 'a/b',
  'not ASCII': 'naïve',
  'newline inside': 'a\nb',
  'the reserved scope word global': 'global',
  'the reserved scope word app': 'app',
};

let userId: string;
const ctx = (): Context => ({ db, userId, roles: [], clientId: `user:${userId}` }) as unknown as Context;

type Refusal = { code: string; message: string; field?: unknown };
function refusalOf(e: unknown): Refusal {
  if (e instanceof GraphQLError) {
    return { code: String(e.extensions?.code ?? 'NO_CODE'), message: e.message, ...(e.extensions?.field !== undefined ? { field: e.extensions.field } : {}) };
  }
  return { code: `THROWN ${(e as Error).name}`, message: (e as Error).message };
}
const thrown = (run: () => unknown): unknown => { try { return run(); } catch (e) { return refusalOf(e); } };
const names = () => db.memoryConfigTemplate.findMany({ where: { ownerUserId: userId }, select: { name: true }, orderBy: { name: 'asc' } });

beforeAll(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { id: generateId(), githubId: 615392, githubUsername: 'short-name', handle: 'short-name', roles: [] } })).id;
});
afterAll(async () => { await cleanDb(db); });

/** What every place answers for every case. */
async function askAll(): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown> = {};
  for (const [key, name] of Object.entries(CASES)) {
    // The create door, for a template the caller owns. A refusal makes no row.
    let created: unknown;
    try {
      const out = await M.createMemoryConfigTemplate!(null, { ownerType: 'USER', input: { name } }, ctx());
      created = { stored: out.template.name };
      expect(await names()).toEqual([{ name: out.template.name }]);
    } catch (e) {
      created = refusalOf(e);
      expect(await names()).toEqual([]);
    }
    await db.memoryConfigTemplate.deleteMany({ where: { ownerUserId: userId } });

    // The update door, renaming a template that holds another name. A refusal leaves the name as it was.
    const row = await db.memoryConfigTemplate.create({ data: { id: generateId(), name: 'kept-as-it-was', ownerUserId: userId, createdBy: userId, updatedBy: userId } });
    let renamed: unknown;
    try {
      const out = await M.updateMemoryConfigTemplate!(null, { ref: row.id, input: { name } }, ctx());
      renamed = { stored: out.template.name };
      expect(await names()).toEqual([{ name: out.template.name }]);
    } catch (e) {
      renamed = refusalOf(e);
      expect(await names()).toEqual([{ name: 'kept-as-it-was' }]);
    }
    await db.memoryConfigTemplate.deleteMany({ where: { ownerUserId: userId } });

    seen[key] = {
      createMemoryConfigTemplate: created,
      updateMemoryConfigTemplate: renamed,
      validateAiConfigName: thrown(() => validateAiConfigName(name)),
      scopeNamePattern: SCOPE_NAME_RE.test(name),
      assertScopeName: thrown(() => { assertScopeName(name); return 'ADMITTED'; }),
      mergeRename: collisionFreeTemplateName(name, new Set()),
      mergeRenameSecond: collisionFreeTemplateName(name, new Set([collisionFreeTemplateName(name, new Set())])),
    };
  }
  return seen;
}

describe('#6153 the short-name rule: what each place answers for each name', () => {
  it('the template doors, the AI-configuration check, the scope check and the merge rename answer every case as recorded', async () => {
    expect(await askAll()).toEqual(RECORDED);
  });
});
