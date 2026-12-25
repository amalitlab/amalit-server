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
 *
 * Since the merge moved (`core/lib/propertiesPatch.ts`) and `core` asks which keys merge member by member through its
 * slot `mergedPropertyKeys` (`core/needs.ts`), the tests below the table hold what the slot's contract states: who
 * fills it, that the two merging doors merge exactly the keys it answers and the other two never ask, what its stated
 * default does, and what a server composed without the Agent side stores.
 */
import { readRenamedEnv } from '../../shared/lib/renamedEnv.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { NeedsNotComposedError, NeedsSlotTakenError, uncomposeNeedsForTests, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, NO_MERGED_KEYS } from '../../modules/core/needs.js';
import { patchProperties } from '../../modules/core/lib/propertiesPatch.js';
import { skillExportMergedKeys } from '../../modules/platform/lib/skilldoc/exportsMerge.js';
import { provideCoreNeeds } from '../hooks.js';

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

/** What every door answers for every case (or for the cases named). */
async function askAll(cases: Array<[stored: string, patch: string]> = CASES): Promise<Record<string, any>> {
  const seen: Record<string, any> = {};
  for (const [storedKey, patchKey] of cases) {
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
    if (readRenamedEnv('6153_RECORD') === '1' && !process.env.CI) {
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

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/**
 * Put an answer in the slot for one test, with every other slot filled as the composition fills it. The register lets
 * the provider that holds a slot provide again, so the stand-in goes in under the composition's name for it.
 */
function fillWith(keys: () => readonly string[]): void {
  restore?.(); // a second stand-in in one test replaces the first; the fillers of the setup come back after the test
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('mergedPropertyKeys', 'platform', keys);
}

const ONE_FIELD: [string, string] = ['full', 'one field of a host'];
const NESTED: [string, string] = ['full', 'another nested key is replaced whole'];
const full = JSON.parse(STORED.full!) as { keep: string; nested: unknown; exports: unknown };

describe('#6153 who answers which keys merge member by member', () => {
  it("the composition names `platform` and its skill-export key, and fills the slot again after it was emptied", () => {
    expect(coreNeeds.providers().mergedPropertyKeys).toEqual(['platform']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().mergedPropertyKeys).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().mergedPropertyKeys).toEqual(['platform']);
    expect(coreNeeds.use('mergedPropertyKeys')).toBe(skillExportMergedKeys);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('mergedPropertyKeys', 'another', () => NO_MERGED_KEYS)).toThrow(NeedsSlotTakenError);
  });

  it("`platform` answers the one key `exports`, the same list at every call, and a list nobody can add to", () => {
    expect(skillExportMergedKeys()).toEqual(['exports']);
    expect(skillExportMergedKeys()).toBe(skillExportMergedKeys());
    expect(Object.isFrozen(skillExportMergedKeys())).toBe(true);
  });
});

describe('#6153 the doors ask the slot and merge exactly the keys it answers', () => {
  it('another key in the answer: that key merges member by member at the two merging doors, and `exports` is replaced whole', async () => {
    fillWith(() => ['nested']);
    const got = await askAll([NESTED, ONE_FIELD]);
    const nested = got['full | another nested key is replaced whole'];
    const mergedNested = JSON.stringify({ keep: 'me', nested: { a: 9, b: { c: 2 } }, exports: full.exports });
    expect(JSON.parse(nested.updateNodeProperties.stored)).toEqual(JSON.parse(mergedNested));
    expect(JSON.parse(nested.updateTaskNodeMerging.stored)).toEqual(JSON.parse(mergedNested));
    const oneField = got['full | one field of a host'];
    const replacedExports = { keep: 'me', nested: full.nested, exports: { claudeSkill: { enable: false } } };
    expect(JSON.parse(oneField.updateNodeProperties.stored)).toEqual(replacedExports);
    expect(JSON.parse(oneField.updateTaskNodeMerging.stored)).toEqual(replacedExports);
    // The door that replaces the bag and the object door store what they stored before, whatever the slot answers.
    for (const key of Object.keys(got)) {
      expect(got[key].updateTaskNodeReplacing).toEqual((RECORDED[key] as any).updateTaskNodeReplacing);
      expect(got[key].updateObject).toEqual((RECORDED[key] as any).updateObject);
    }
  }, 60_000);

  it('two keys in the answer both merge; an empty answer merges none', async () => {
    fillWith(() => ['exports', 'nested']);
    const patch = () => ({ nested: { a: 9 }, exports: { claudeSkill: { enable: false } } });
    const both = { keep: 'me', nested: { a: 9, b: { c: 2 } }, exports: { claudeSkill: { ...claude, enable: false } } };
    expect(JSON.parse((await ask(plainId, STORED.full!, () => M.updateNodeProperties!({}, { nodeRef: plainId, properties: patch() }, ctx())) as any).stored)).toEqual(both);
    expect(JSON.parse((await ask(taskId, STORED.full!, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: true }, ctx())) as any).stored)).toEqual(both);
    fillWith(() => []);
    const none = { keep: 'me', nested: { a: 9 }, exports: { claudeSkill: { enable: false } } };
    expect(JSON.parse((await ask(plainId, STORED.full!, () => M.updateNodeProperties!({}, { nodeRef: plainId, properties: patch() }, ctx())) as any).stored)).toEqual(none);
    expect(JSON.parse((await ask(taskId, STORED.full!, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: true }, ctx())) as any).stored)).toEqual(none);
  }, 60_000);

  it('each merging door asks once per write, with no argument; the replacing door and the object door never ask', async () => {
    const asked: unknown[][] = [];
    fillWith((...args: unknown[]) => { asked.push(args); return ['exports']; });
    const patch = () => JSON.parse(PATCHES['adds a host']!) as unknown;
    await ask(plainId, STORED.full!, () => M.updateNodeProperties!({}, { nodeRef: plainId, properties: patch() }, ctx()));
    expect(asked).toEqual([[]]);
    await ask(taskId, STORED.full!, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: true }, ctx()));
    expect(asked).toEqual([[], []]);
    await ask(taskId, STORED.full!, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() } }, ctx()));
    await ask(taskId, STORED.full!, () => M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: false }, ctx()));
    await M.updateObject!(null, { ref: objectId, fields: patch() }, ctx());
    expect(asked).toEqual([[], []]);
  }, 60_000);

  it('a fault the filler throws reaches the caller, and nothing is stored', async () => {
    const fault = new TypeError('a fault, not an answer');
    fillWith(() => { throw fault; });
    const patch = () => JSON.parse(PATCHES['adds a host']!) as unknown;
    await hold(plainId, STORED.full!);
    await hold(taskId, STORED.full!);
    await expect(M.updateNodeProperties!({}, { nodeRef: plainId, properties: patch() }, ctx())).rejects.toBe(fault);
    await expect(M.updateTaskNode!({}, { input: { ref: taskId, properties: patch() }, mergeExports: true }, ctx())).rejects.toBe(fault);
    expect(JSON.parse(await column(plainId))).toEqual(full);
    expect(JSON.parse(await column(taskId))).toEqual(full);
  }, 60_000);
});

