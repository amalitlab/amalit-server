/**
 * #6153 — how a patch lands on a node's `properties` at every door that takes one: `updateNodeProperties`, the task
 * door's `updateTaskNode(mergeExports: true)`, the same door with the option off (the whole bag is replaced), and
 * `updateObject`.
 *
 * The rule (#1227, #1291): a patch key replaces the stored value whole, except the key `exports`, whose OBJECT patch is
 * applied as a JSON Merge Patch (objects merge member by member, `null` removes a member, anything else replaces).
 * `updateObject` merges no key that way, and a door without a merge replaces the bag.
 *
 * The golden file beside this one (`propertiesMergeKeys6153.golden.json`) was recorded in the commit that added this
 * file, on the code as it was: `core`'s write door called `platform`'s `mergePropertiesPatch`, which held the generic
 * merge and the name of the one key. The table is the proof that each door stores the same bag, byte for byte, wherever
 * the merge and the key's name are written down.
 *
 * In the table: `stored` is the `properties` column after the call, as JSON text (so a member literally named
 * `__proto__` shows); any other value is the refusal's code and message, and the column is then checked unchanged.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

/** The answers as recorded on the code before the merge moved: `propertiesMergeKeys6153.golden.json`. */
const RECORDED = JSON.parse(readFileSync(fileURLToPath(new URL('./propertiesMergeKeys6153.golden.json', import.meta.url)), 'utf8')) as Record<string, unknown>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const claude = { name: 'one', description: 'Use when testing one.', enable: true };
const codex = { name: 'two', description: 'Use when testing two.', enable: true };

/** The bags a node holds before the patch. JSON text, so `__proto__` is an own member, as a client's JSON makes it. */
const STORED: Record<string, string> = {
  full: JSON.stringify({ keep: 'me', nested: { a: 1, b: { c: 2 } }, exports: { claudeSkill: claude } }),
  none: 'null',
  'exports is text': JSON.stringify({ keep: 'me', exports: 'text' }),
  'a host named __proto__': '{"keep":"me","exports":{"__proto__":{"name":"x-y","description":"Use when testing.","enable":true}}}',
};

/** The patches, as JSON text, by a label that says what each one tries. */
const PATCHES: Record<string, string> = {
  'adds a host': JSON.stringify({ exports: { codexSkill: codex } }),
  'one field of a host': JSON.stringify({ exports: { claudeSkill: { enable: false } } }),
  'null removes a host': JSON.stringify({ exports: { claudeSkill: null } }),
  'null removes one field of a host': JSON.stringify({ exports: { claudeSkill: { enable: null } } }),
  'null for a host that is not there': JSON.stringify({ exports: { codexSkill: null } }),
  'three levels down': JSON.stringify({ exports: { claudeSkill: { meta: { a: { b: 1 } } } } }),
  'an array under a host replaces': JSON.stringify({ exports: { claudeSkill: { tags: ['a', 'b'] } } }),
  'text replaces a host': JSON.stringify({ exports: { claudeSkill: 'off' } }),
  'exports null': JSON.stringify({ exports: null }),
  'exports text': JSON.stringify({ exports: 'gone' }),
  'exports array': JSON.stringify({ exports: [1, 2] }),
  'exports empty object': JSON.stringify({ exports: {} }),
  'another nested key is replaced whole': JSON.stringify({ nested: { a: 9 } }),
  'null for another key': JSON.stringify({ keep: null }),
  'a host named __proto__': '{"exports":{"__proto__":{"name":"p-q","description":"Use when testing more."}}}',
  'one field of the host named __proto__': '{"exports":{"__proto__":{"enable":false}}}',
  'null removes the host named __proto__': '{"exports":{"__proto__":null}}',
  'a top-level key named __proto__': '{"__proto__":{"a":1}}',
  'a host named constructor': JSON.stringify({ exports: { constructor: { name: 'c-d', description: 'Use when testing.' } } }),
  'empty patch': '{}',
  'the key Exports, capital': JSON.stringify({ Exports: { codexSkill: codex } }),
  'exports inside another key': JSON.stringify({ nested: { exports: { codexSkill: codex } } }),
  'exports and another key together': JSON.stringify({ added: [1], exports: { claudeSkill: { description: 'Use when changed.' } } }),
  'a first host with null members': JSON.stringify({ exports: { codexSkill: { ...codex, enable: null }, other: null } }),
};

/** Which patches meet which stored bag: every patch meets the full bag; the other bags meet the ones that differ there. */
const CASES: Array<[stored: string, patch: string]> = [
  ...Object.keys(PATCHES).map((p): [string, string] => ['full', p]),
  ...['adds a host', 'exports null', 'exports empty object', 'another nested key is replaced whole', 'a host named __proto__', 'a first host with null members', 'empty patch']
    .map((p): [string, string] => ['none', p]),
  ...['adds a host', 'exports null', 'exports empty object', 'a first host with null members'].map((p): [string, string] => ['exports is text', p]),
  ...['adds a host', 'one field of the host named __proto__', 'null removes the host named __proto__', 'a host named __proto__'].map((p): [string, string] => ['a host named __proto__', p]),
];

