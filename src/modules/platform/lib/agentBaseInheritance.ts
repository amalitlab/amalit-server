/**
 * `platform`'s answer to `core`'s slot `memoryInheritance` (#6153; `core/needs.ts`, "What a memory inherits"): an
 * Agent's base chain, as `effectiveSystemMemory.ts` computes it (cor:dmo:050:14).
 *
 * The record imports only types at load and loads `effectiveSystemMemory.ts` when a member is asked, so the
 * composition and the test setup can both provide this one record, and a test's `vi.mock` of that file still applies.
 * Each member is the function of the same purpose there, with nothing added: `inheritedNodeAtLoc` answers the
 * effective node at the loc only when it is inherited (the memory's own node is `core`'s to read), and `inheritedEdges`
 * asks for the endpoints' identity and name, never their bodies, which is all `core`'s read projection renders.
 */
import type { MemoryInheritance } from '../../core/needs.js';

const body = () => import('./effectiveSystemMemory.js');

export const agentBaseInheritance: MemoryInheritance = {
  effectiveScope: async (db, memoryIds) => (await body()).effectiveScope(db, memoryIds),
  inheritedNodeAtLoc: async (db, memoryId, loc) => {
    const effective = await (await body()).findEffectiveNodeIdByLoc(db, memoryId, loc);
    return effective?.inheritedFrom ? { id: effective.id, memoryId: effective.memoryId, inheritedFrom: effective.inheritedFrom } : null;
  },
  retainEffective: async (db, rows, scope) => (await body()).retainEffective(db, rows, scope),
  stillInherited: async (db, from, row) => (await body()).stillInherited(db, from, row),
  inheritedEdges: async (db, ask) => (await body()).resolveInheritedEdges(db, { ...ask, endpointMetadataOnly: true }),
};
