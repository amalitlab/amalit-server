/**
 * `amalit_retire_spec` (#3429): the MCP twin of GraphQL `retireSpec`. It DELEGATES to the one door (cor:api:240:01), so
 * the successor test, the refusal ladder, the locks and the composed text are never a second copy. The generic node tools
 * refuse a spec node, and this is the single route an agent has to retire one.
 *
 * #6896: it moved here from `src/composition/mcp/server.ts` unchanged; the composition registers it through specs'
 * manifest (`src/modules/specs/module.ts`), at the place the tool list has always had it.
 */
import { z } from 'zod';
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { AUTHORED_WITH_ARG } from '../../core/mcp/coreToolShapes.js';
import { refusalResult, toolErrorResult } from '../../core/mcp/toolError.js';
import type { AuthoredWithInput } from '../../core/lib/taskUsed.js';
import { retireSpecDoor } from '../api/graphql/schema/resolvers.mutation.retireSpec.js';

/** What specs' tools need from the composed server: the server, and the context a delegated door runs in for this call. */
export interface SpecsMcpHost {
  readonly server: AmalitMcpServer;
  readonly doorCtx: () => Context;
}

// #3429: module scope, so the one parameter shape is shared across server instances (#2260).
const retireSpecArgs = {
  ref: z.string().describe('The spec: a node id or fully-qualified node URN.'),
  form: z.enum(['rescind', 'supersede']).describe('"rescind" retires with no successor; "supersede" retires in favour of an existing successor.'),
  expectedRevision: z.number().int().positive().max(2_147_483_647).describe('REQUIRED. The spec\'s Revision as you read it. A mismatch refuses atomically with [node_write_conflict].'),
  successorRef: z.string().optional().describe('supersede only, required: the existing successor\'s node id or URN, in the same memory.'),
  withdrawn: z.boolean().optional().describe('rescind only: word it as a draft that never took effect.'),
  reason: z.string().optional().describe('Required (not blank) with rescind; optional with supersede.'),
  summary: z.string().optional().describe('Required (not blank) with rescind; with supersede it defaults to the stored abstract.'),
  authoredWith: AUTHORED_WITH_ARG,
};

export function registerSpecsTools({ server, doorCtx }: SpecsMcpHost): void {
  server.tool(
    'amalit_retire_spec',
    'Retire a spec in ONE transaction: form "rescind" (no successor; pass reason and summary, and withdrawn for a draft that never took effect) or "supersede" (pass successorRef, an EXISTING node in the same memory; reason is optional and summary defaults to the stored abstract). The server composes the superseded tag, the banner under the title and the retirement abstract, and for a supersede inserts the one superseded-by edge. expectedRevision (the spec\'s Revision from amalit_get_node) is REQUIRED: a stale read refuses with [node_write_conflict]. It also refuses, writing nothing, a spec that is already retired or already has a superseded-by* link, and an unusable successor. Adds no authority beyond writing the spec.',
    retireSpecArgs,
    async ({ ref, form, expectedRevision, successorRef, withdrawn, reason, summary, authoredWith }) => {
      try {
        const out = await retireSpecDoor(
          {
            ref, form: form === 'rescind' ? 'RESCIND' : 'SUPERSEDE', expectedRevision,
            successorRef: successorRef ?? null, withdrawn: withdrawn ?? null, reason: reason ?? null, summary: summary ?? null,
            authoredWith: authoredWith as AuthoredWithInput | undefined,
          },
          doorCtx(),
        );
        const node = out.node as { id: string; revSeq?: number };
        const edge = out.successorEdge;
        return textResult(
          `spec retired (${form}): ${ref} (id: ${node.id}${node.revSeq != null ? `, revision: ${node.revSeq}` : ''})` +
            (edge ? `\nsuperseded-by edge: ${edge.loc} (id: ${edge.id})` : ''),
        );
      } catch (e) {
        // The typed over-cap refusal reads as the same prose amalit_update_node gives (no code prefix, no server fault).
        if ((e as { extensions?: { code?: string } }).extensions?.code === 'NodeAbstractTooLongError') return refusalResult((e as Error).message);
        return toolErrorResult(e, () => {
          const code = (e as { extensions?: { code?: string } }).extensions?.code;
          return code ? `[${String(code).toLowerCase()}] ${(e as Error).message}` : `Error: ${(e as Error).message}`;
        }, 'amalit_retire_spec:resolver');
      }
    },
  );
}
