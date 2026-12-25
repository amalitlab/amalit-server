/**
 * `core`'s many-node writes over MCP: `amalit_replace_text` and `amalit_update_nodes` (#7499, PR 3 of 4: moved from the
 * composition's MCP server).
 *
 * Both call `core`'s own `nodeMutations`; the lint text a boot-prompt source adds to the answer comes from the host.
 */
import { db } from '../../../shared/integrations/db/client.js';
import { unstorableTextText } from '../../../shared/lib/unstorableTextInput.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { nodeMutations } from '../api/graphql/schema/resolvers.mutation.node.js';
import { includePinWarningsFor, renderIncludePinWarnings } from '../lib/includes/plainPinWarnings.js';
import { SHAPE_HADRON_REPLACE_TEXT, SHAPE_HADRON_UPDATE_NODES } from './coreToolShapes.js';
import { mcpReadsTask } from './taskReadGate.js';
import { toolErrorResult } from './toolError.js';
import { memoizedMemoryUrnLookup, nodeUrn } from './urnResolution.js';

export function registerBulkWriteTools(
  server: AmalitMcpServer,
  { auth, writeLint }: {
    auth: AuthContext;
    /** #2048: the lint warnings that hold now for a node just written, as text to append ('' when none). */
    writeLint: (node: string | { memoryId: string; loc: string }) => Promise<string>;
  },
): void {

  /** Most changed nodes whose lint one amalit_replace_text result checks; the rest are disclosed, never silently dropped. */
  const REPLACE_LINT_MAX_NODES = 100;


  // ── amalit_replace_text ──────────────────────────────────────────────
  //
  // Bulk literal/regex search-and-replace across many nodes at once. Delegates
  // to the GraphQL searchReplaceInNodes resolver so there is ONE implementation
  // of the write invariants (per-memory auth, encryption, revision history,
  // abstract-staleness, re-embedding, git mirror). Unlike the other MCP write
  // tools (#206), the delegated path encrypts/decrypts correctly because the
  // resolver owns that logic.

  server.tool(
    'amalit_replace_text',
    "Search-and-replace a piece of text across MANY nodes in one call. Selection is the union of explicit node URNs and whole memories (memoryUrns), optionally narrowed to a subtree by 'prefix' (a parent loc — matches that node plus its descendants on ':' path boundaries, so 'auth' matches 'auth' and 'auth:tokens' but not 'authoring'; requires memoryUrns). Searches the chosen text fields (content, name, alias, description, abstract, tags); JSON fields are not touched. Literal substring match by default; set regex:true to treat oldText as a regular expression and newText as a replacement pattern (supports $1/$& backrefs). ALWAYS run with dryRun:true first to preview match counts before writing — this tool can rewrite a lot of nodes at once. Governed nodes and Channel addresses are protected and reported as skipped rather than searched. Multi-node runs are all-or-nothing: a node whose edited field would violate a field cap (e.g. the 2000-character abstract cap, whose refusal reports the edit's delta and remaining headroom) refuses the WHOLE batch before any write — nothing is partially applied; fix the edit and re-run. Honors write permissions, revision history (each change is undoable), and re-embeds changed nodes.",
    SHAPE_HADRON_REPLACE_TEXT,
    async ({ oldText, newText, nodeUrns, memoryUrns, prefix, fields, caseInsensitive, regex, dryRun, authoredWith }) => {
      // Build a GraphQL Context from the MCP auth. Include appId + sessionId so
      // app-keyed write authorization (requireMemoryWriteAccess) resolves the
      // same way it does for amalit_create_node / amalit_update_node.
      const ctx: Context = {
        db,
        readsAuthorTask: mcpReadsTask(auth), // #1329
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      };

      // The resolver accepts IDs OR URNs for both selectors, so URNs pass
      // through unchanged.
      try {
        const result = await nodeMutations.searchReplaceInNodes(
          {},
          {
            input: {
              authoredWith,
              oldText,
              newText,
              nodeRefs: nodeUrns,
              memoryRefs: memoryUrns,
              prefix,
              fields,
              caseInsensitive: caseInsensitive ?? false,
              regex: regex ?? false,
              dryRun: dryRun ?? false,
            },
          } as never,
          ctx,
        );

        // Render a compact, URN-addressed summary.
        const memoryUrnOf = memoizedMemoryUrnLookup();
        const lines = await Promise.all(
          result.results.map(async (r: { loc: string; memoryId: string; replacements: number; fields: Array<{ field: string; matches: number }> }) => {
            const urn = await nodeUrn(r.loc, r.memoryId, memoryUrnOf);
            const breakdown = r.fields.map((f) => `${f.field}×${f.matches}`).join(', ');
            return `  - ${urn} (${r.replacements}: ${breakdown})`;
          }),
        );

        const verb = result.dryRun ? 'Would replace' : 'Replaced';
        const header =
          `${verb} ${result.totalReplacements} occurrence(s) across ` +
          `${result.nodesChanged} of ${result.nodesScanned} node(s) scanned` +
          (result.dryRun ? ' (dry run — nothing written).' : '.');

        const coverage =
          `Coverage: ${result.nodesSelected} selected; ${result.nodesScanned} scanned; ` +
          `${result.nodesSkipped} skipped/protected ` +
          `(${result.skipCounts.governed} governed, ` +
          `${result.skipCounts.protectedAddress} protected address).`;

        // #2285: explain the existing aggregate skip, without inferring or
        // exposing a selected node's kind or changing the resolver's gates.
        const guidance: string[] = [];
        if (result.nodesScanned === 0 && result.nodesSkipped > 0) {
          guidance.push('Selected nodes were skipped before text scanning; 0 scanned does not mean those selected nodes were not found.');
        }
        if (result.skipCounts.governed > 0) {
          guidance.push('Governed nodes require their own update door: tasks use amalit_update_task; reviews use amalit_update_review; specs use the CLI amalit spec commands (no MCP spec door). Other governed kinds require their owning operation. From the CLI, `amalit node update <urn>` routes a node of one governed kind (task, review or spec) through its own door by itself.');
        }
        // #2048: lint warnings of each boot-prompt source this call changed (a dry run changed nothing).
        const lintLines: string[] = [];
        for (const item of result.results) {
          const warning = renderIncludePinWarnings(await includePinWarningsFor(ctx, item));
          if (warning) lintLines.push(warning);
        }
        if (!result.dryRun) {
          const changed = result.results.filter((x: { replacements: number }) => x.replacements > 0);
          for (const r of changed.slice(0, REPLACE_LINT_MAX_NODES)) {
            const text = await writeLint({ memoryId: r.memoryId, loc: r.loc });
            if (text) lintLines.push(`${await nodeUrn(r.loc, r.memoryId, memoryUrnOf)}:${text}`);
          }
          if (changed.length > REPLACE_LINT_MAX_NODES) {
            lintLines.push(`Lint warnings not checked for ${changed.length - REPLACE_LINT_MAX_NODES} of ${changed.length} changed node(s); read a boot-prompt node with amalit_get_node to see its lint warnings.`);
          }
        }
        return textResult([header, coverage, ...guidance, ...lines, ...lintLines].join('\n'));
      } catch (e) {
        return toolErrorResult(e, () => unstorableTextText(e) ?? `Error: ${e instanceof Error ? e.message : 'search-and-replace failed'}`, 'amalit_replace_text:resolver');
      }
    },
  );

  // ── amalit_update_nodes (#332) ───────────────────────────────────────
  //
  // The batch classification update: ONE shared patch (nodeType, tags, objectType, seq) over an explicit node list.
  // A thin wrapper over the GraphQL `updateNodes` resolver, which runs every node through the single update's own
  // path, so there is one implementation of the write invariants and the gates of amalit_update_node apply per node.

  server.tool(
    'amalit_update_nodes',
    "Apply ONE shared classification change to an explicit list of nodes in one call: set nodeType, REPLACE the tag set, set or clear objectType, set or clear seq (at least one), with one shared `reason` recorded as every changed node's revision label. Content, name, role and every other field are NOT accepted (an argument this tool does not declare is refused, never ignored): use amalit_update_node for those. At most 50 nodes; an empty list or the same reference twice is refused before anything is read. Every gate of amalit_update_node applies to each node; a node a gate refuses is reported SKIPPED with that gate's code and never fails the batch, and a node that is missing, deleted or not visible to you is UNAVAILABLE (one answer, no reason). NOT all-or-nothing: each node is its own transaction, so earlier nodes stay written if a later one is skipped, and the result says so, one line per node in request order. Run with dryRun:true first to see every outcome without writing anything. Takes ONE authoredWith claim for the whole batch (the task you followed, or \"none\" with a reason), judged once before any node is read: a claim naming a task you do not list refuses the whole call, and so does a call with no claim where the deployment refuses unclaimed writes. A node whose role rule names an author task passes only when it names the claimed task, otherwise it is SKIPPED; a changed node no rule governs has its authorship stamp cleared to unknown (a seq-only change keeps it: seq is ordering, not authored content). A server fault on one node fails the call with an error instead of being reported as SKIPPED; the nodes handled before the fault stay written and the error does not list them. A dry run cannot rule such a fault out.",
    SHAPE_HADRON_UPDATE_NODES,
    async ({ urns, nodeType, tags, objectType, seq, reason, dryRun, authoredWith }) => {
      const ctx: Context = {
        db,
        readsAuthorTask: mcpReadsTask(auth),
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      };
      try {
        const result = await nodeMutations.updateNodes(
          {},
          { input: { nodes: urns, patch: { nodeType, tags, objectType, seq }, reason, dryRun: dryRun ?? false, authoredWith } } as never,
          ctx,
        ) as { dryRun: boolean; results: Array<{ ref: string; status: string; reason?: string; revision?: number }> };
        const count = (status: string) => result.results.filter((r) => r.status === status).length;
        const header = result.dryRun
          ? `Dry run, nothing written: ${count('WOULD_UPDATE')} would update, ${count('UNCHANGED')} unchanged, ${count('SKIPPED')} skipped, ${count('UNAVAILABLE')} unavailable (of ${result.results.length}).`
          : `${count('UPDATED')} updated, ${count('UNCHANGED')} unchanged, ${count('SKIPPED')} skipped, ${count('UNAVAILABLE')} unavailable (of ${result.results.length}). Each node was its own write: the ones marked UPDATED are written whatever the others say.`;
        const lines = result.results.map((r) =>
          `  - ${r.status} ${r.ref}${r.reason ? ` [${r.reason}]` : ''}${r.revision != null ? ` (revision ${r.revision})` : ''}`);
        return textResult([header, ...lines].join('\n'));
      } catch (e) {
        return toolErrorResult(e, () => unstorableTextText(e) ?? `Error: ${e instanceof Error ? e.message : 'batch update failed'}`, 'amalit_update_nodes:resolver');
      }
    },
  );
}
