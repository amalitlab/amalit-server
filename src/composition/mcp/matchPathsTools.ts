/**
 * #589 — `hadron_match_paths`: thin over `Query.matchPaths`, which owns the gate, the dialect and the limits
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01).
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { resolveReadableMemoryByUrn } from '../../modules/core/mcp/urnResolution.js';
import { MemoryNotFoundError } from '../../modules/core/lib/asset/gate.js';
import { SHAPE_HADRON_MATCH_PATHS } from '../../modules/core/mcp/coreToolShapes.js';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../../shared/lib/urn.js';
import { refusalText } from '../../shared/lib/refEcho.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';

const UNREADABLE = 'Memory not found or invalid. Use hadron_list_memories to see what is available.';

/** One line, so a stored name cannot pose as another line of the answer. */
const oneLine = (value: string) => value.replace(/[\r\n\v\f\u0085\p{Zl}\p{Zp}]+/gu, ' ');

export function registerMatchPathsTools(
  server: McpServer,
  deps: { db: PrismaClient; auth: AuthContext; matchPathsCtx: () => Context },
): void {
  const { db, auth, matchPathsCtx } = deps;

  server.tool(
    'hadron_match_paths',
    'List the nodes of one memory whose stored file path patterns match any of the given paths, for example the review checklists that apply to the files a pull request changes. A node takes part when its properties.appliesWhen.changedPathGlobs is a list of patterns: `*` matches within one path segment, `**` as a whole segment matches any number of segments, `?` matches one character; matching is case-sensitive over the whole path. Braces and character classes are ordinary characters. A node without path patterns (a checklist, for example) is never returned and has to be read separately; `parentRel` limits the search to that node and its subtree, matched on a `:` boundary (`review` takes `review:x`, never `reviews:x`). It is a bare loc (the loc alone, such as `review`) or a node URN of this memory. A node inherited from the base Agent has a URN that names the base memory, which is refused here: to limit the search to such a node, give its loc. Only paths are judged: each match returns its appliesWhen as stored (e.g. diffPredicate, signals) for you to apply.',
    SHAPE_HADRON_MATCH_PATHS,
    async ({ memoryUrn, paths, parentRel }) => {
      try {
        assertFullyQualifiedUrn(memoryUrn, 'memory');
        const reads = (id: string) => canReadMemory(db, auth, id, EXPLICIT_REF);
        const memory = await resolveReadableMemoryByUrn(memoryUrn, reads);
        if (!memory || !(await reads(memory.id))) return refusalResult(UNREADABLE);

        const { matches, skipped } = await resolvers.Query.matchPaths(
          {}, { memoryRef: memory.id, paths, parentRel }, matchPathsCtx(),
        );
        const blocks = matches.map((m) => [
          `- **${oneLine(m.name)}**`,
          `  urn: ${oneLine(m.urn)}`,
          `  loc: ${oneLine(m.loc)}`,
          `  matched: ${oneLine(JSON.stringify(m.patterns))}`,
          `  appliesWhen: ${oneLine(JSON.stringify(m.appliesWhen))}`,
          ...(m.inheritedFrom ? [`  inherited from: ${oneLine(m.inheritedFrom.agentUrn)}`] : []),
        ].join('\n'));
        const note = skipped.length === 0 ? [] : [[
          `Note: ${skipped.length} node(s) were skipped because their stored patterns cannot be used:`,
          ...skipped.map((s) => `- ${s.urn}: ${s.reason}`),
        ].join('\n')];
        return textResult([`Found ${matches.length} node(s).`, ...blocks, ...note].join('\n\n'));
      } catch (e) {
        if (e instanceof MemoryNotFoundError) return refusalResult(UNREADABLE);
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        if (e instanceof GraphQLError && e.extensions?.code === 'BAD_USER_INPUT') {
          return refusalResult(`[bad_user_input] ${e.message}`);
        }
        return toolErrorResult(e, () => (e instanceof Error ? e.message : 'Matching failed.'), 'hadron_match_paths');
      }
    },
  );
}
