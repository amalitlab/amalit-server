/**
 * hadron-server#6899 (pull request 4): the registers of a server of `auth` and `core` alone, filled in one place, as
 * `../hooks.ts` fills the full server's. Importing this file fills them; it is the first import of the memory-only entry
 * point (`./index.ts`) after Sentry, and it never imports `../hooks.ts`, so no code of a module above `core` is loaded.
 *
 * | What | Filled by |
 * |---|---|
 * | `auth`'s hooks `ownerRootRenamed`, `usersMerged` | `core` (its handler; `platform`'s is not there) |
 * | the slots `core` fills below it (`auth.organizationsOnceNamed`, `auth.beforePersonMemoriesErased`, `shared/db.authoredNodeFields`) | `core` (`core/fill.ts`, its manifest's `fill`) |
 * | every other required slot of `auth`, `core` and the database client | the memory-only answers (`./answers.ts`) |
 *
 * The optional slots keep their stated defaults: no handle is reserved, a merge preview is refused, no effect follows a node
 * read or write, a memory reads only its own nodes. `platform`'s link reader is not registered: nothing here asks it.
 *
 * Then, as `../hooks.ts` does: the registers are marked filled, and the URN kinds and owner kinds are checked once.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { coreOwnerRootRenamed, coreUsersMerged } from '../../modules/core/lib/ownerRootHandlers.js';
import { fillCore } from '../../modules/core/fill.js';
import { urnKindsByWord } from '../../modules/core/lib/urnKinds.js';
import { ownerKindsByWord } from '../../modules/core/lib/ownerKinds.js';
import { markNeedsComposed } from '../../shared/lib/needs.js';
import { MEMORY_LAYER_CLIENT_ERROR_MAPPINGS } from '../api/graphql/memoryLayerErrorMappings.js';
import { memoryLayerToolRefusal } from '../mcp/memoryLayerToolRefusal.js';
import { provideMemoryOnlyAnswers } from './answers.js';
import {
  collectPersonMemoryAssetKeys,
  erasePersonConfigTemplates,
  erasePersonMemories,
  erasePersonMemoryLinks,
} from '../../modules/core/controller/operations/erasePersonMemories.js';
import { purgeCollectedAssetObjects } from '../../modules/core/lib/asset/purge.js';

registerOwnerRootRenamedHandler('core', coreOwnerRootRenamed);
registerUsersMergedHandler('core', coreUsersMerged);

fillCore();
provideMemoryOnlyAnswers({
  clientErrorMappings: () => MEMORY_LAYER_CLIENT_ERROR_MAPPINGS,
  toolRefusal: memoryLayerToolRefusal,
  erasure: { collectPersonMemoryAssetKeys, erasePersonMemories, erasePersonMemoryLinks, erasePersonConfigTemplates, purgeCollectedAssetObjects },
});

markNeedsComposed();
urnKindsByWord();
ownerKindsByWord();