describe('#6153 with nothing filling the slot', () => {
  it('the server still starts, and the slot answers its stated default: no key', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).not.toContain('core.mergedPropertyKeys');
    expect(coreNeeds.use('mergedPropertyKeys')()).toBe(NO_MERGED_KEYS);
    expect(NO_MERGED_KEYS).toEqual([]);
    expect(Object.isFrozen(NO_MERGED_KEYS)).toBe(true);
  });

  it('the merge replaces every key whole, `exports` too', () => {
    restore = coreNeeds.clearForTests();
    expect(patchProperties({ keep: 1, exports: { a: { x: 1 } } }, { exports: { b: { y: 2 } } })).toEqual({ keep: 1, exports: { b: { y: 2 } } });
    expect(patchProperties(null, { exports: { b: null } })).toEqual({ exports: { b: null } });
  });

  it('a process that did not load the composition is refused at the merge', () => {
    restore = uncomposeNeedsForTests();
    expect(() => patchProperties({}, { a: 1 })).toThrow(NeedsNotComposedError);
    expect(() => patchProperties({}, { a: 1 })).toThrow(/core\.mergedPropertyKeys/);
  });
});

describe('#6153 a server composed without the Agent side', () => {
  it('the two merging doors store what the object door stores, for every case: no key merges member by member', async () => {
    fillWith(() => NO_MERGED_KEYS);
    const got = await askAll();
    for (const [key, recorded] of Object.entries(RECORDED) as Array<[string, any]>) {
      expect({ [key]: got[key].updateNodeProperties }).toEqual({ [key]: recorded.updateObject });
      expect({ [key]: got[key].updateTaskNodeMerging }).toEqual({ [key]: recorded.updateObject });
      // The other two doors never merged a key that way: as recorded.
      expect({ [key]: got[key].updateTaskNodeReplacing }).toEqual({ [key]: recorded.updateTaskNodeReplacing });
      expect({ [key]: got[key].updateObject }).toEqual({ [key]: recorded.updateObject });
    }
    // Spelled out for the case a reader meets first: one field of one host replaces the whole `exports`.
    expect(JSON.parse(got['full | one field of a host'].updateNodeProperties.stored).exports).toEqual({ claudeSkill: { enable: false } });
  }, 300_000);
});
