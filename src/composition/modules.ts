/**
 * The one list of modules (hadron-server#6153, slice Y; decision D7). The composition builds the server from the
 * manifests named here: the whole schema that /graphql serves, each module's own endpoint, and the published list
 * of those endpoints. A module that has no manifest yet is still composed by name, in the files that import it.
 */
import type { ModuleManifest } from '../shared/lib/moduleManifest.js';
import { authModule } from '../modules/auth/module.js';
import { coreModule } from '../modules/core/module.js';
import { specsModule } from '../modules/specs/module.js';
import { fedModule } from '../modules/fed/module.js';

/** Each manifest under its module's name, with its exact types. */
export const moduleManifests = { auth: authModule, core: coreModule, specs: specsModule, fed: fedModule } as const;

/**
 * The same manifests as a list, lowest module first. The ORDER is the meaning of "below" for the module endpoints: a module's
 * endpoint serves the types of the modules before it in this list (`moduleEndpoints`, `typesFromBelow`), and nothing checks
 * that a module's lower modules (`ALLOWED` in scripts/modules/report-boundaries.mjs) come first. A module added here goes after
 * every module it may import, and before every module that may import it.
 */
export const modules: readonly ModuleManifest[] = Object.values(moduleManifests);

/**
 * #6899 (decision D-2026-12-05-005): the name of every module this server has, as the database records them. A server that
 * lacks a recorded name refuses to start (`recordInstalledModules`). It holds every folder of `src/modules/`, with a
 * manifest or not, and `src/tools/gh/` as `gh`: a server without it would stop mirroring memories to Git, and nobody would be told.
 * `GET /modules` lists endpoints, not these names. A new module folder joins this list; renaming a name here makes every
 * existing database refuse the server.
 */
export const INSTALLED_MODULE_NAMES: readonly string[] = [
  // The modules with a manifest come from `moduleManifests`, so a new manifest cannot be left off this list (#7717 F7).
  ...Object.keys(moduleManifests),
  'platform', 'proj', 'team', 'chatbot', 'analytics', 'billing', 'gh',
];
