/**
 * specs' manifest (hadron-server#6896, slice 32 of #6864; decisions D7 and D10): what specs contributes to a server.
 * D10 makes specs the pilot from above, so the composition reaches it only through this file, read from its list of
 * modules (src/composition/modules.ts); `src/composition/test/specsThroughManifest6896.test.ts` holds that.
 *
 * specs has no endpoint of its own (D15), so it carries no `graphql` part: its resolvers join the composed schema that
 * `/graphql` serves, whose schema text stays in the composition.
 */
import { defineModule, mergeResolverMaps } from '../../shared/lib/moduleManifest.js';
import { specDocumentQueries } from './api/graphql/schema/resolvers.specDocument.js';
import { retireSpecMutations } from './api/graphql/schema/resolvers.mutation.retireSpec.js';
import { searchReplaceSpecMutations } from './api/graphql/schema/resolvers.searchReplaceSpec.js';
import { specCorpusMutations, specCorpusQueries, specCorpusRenumberMutations } from './api/graphql/schema/resolvers.specCorpus.js';
import { SPEC_DOCUMENT_CALL_COST, SPEC_DOCUMENT_MAX_NODES } from './lib/specDocument/limits.js';
import { lintSpec, newBodyEndBudget, type BodyEndBudget } from './lib/specLint.js';
import { registerSpecsTools } from './mcp/retireSpecTool.js';

/** #7388 — one budget per request: every `specLint` of the request, in a list or under aliases, is resolved with the same context object. */
const bodyEndBudgets = new WeakMap<object, BodyEndBudget>();
function bodyEndBudgetOf(ctx: object | undefined): BodyEndBudget {
  const budget = (ctx && bodyEndBudgets.get(ctx)) ?? newBodyEndBudget();
  if (ctx) bodyEndBudgets.set(ctx, budget);
  return budget;
}

export const specsModule = defineModule({
  name: 'specs',
  composedResolvers: {
    // Merged with a guard, not spread: a field two of these maps define would otherwise silently take the later one,
    // and the composed map's duplicate test sees only the merged object (#6896, BLIND F1).
    Query: mergeResolverMaps('specs.Query', specCorpusQueries, specDocumentQueries),
    Mutation: mergeResolverMaps('specs.Mutation', specCorpusMutations, retireSpecMutations, searchReplaceSpecMutations, specCorpusRenumberMutations),
    Node: {
      /** #5109 — spec content lint: pure on the stored text, under the node's own read gate (the parent resolved it). */
      specLint: (n: { loc: string; name?: string | null; role?: string | null; tags?: string[] | null; content?: string | null }, _args?: unknown, ctx?: object) =>
        n.content === undefined ? null : lintSpec({ loc: n.loc, name: n.name, role: n.role, tags: n.tags, content: n.content }, bodyEndBudgetOf(ctx)),
    },
  },
  admission: {
    // #1302: `specDocument` refuses a document over its cap, so `entries` never exceeds it.
    fixedListSize: { 'SpecDocument.entries': SPEC_DOCUMENT_MAX_NODES },
    // #1302: `specDocument` reads and renders the whole document for `{ markdown }` as much as for `entries`.
    fixedFieldCost: { 'Query.specDocument': SPEC_DOCUMENT_CALL_COST },
  },
  mcpTools: registerSpecsTools,
});
