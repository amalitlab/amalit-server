/**
 * specs' manifest (hadron-server#6896, slice 32 of #6864; decisions D7 and D10): what specs contributes to a server.
 * D10 makes specs the pilot from above, so the composition reaches it only through this file, read from its list of
 * modules (src/composition/modules.ts); `src/composition/test/specsThroughManifest6896.test.ts` holds that.
 *
 * specs has no endpoint of its own (D15), so it carries no `graphql` part: its resolvers join the composed schema that
 * `/graphql` serves, whose schema text stays in the composition.
 */
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { specDocumentQueries } from './api/graphql/schema/resolvers.specDocument.js';
import { retireSpecMutations } from './api/graphql/schema/resolvers.mutation.retireSpec.js';
import { searchReplaceSpecMutations } from './api/graphql/schema/resolvers.searchReplaceSpec.js';
import { specCorpusMutations, specCorpusQueries, specCorpusRenumberMutations } from './api/graphql/schema/resolvers.specCorpus.js';
import { SPEC_DOCUMENT_CALL_COST, SPEC_DOCUMENT_MAX_NODES } from './lib/specDocument/limits.js';
import { lintSpec } from './lib/specLint.js';
import { registerSpecsTools } from './mcp/retireSpecTool.js';

export const specsModule = defineModule({
  name: 'specs',
  schema: {
    Query: { ...specCorpusQueries, ...specDocumentQueries },
    Mutation: { ...specCorpusMutations, ...retireSpecMutations, ...searchReplaceSpecMutations, ...specCorpusRenumberMutations },
    Node: {
      /** #5109 — spec content lint: pure on the stored text, under the node's own read gate (the parent resolved it). */
      specLint: (n: { loc: string; name?: string | null; role?: string | null; tags?: string[] | null; content?: string | null }) =>
        n.content === undefined ? null : lintSpec({ loc: n.loc, name: n.name, role: n.role, tags: n.tags, content: n.content }),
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
