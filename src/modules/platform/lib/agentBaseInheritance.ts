/**
 * `platform`'s answer to `core`'s slot `memoryInheritance` (#6153; `core/needs.ts`, "What a memory inherits"): an
 * Agent's base chain, as `effectiveSystemMemory.ts` computes it (cor:dmo:050:14).
 *
 * The record imports only types at load and loads `effectiveSystemMemory.ts` when a member is asked, so the
 * composition and the test setup can both provide this one record, and a test's `vi.mock` of that file still applies.
 * Each member is the function of the same purpose there, with nothing added: `inheritedNodeAtLoc` answers the
 * effective node at the loc only when it is inherited (the memory's own node is `core`'s to read), and `inheritedEdges`
 * reads of each other end what the ask names: its identity and name when it names nothing, which is all `core`'s MCP
 * read projection renders (#6898: `Node.outgoingEdges` and `Node.incomingEdges` ask for the whole node, or, for a batch
 * read under a budget, the identity alone).
 */
import type { InheritedEdge, InheritedEdgeEnds, MemoryInheritance } from '../../core/needs.js';

const body = () => import('./effectiveSystemMemory.js');

export const agentBaseInheritance: MemoryInheritance = {
  effectiveScope: async (db, memoryIds) => (await body()).effectiveScope(db, memoryIds),
  inheritedNodeAtLoc: async (db, memoryId, loc) => {
    const effective = await (await body()).findEffectiveNodeIdByLoc(db, memoryId, loc);
    return effective?.inheritedFrom ? { id: effective.id, memoryId: effective.memoryId, inheritedFrom: effective.inheritedFrom } : null;
  },
  retainEffective: async (db, rows, scope) => (await body()).retainEffective(db, rows, scope),
  stillInherited: async (db, from, row) => (await body()).stillInherited(db, from, row),
  inheritedEdges: async <E extends keyof InheritedEdgeEnds = 'named'>(
    db: Parameters<MemoryInheritance['inheritedEdges']>[0],
    { ends, ...ask }: Parameters<MemoryInheritance['inheritedEdges']>[1],
  ): Promise<InheritedEdge<E>[]> => {
    const { resolveInheritedEdges } = await body();
    if (ends === 'whole') return await resolveInheritedEdges(db, ask) as InheritedEdge<E>[];
    if (ends === 'identity') {
      // Without a budget the walk reads whole rows whatever it is asked, so this ask would hand over more than it names.
      if (ask.maxResults === undefined) throw new Error('inheritedEdges: `ends: identity` needs `maxResults`.');
      return await resolveInheritedEdges(db, { ...ask, maxResults: ask.maxResults, identityOnly: true }) as unknown as InheritedEdge<E>[];
    }
    return await resolveInheritedEdges(db, { ...ask, endpointMetadataOnly: true }) as unknown as InheritedEdge<E>[];
  },
};
