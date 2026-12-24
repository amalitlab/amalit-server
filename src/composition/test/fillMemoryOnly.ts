/**
 * The answers a test at the `core` level (`fillerLevel.ts`) gives the required slots of `auth`, `core` and the database
 * client in place of the modules above `core`: the memory-only server's own answers (`../memoryOnly/answers.ts`), provided
 * as `memory-only` (hadron-server#6897). Since #6899 (pull request 4, slice 35) every such slot has one, so no required
 * slot is left empty at this level (`fillerLevel6897.test.ts`).
 *
 * The rule of the setup holds (`registerHooks.ts`): a module this file imports is evaluated before a test's `vi.mock`
 * applies. So the two lists that name error classes (`clientErrorMappings`, `toolRefusal`) are loaded by
 * {@link loadMemoryOnlyLists}, which the setup runs before the first test of each file, as `fillComposition.ts` loads the
 * full server's; an error formatted earlier than that is refused, never answered from an empty list.
 */
import type { SlotFunction } from '../../shared/lib/needs.js';
import type { CoreNeeds } from '../../modules/core/needs.js';
import { provideMemoryOnlyAnswers, type PersonMemoryErasure } from '../memoryOnly/answers.js';

let mappings: ReturnType<SlotFunction<CoreNeeds['clientErrorMappings']>> | null = null;
let toolRefusal: SlotFunction<CoreNeeds['toolRefusal']> | null = null;

/** Loads the memory-only lists; the setup runs it in a `beforeAll`, when the test file's mocks are in place. */
export async function loadMemoryOnlyLists(): Promise<void> {
  mappings = (await import('../api/graphql/memoryLayerErrorMappings.js')).MEMORY_LAYER_CLIENT_ERROR_MAPPINGS;
  toolRefusal = (await import('../mcp/memoryLayerToolRefusal.js')).memoryLayerToolRefusal;
}

const early = (slot: string): Error => new Error(
  `core's slot ${slot} was read before the test setup loaded the memory-only list (src/composition/test/fillMemoryOnly.ts `
  + 'loads it before the first test of a file). Format the error from a test or a hook, not while the file is collected.',
);

const erasure = () => import('../../modules/core/controller/operations/erasePersonMemories.js');
const purge = () => import('../../modules/core/lib/asset/purge.js');

/**
 * `core`'s erasure, each function loaded when first called (the rule above), so a test's `vi.mock` of `core/lib/asset/purge.js`
 * (three test files mock it) applies to the purge the answer calls.
 */
const LAZY_ERASURE: PersonMemoryErasure = {
  collectPersonMemoryAssetKeys: async (tx, userId) => (await erasure()).collectPersonMemoryAssetKeys(tx, userId),
  erasePersonMemories: async (tx, userId) => (await erasure()).erasePersonMemories(tx, userId),
  erasePersonMemoryLinks: async (tx, userId) => (await erasure()).erasePersonMemoryLinks(tx, userId),
  erasePersonConfigTemplates: async (tx, userId) => (await erasure()).erasePersonConfigTemplates(tx, userId),
  purgeCollectedAssetObjects: async (collected, reason) => (await purge()).purgeCollectedAssetObjects(collected, reason),
};

/** Fills the slots a memory-only server answers itself. */
export function fillMemoryOnlyForTests(): void {
  provideMemoryOnlyAnswers({
    erasure: LAZY_ERASURE,
    clientErrorMappings: () => { if (mappings === null) throw early('clientErrorMappings'); return mappings; },
    toolRefusal: (error) => { if (toolRefusal === null) throw early('toolRefusal'); return toolRefusal(error); },
  });
}