let userId: string;
let memoryId: string;
const ctx = (): Context => ({ db, userId, roles: ['ADMIN'] }) as unknown as Context;

type Refusal = { code: string; message: string };
function refusalOf(e: unknown): Refusal {
  if (e instanceof GraphQLError) return { code: String(e.extensions?.code ?? 'NO_CODE'), message: e.message };
  return { code: `THROWN ${(e as Error).name}`, message: (e as Error).message };
}

/** The column as JSON text. Prisma parses the column with JSON.parse, so a member named `__proto__` is an own key and prints. */
const column = async (id: string) => JSON.stringify((await db.node.findUniqueOrThrow({ where: { id }, select: { properties: true } })).properties);

/** Puts `stored` in the column directly, so the bag before the patch is the one the case names whatever a door would say of it. */
async function hold(id: string, stored: string): Promise<void> {
  await db.$executeRaw`UPDATE nodes SET properties = ${stored}::jsonb WHERE id = ${id}`;
}

/** Runs one door on a node holding `stored`; answers what the column holds afterwards, or the refusal (and checks nothing was written). */
async function ask(id: string, stored: string, run: () => Promise<{ properties?: unknown }>): Promise<unknown> {
  await hold(id, stored);
  const before = await column(id);
  try {
    const out = await run();
    const after = await column(id);
    // What the door answers is what it stored.
    expect(JSON.stringify(out.properties ?? null)).toBe(after);
    return { stored: after };
  } catch (e) {
    expect(await column(id)).toBe(before);
    return refusalOf(e);
  }
}

let plainId: string;
let taskId: string;
let objectId: string;

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'pmk-org', urn: 'pmk-org' } });
  userId = (await db.user.create({ data: { id: generateId(), githubId: 615395, githubUsername: 'pmk-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await M.createMemory!({}, { orgRef: org.id, name: 'pmk' }, ctx())).id;
  plainId = (await M.createNode!({}, { input: { memoryRef: memoryId, loc: 'plain', name: 'Plain' } }, ctx())).id;
  taskId = (await M.createTaskNode!({}, { input: { memoryRef: memoryId, loc: 'tasks:t1', name: 'T1', isRunnable: true } }, ctx())).id;
  objectId = (await M.createObject!(null, { memoryRef: memoryId, type: 'thing', fields: { keep: 'me' } }, ctx())).id;
}, 120_000);
afterAll(async () => { await cleanDb(db); });

/** What every door answers for every case. */
async function askAll(): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown> = {};
  for (const [storedKey, patchKey] of CASES) {
    const stored = STORED[storedKey]!;
    // A fresh parse for each door: no door is handed an object another one could have touched.
    const patch = () => JSON.parse(PATCHES[patchKey]!) as unknown;
    seen[`${storedKey} | ${patchKey}`] = {
      updateNodeProperties: await ask(plainId, stored, () => M.updateNodeProperties!({}, { nodeRef: plainId, properties: patch() }, ctx())),
      updateTaskNodeMerging: await ask(taskId, stored, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: true }, ctx())),
      updateTaskNodeReplacing: await ask(taskId, stored, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() } }, ctx())),
      updateObject: await ask(objectId, stored, async () => {
        const object = await M.updateObject!(null, { ref: objectId, fields: patch() }, ctx());
        // The object door answers its own projection; the bag it stored is read from the row.
        expect(object.id).toBe(objectId);
        return { properties: (await db.node.findUniqueOrThrow({ where: { id: objectId }, select: { properties: true } })).properties };
      }),
    };
  }
  return seen;
}

describe('#6153 a patch of a node\'s properties: what each door stores for each patch', () => {
  // Some hundred and fifty writes through the doors: far more than vitest's 5 s on a slow runner.
  it('updateNodeProperties, the task door (merging and replacing) and updateObject answer every case as recorded', async () => {
    const seen = await askAll();
    if (process.env.HADRON_6153_RECORD === '1' && !process.env.CI) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(fileURLToPath(new URL('./propertiesMergeKeys6153.golden.json', import.meta.url)), `${JSON.stringify(seen, null, 2)}\n`);
    }
    expect(seen).toEqual(RECORDED);
  }, 300_000);

  it('the table asks the cases that tell a member-by-member merge from a whole replacement, at every door', () => {
    const merged = RECORDED['full | one field of a host'] as Record<string, { stored?: string }>;
    const kept = JSON.stringify({ ...claude, enable: false });
    // The two merging doors keep the host's other fields; the object door and the replacing door do not.
    expect(JSON.parse(merged.updateNodeProperties!.stored!).exports.claudeSkill).toEqual(JSON.parse(kept));
    expect(JSON.parse(merged.updateTaskNodeMerging!.stored!).exports.claudeSkill).toEqual(JSON.parse(kept));
    expect(JSON.parse(merged.updateObject!.stored!).exports.claudeSkill).toEqual({ enable: false });
    expect(JSON.parse(merged.updateTaskNodeReplacing!.stored!)).toEqual({ exports: { claudeSkill: { enable: false } } });
  });
});
