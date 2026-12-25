/**
 * `amalit_find_nodes` (#7499, PR 2 of 4: moved from the composition's MCP server). It delegates to `core`'s own
 * `findNodes` resolver (the composed map serves the same function: `moduleResolverMapsMatchComposed.test.ts`), and an
 * inherited hit's edges come from the slot `memoryInheritance` (`inheritedEdges`, whose filler walks the edges the tool
 * walked before, with each other end's identity and name). The search scope is the connection's, from the host.
 */
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { db } from '../../../shared/integrations/db/client.js';
import { isCiphertext } from '../../../shared/lib/crypto.js';
import { portalUrlForUrn } from '../../../shared/lib/portalUrl.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { emitEntityUrnV2 } from '../../../shared/lib/urnEmit.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { transportRateIdentity } from '../../auth/lib/rateLimit/identity.js';
import { admitOperationRate } from '../../auth/lib/rateLimit/index.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { nodeQueries } from '../api/graphql/schema/resolvers.query.node.js';
import { withoutUnrelatedPublic } from '../lib/auth/unrelatedPublicMemory.js';
import { commentHitInfo, commentHitLabel } from '../lib/comments/hitLabel.js';
import { COMMENT_NODE_TYPE } from '../lib/comments/index.js';
import { isAbstractUnverified } from '../lib/contentHash.js';
import { governedKindAnnotation } from '../lib/edgeGovernedKind.js';
import { normalizeFindNodesPaging } from '../lib/findNodesPaging.js';
import type { InheritedFrom } from '../lib/inheritedFrom.js';
import { inheritedEdges } from '../lib/memoryInheritance.js';
import { InvalidParentRelError, validateParentRel } from '../lib/parentRel.js';
import { checkLocsFilter, LocsFilterError } from '../lib/retrieval/locList.js';
import { checkNodeTypesFilter, NodeTypesFilterError } from '../lib/retrieval/nodeTypeList.js';
import type { NodeWhere } from '../lib/retrieval/nodeWhere.js';
import type { SearchScopeResolution } from '../lib/scopes.js';
import { canReadMemory, EXPLICIT_REF, getAccessibleMemoryIds } from './access-control.js';
import { mcpNodeBranchScopes } from './branchRead.js';
import { SHAPE_HADRON_FIND_NODES } from './coreToolShapes.js';
import { concealUnreadableEdgeEnds } from './readProjection.js';
import { scopeNoteLine } from './searchScopeNote.js';
import { refusalResult, toolErrorResult } from './toolError.js';
import { memoizedMemoryUrnLookup, nodeUrn, nodeUrnResult, resolveParentForRead, resolveReadableMemoryByUrn } from './urnResolution.js';

/** #7217: the largest offset amalit_find_nodes takes, GraphQL's Int maximum (cor:api:090:04, one rule on every transport). */
const MAX_FIND_NODES_OFFSET = 2147483647;

export function registerNodeFindTools(
  server: AmalitMcpServer,
  { auth, searchScope }: {
    auth: AuthContext;
    searchScope: (scopeArg: string | undefined, hasExplicitSelector: boolean) => Promise<SearchScopeResolution | null>;
  },
): void {
  const mcpSearchScope = searchScope;

  // ── amalit_find_nodes ─────────────────────────────────────────────────────────

  server.tool(
    'amalit_find_nodes',
    'Relevance-ranked full-text search across nodes. Keyword mode (default) runs Postgres full-text search: terms are STEMMED (so "running" matches "run"), results are RANKED by field-weighted relevance (name/alias > loc/tags > description/abstract > body/data), and BODY + abstract ARE indexed. Boolean operators are supported — `(banana OR apple) AND shake`, quoted phrases, and `-term` / `NOT term` — operator words are UPPERCASE-ONLY (lowercase and/or/not are plain terms, so natural phrases search literally), and malformed boolean syntax degrades to a literal phrase search instead of erroring. A query is at most 512 characters (longer is refused, never truncated) and at most 64 terms, nested 8 deep (beyond that it runs as a literal phrase); a query that only excludes terms (`-foo`, `a OR -b`) is refused, so put at least one required term in every OR branch (`foo -bar`). A plain multi-word query ANDs its terms; if that matches nothing, the search auto-relaxes to OR (any term) and flags [degraded:and_relaxed_to_or] — so a single off-corpus word doesn\'t dead-end the query. Pass `query: "*"` (or `""`) to list every node (survey mode) — useful as a first pass before adding to a memory. mode:vector / mode:hybrid run semantic search over the memory\'s vector index; mode:regex matches a POSIX regular expression against node text. To browse the tree structure, use `amalit_list_nodes` instead. Scope with `parentRel` (a subtree), `memoryUrn` (one memory), or `memoryUrns` (a set); pass `allMemories: true` to search every memory you can read that you have a tie to (public memories your organization neither owns nor subscribes to, and no App of yours reaches, stay out unless you name them with `memoryUrn` / `memoryUrns`) — the stemmed, ranked org-wide "does anyone know about X?" probe (this is the right tool for cross-memory concept/content questions; amalit_search matches literal substrings only). Each scored hit shows its score as a percentage of the top hit; when many hits sit in a narrow band the result carries a [weak_results] note, meaning the ranking found nothing clearly relevant — treat that as "the answer is probably not here" rather than reading the whole list. Use `minScore` to drop weak hits and `limit` to widen the default 10-hit page. Every page says whether more results follow (#7217, cor:api:120:04): a `[has_more]` note means more results follow and names the `offset` to send for the next page; a `[has_more_unknown]` note means this search does not say (vector, hybrid, any `minScore`, passages), with the next `offset` if you want to look; no paging note means this is the last page. Pass `offset` (default 0) to read a later page. Soft-deleted nodes are excluded. Each hit in the default view carries a `URL:` line — the node\'s portal link; copy it verbatim when citing a source to a human rather than building a link from the URN (`brief: true` omits it, as it omits the abstract).',
    SHAPE_HADRON_FIND_NODES,
    async ({ query, mode, parentRel, memoryUrn, memoryUrns, allMemories, isRunnable, hasOpenThreads, role, objectType, nodeType, nodeTypes, nodeKind, childrenOf, locs, brief, limit, offset, minScore, expand, granularity, where, scope }) => {
      // #3113 — the shape of `nodeTypes` is judged first, before any scope work or
      // early return below, with the one validator the resolver also runs.
      try {
        checkNodeTypesFilter({ nodeType, nodeTypes }, 'amalit_find_nodes');
      } catch (e) {
        if (e instanceof NodeTypesFilterError) return refusalResult(e.message);
        throw e;
      }
      // #5556 — likewise `locs`, with the resolver's own validator, before any scope work or early return.
      try {
        checkLocsFilter({ locs }, 'amalit_find_nodes');
      } catch (e) {
        if (e instanceof LocsFilterError) return refusalResult(e.message);
        throw e;
      }
      try {
        validateParentRel(parentRel);
      } catch (e) {
        if (e instanceof InvalidParentRelError) return refusalResult(e.message);
        throw e;
      }

      // PR2 (#403): delegate retrieval to resolvers.Query.findNodes (the unified
      // cor:api:090 engine) instead of re-implementing keyword/vector/hybrid
      // inline. This is what adopts the Postgres FTS keyword semantics (stemmed,
      // relevance-ranked, boolean operators, body + abstract indexed) on the MCP
      // surface. Scope resolution + the BOLA gates below stay HERE (the MCP
      // surface's memoryUrn / parentRel resolution, canReadMemory checks, and the
      // exact "not found" strings are its contract); the resolved scope is handed
      // to findNodes as filter.memoryIds / filter.locPrefix, and the envelope is
      // re-rendered into the tool's text output.
      const effectiveMode = mode ?? 'keyword';

      // Spec 033 US2 — chunk granularity requires explicit mode:vector. MCP's
      // default mode is keyword (no chunks); hybrid's RRF is node-level.
      if (granularity === 'chunk' && effectiveMode !== 'vector') {
        return textResult(
          `granularity:chunk requires mode:vector (got mode:${effectiveMode}). Hybrid + chunk passages is out of v1.`,
        );
      }

      // Survey mode: "*" / "" lists every node in the lexical modes, but is
      // meaningless to a vector embedder — reject it up front for vector/hybrid
      // (preserves the pre-delegation [empty_vector_query] contract). For the
      // lexical modes it maps to a query-omitted findNodes call (filtered list).
      // createTestableMcpServer bypasses zod validation (the test-parity gap),
      // so coerce a non-string query before .trim() rather than crash.
      const safeQuery = typeof query === 'string' ? query : '';
      const trimmedQuery = safeQuery.trim();
      const isSurvey = trimmedQuery === '' || trimmedQuery === '*';
      if (isSurvey && (effectiveMode === 'vector' || effectiveMode === 'hybrid')) {
        return textResult(
          `Note: empty or "*" queries are keyword-only (survey mode); supply a natural-language query for mode:${effectiveMode}. [empty_vector_query]\n\nFound 0 node(s).`,
        );
      }

      const trimmedParentRel = parentRel?.trim();
      const accessibleMemoryIds = await getAccessibleMemoryIds(db, auth);
      // #5412 section 5: memories read only under a branch pass the pre-gates below; findNodes restricts them to the branch in
      // its statement (it judges the same grants, from the same key, through the context built below).
      const branches = await mcpNodeBranchScopes(db, auth);
      const readableOrBranch = async (id: string) => branches.has(id) || await canReadMemory(db, auth, id, EXPLICIT_REF);

      // The canonical point gate confines session-bound keys and admits the sole
      // 0114 B exception (named PUBLIC knowledge). Do not intersect a second,
      // narrower session-only map here: it would undo that shared read rule.

      // Resolved scope handed to findNodes. When neither memoryUrn nor a
      // memory-resolvable parentRel is supplied, both stay undefined and
      // findNodes falls back to its own accessible-set scoping.
      let filterMemoryRefs: string[] | undefined;
      let filterLocPrefix: string | undefined;

      // #498 — at most one memory selector. memoryUrn (single), memoryUrns (a
      // set), and allMemories (everything accessible) are three ways to say
      // "where"; combining them is ambiguous. allMemories needs no scope work —
      // leaving filterMemoryRefs undefined makes findNodes use the accessible set
      // (session-scoped downstream); it exists as the explicit, discoverable
      // form of "omit the scope" so agents reach for the org-wide probe.
      const memSelectors = [
        memoryUrn ? 'memoryUrn' : null,
        memoryUrns && memoryUrns.length > 0 ? 'memoryUrns' : null,
        allMemories ? 'allMemories' : null,
      ].filter(Boolean);
      if (memSelectors.length > 1) {
        return textResult(
          `Pass only one memory scope — got ${memSelectors.join(' + ')}. Use memoryUrn (one), memoryUrns (a set), or allMemories (every memory you can read that you have a tie to).`,
        );
      }

      // Scope to memory URN if provided. Spec 022 (FR-003): no fallback to the
      // active memory — the caller supplies a fully-qualified URN. #188: route
      // through canReadMemory so personal/private memories (FR-016 strict
      // ownership; ADMIN/OWNER do NOT bypass) and non-admin scope gating both
      // apply. Match amalit_get_node's "not found" phrasing so absence and
      // denial are indistinguishable.
      if (memoryUrn) {
        try {
          assertFullyQualifiedUrn(memoryUrn, 'memory');
        } catch (e) {
          if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
          throw e;
        }
        const mem = await resolveReadableMemoryByUrn(memoryUrn, readableOrBranch);
        if (
          !mem ||
          !(await readableOrBranch(mem.id))
        ) {
          return textResult(
            `Memory not found or invalid. Use amalit_list_memories to see what is available.`,
          );
        }
        filterMemoryRefs = [mem.id];
      }

      // Scope to a SET of memories (#498). Each URN gets the SAME gates as the
      // single-memory path (qualification + canReadMemory + session boundary),
      // so absence and denial stay indistinguishable per the memoryUrn contract.
      // Dedup + resolve in parallel (#567 review, Gemini); surface the first
      // failure in input order.
      if (memoryUrns && memoryUrns.length > 0) {
        const resolved = await Promise.all(
          [...new Set(memoryUrns)].map(async (urn): Promise<{ id: string } | { error: string }> => {
            try {
              assertFullyQualifiedUrn(urn, 'memory');
            } catch (e) {
              if (e instanceof UrnNotQualifiedError) return { error: refusalText(e) };
              throw e;
            }
            const mem = await resolveReadableMemoryByUrn(urn, readableOrBranch);
            if (
              !mem ||
              !(await readableOrBranch(mem.id))
            ) {
              return {
                error: `Memory not found or invalid. Use amalit_list_memories to see what is available.`,
              };
            }
            return { id: mem.id };
          }),
        );
        const bad = resolved.find((r): r is { error: string } => 'error' in r);
        if (bad) return refusalResult(bad.error);
        filterMemoryRefs = resolved.map((r) => (r as { id: string }).id);
      }

      // Explicit org-wide scope (#498). Materialize the readable set so
      // SYSTEM-class memories are included: findNodes hides class='system' on a
      // scope-less broad search, but explicit ids bypass that (#567 review,
      // Codex), so a bare undefined here would silently drop the agent's own
      // system memory despite "every memory you can read". accessibleMemoryIds
      // is a list for every caller (#6715: a platform admin's too). The
      // resolver re-gates whatever ids we pass, so this cannot broaden beyond
      // the caller's actual reach.
      if (allMemories) {
        // #470: `allMemories` names no memory, so the PUBLIC ones the caller has no tie to stay out (the resolver reads
        // a materialised list as named).
        filterMemoryRefs = await withoutUnrelatedPublic(db, auth, accessibleMemoryIds);
        // #5412: and every branch-only memory (restricted to its branch by findNodes), as a broad GraphQL search has them.
        filterMemoryRefs = [...new Set([...filterMemoryRefs, ...branches.keys()])];
      }

      // #2526: the explicit-parent gate is shared with list_nodes; discovery
      // cannot hide a directly readable owner memory before authorization.
      if (trimmedParentRel) {
        const parent = await resolveParentForRead(trimmedParentRel, memoryUrn, accessibleMemoryIds, auth, branches);
        if (!parent.ok) {
          return parent.kind === 'notFound'
            ? textResult(`No nodes found matching "${safeQuery}".`)
            : refusalResult(parent.message);
        }
        filterLocPrefix = parent.loc;
        if (parent.memoryId) filterMemoryRefs = [parent.memoryId];
      }

      // Build a GraphQL Context from the MCP auth, including appId + sessionId so
      // access scoping resolves the same way it does for the other delegating
      // tools. Both fields are load-bearing and were once omitted — the #206
      // finding. (The `gqlCtx` helper that omitted them is gone with the
      // chatbot tools, #1141; the requirement it got wrong is not.)
      const ctx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        limiterIdentity: auth.limiterIdentity,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        // #5412: the key, so findNodes judges the App's read grants (whole and branch) from the same key the pre-gates did.
        appKeyId: auth.appKeyId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      };

      // Spec 049 Phase 3 — the ladder. An explicit selector above outranks the
      // ambient rungs; a scope named in the call intersects with it.
      let scopeRes: SearchScopeResolution | null = null;
      let scopeOrgId: string | undefined;
      try {
        scopeRes = await mcpSearchScope(scope, memSelectors.length > 0 || !!trimmedParentRel);
      } catch (e) {
        if (e instanceof ScopeGraphQLError) return refusalResult(`[${String(e.extensions?.code ?? 'error').toLowerCase()}] ${e.message}`);
        throw e;
      }
      if (scopeRes?.memoryIds) {
        const inScope = new Set(scopeRes.memoryIds);
        filterMemoryRefs = filterMemoryRefs ? filterMemoryRefs.filter((id) => inScope.has(id)) : scopeRes.memoryIds;
        if (filterMemoryRefs.length === 0) {
          // This valid empty result returns before the resolver. Charge it
          // here once through the same admission engine, without turning an
          // empty filter into an unscoped core retrieval.
          try {
            await admitOperationRate(ctx,db,'FAN_OUT_READS',auth.limiterIdentity ?? transportRateIdentity(auth));
          } catch(error) {
            return toolErrorResult(error,()=>error instanceof Error ? error.message : 'Search failed.','amalit_find_nodes');
          }
          return textResult(`${scopeNoteLine(scopeRes)}\n\nFound 0 node(s) — ${memSelectors.length ? 'the memories you named are outside this scope' : 'this scope lists no memory you can read'}.`);
        }
      }
      // #1987: as in the resolver, the global view's materialised list still
      // takes the org narrowing (App-memory exclusion of the runnable catalogue).
      if (scopeRes?.kind === 'global') scopeOrgId = scopeRes.orgScopeId ?? undefined;
      // Every scoped return below — passages, the vector diagnostics, the node
      // list — starts with the disclosure (Codex + Copilot on PR #1161).
      const scopePrefix = scopeRes ? `${scopeNoteLine(scopeRes)}\n\n` : '';

      // #7217 (cor:api:090:04): one paging rule on every transport. The page is normalized here with the resolver's own
      // normalizer, so the next offset a note names is the offset sent plus the page size actually used after the
      // clamp (#497: 10 for a query, 20 for survey mode), never plus the hits shown: hydration can show fewer.
      // #7217: GraphQL's Int type bounds offset at 2147483647; past the database's bigint an OFFSET is an
      // internal error, so MCP holds the same bound and refuses a larger one loudly. The shape says it too; this line
      // also covers callers that bypass the schema.
      if (typeof offset === 'number' && offset > MAX_FIND_NODES_OFFSET) {
        return refusalResult(`offset must be at most ${MAX_FIND_NODES_OFFSET} (the GraphQL Int bound, one paging rule on every transport).`);
      }
      const paging = normalizeFindNodesPaging(limit ?? (isSurvey ? 20 : 10), offset);
      const nextOffset = paging.offset + paging.limit;
      // #7217: never name an offset the bound above refuses; past it, say so instead.
      const nextStep = (purpose: string): string =>
        nextOffset <= MAX_FIND_NODES_OFFSET
          ? `send offset: ${nextOffset} ${purpose}.`
          : `the next page starts past the largest offset this tool takes (${MAX_FIND_NODES_OFFSET}); narrow the search to reach it.`;
      /**
       * #7217 (cor:api:120:04): the paging note a page from the search ends with. true: more results follow. false: none,
       * so no note. null (vector, hybrid, any minScore, passages): the search does not say, which must never read like
       * false (cor:api:120:04 records null as "this read does not say", never "no more"; the null stays under #2212).
       */
      const pagingNote = (hasMore: boolean | null | undefined): string | null =>
        hasMore === false
          ? null
          : hasMore === true
            ? `Note: more results follow this page; ${nextStep('for the next page')} [has_more]`
            : `Note: this search does not say whether more results follow; ${nextStep('to look at the next page')} [has_more_unknown]`;
      const withPagingNote = (text: string, hasMore: boolean | null | undefined): string => {
        const line = pagingNote(hasMore);
        return line ? `${text}\n\n${line}` : text;
      };
      let result: Awaited<ReturnType<typeof nodeQueries.findNodes>>;
      try {
        result = await nodeQueries.findNodes(
          {},
          {
            // Survey mode → omit query so findNodes returns the filtered list
            // (subsumes the old matchesQuery "*" / "" path).
            query: isSurvey ? undefined : safeQuery,
            mode: effectiveMode,
            orgRef: scopeOrgId,
            filter: {
              memoryRefs: filterMemoryRefs,
              isRunnable: isRunnable ?? undefined,
              hasOpenThreads: hasOpenThreads ?? undefined,
              role: role ?? undefined,
              contentScope: nodeKind ?? undefined, // #1678: MCP nodeKind → GraphQL contentScope
              objectType: objectType ?? undefined,
              nodeType: nodeType ?? undefined, // #331: exact-match pass-through to NodeFilter.nodeType
              nodeTypes: nodeTypes ?? undefined, // #3113: the explicit list, through the same resolver
              locPrefix: filterLocPrefix,
              childrenOf: childrenOf ?? undefined, // #2832: direct children only; '' is the top level
              locs: locs ?? undefined, // #5556: exact locs, through the same resolver and validator
              // #719 — structured JSONB predicate; findNodes validates it and
              // throws BAD_USER_INPUT on a malformed/oversized tree (surfaced as
              // tool-error text by the catch below).
              where: (where ?? undefined) as NodeWhere | undefined,
            },
            expand: expand ?? undefined,
            granularity: granularity ?? undefined,
            // #497 — a query defaults to a tight page (10); an agent iterating
            // search shouldn't pay 20 full abstracts of context per call. Survey
            // mode ("*"/"") is a deliberate full listing, so it gets a wider page (20). The
            // minScore floor never applies to survey (those hits are unscored).
            limit: paging.limit,
            offset: paging.offset, // #7217: the same normalized page the next offset is counted from
            minScore: isSurvey ? undefined : minScore,
          },
          ctx,
        );
      } catch (e) {
        // findNodes throws BAD_USER_INPUT for a malformed boolean query, an
        // invalid regex, etc. The MCP contract surfaces tool errors as text.
        if (e instanceof ScopeGraphQLError && e.extensions?.code === 'BAD_USER_INPUT') return refusalResult(e.message);
        // #415: anything else, such as a regex statement the database
        // cancelled at its budget, goes through the #1695 boundary, so a
        // Prisma message (driver internals, the SQL shape) never reaches the
        // caller.
        return toolErrorResult(e, () => (e instanceof Error ? e.message : 'Search failed.'), 'amalit_find_nodes');
      }
      const memoryUrnOf = memoizedMemoryUrnLookup();

      // ── Chunk (passage) rendering ──────────────────────────────────────────
      // findNodes passages carry parentNodeId + parentNodeUrn; re-fetch the
      // parent so the URN is emitted in canonical form (nodeUrn) and the node
      // name is shown, matching the pre-delegation output.
      if (granularity === 'chunk') {
        const passages = result.passages ?? [];
        // #7217: a passage search that ended for a stated reason (no_vector_index, stopped_early,
        // embedding_unavailable) ran no page to continue from, so it keeps its output with no paging note (issue item 4).
        if (passages.length === 0) {
          const empty = `${scopePrefix}Found 0 passage(s).`;
          return textResult(result.reason ? empty : withPagingNote(empty, result.hasMore));
        }
        const parentIds = [...new Set(passages.map((p) => p.parentNodeId))];
        const parentNodes = await db.node.findMany({
          where: { id: { in: parentIds } },
          select: { id: true, name: true, loc: true, memoryId: true },
        });
        const parentById = new Map(parentNodes.map((n) => [n.id, n]));
        const passageComments = await commentHitInfo(db, parentIds); // #1608
        const lines: string[] = [];
        for (const p of passages) {
          const parent = parentById.get(p.parentNodeId);
          const urn = parent ? await nodeUrn(parent.loc, parent.memoryId, memoryUrnOf) : p.parentNodeUrn;
          const name = parent?.name ?? '';
          // Guard the score like renderHit does — a passage without a numeric
          // score renders without the trailing marker rather than crashing.
          const scoreStr = p.score != null ? `  (score ${p.score.toFixed(3)})` : '';
          const header = `- **${urn}** [chunk ${p.chunkIndex} @ chars ${p.charStart}-${p.charEnd}] — ${name}${scoreStr}`;
          // #5094: no passage text is stored for an encrypted memory, so `text` is null there. One fixed line, never the text.
          const bodyLines = p.text == null
            ? [`  (passage text is not stored for an encrypted memory; read the node with its key and take chars ${p.charStart}-${p.charEnd})`]
            : p.text.split(/\r?\n/).map((l) => `  ${l}`);
          const asComment = parent && branches.has(parent.memoryId) ? undefined : passageComments.get(p.parentNodeId); // #5412
          const label = asComment
            ? [commentHitLabel(asComment, (await nodeUrnResult(asComment.targetLoc, asComment.targetMemoryId, memoryUrnOf)).urn)]
            : [];
          lines.push([header, ...label, ...bodyLines].join('\n'));
        }
        return textResult(withPagingNote(`${scopePrefix}Found ${lines.length} passage(s):\n\n${lines.join('\n')}`, result.hasMore));
      }

      // ── Diagnostic states → text notes (FR-021) ────────────────────────────
      // Map findNodes's reason/degraded codes back to the tool's note lines.
      // A vector-mode `reason` is terminal (empty envelope); a hybrid `degraded`
      // note is prepended to the keyword-only results.
      if (result.reason === 'no_vector_index') {
        return textResult(
          `${scopePrefix}Note: this memory has no vector index — enable it on the memory to use mode:vector. [no_vector_index]\n\nFound 0 node(s).`,
        );
      }
      if (result.reason === 'stopped_early') {
        // #2772 (cor:api:090:04): the vector work budget ended the search before it found a page; never a silent empty.
        // #4779 adds two causes: an uncertified hybrid order (budget or keyword ceiling) and a page still short after one re-ranking.
        return textResult(
          `${scopePrefix}Note: the search stopped early (the vector work budget ran out, the offset+limit window passed 20000 rows, a hybrid ranking could not be certified inside the budget, the vector rank depth or the keyword ceiling, or a page stayed short after one re-ranking, before a page was found); narrow the filters or lower the offset. [stopped_early]\n\nFound 0 node(s).`,
        );
      }
      if (result.reason === 'embedding_unavailable') {
        // findNodes collapses "no endpoint configured" and "embed() failed" into
        // one code, so the note names both causes (the pre-delegation surface
        // had separate messages).
        return textResult(
          `${scopePrefix}Note: vector search is unavailable — no embedding endpoint is configured or embed() failed. [embedding_unavailable]\n\nFound 0 node(s).`,
        );
      }
      // `degraded` may carry MULTIPLE comma-separated flags (PR-482 — e.g.
      // 'no_vector_index,literal_fallback'), so parse the set instead of
      // comparing the whole string.
      const degradedFlags = new Set((result.degraded ?? '').split(',').filter(Boolean));
      const noteLines: string[] = [];
      if (degradedFlags.has('stopped_early')) {
        noteLines.push(
          'Note: the search stopped early (the vector work budget ran out, the offset+limit window was cut at 20000 rows, a hybrid ranking could not be certified inside the budget, the vector rank depth or the keyword ceiling, or a page stayed short after one re-ranking), so this page may be shorter than, or ordered differently from, the true page. [degraded:stopped_early]',
        );
      }
      if (degradedFlags.has('no_vector_index')) {
        noteLines.push(
          'Note: vector half unavailable (no vector index); showing keyword results only. [degraded:no_vector_index]',
        );
      }
      if (degradedFlags.has('embedding_unavailable')) {
        // findNodes sets this code both when no endpoint is configured AND when
        // embed() throws — name both causes rather than assert one.
        noteLines.push(
          'Note: vector half unavailable — no embedding endpoint is configured or embed() failed; showing keyword results only. [degraded:embedding_unavailable]',
        );
      }
      if (degradedFlags.has('literal_fallback')) {
        noteLines.push(
          'Note: the query was not valid boolean syntax, so it ran as a literal phrase search. Operators are UPPERCASE-only (AND/OR/NOT). [degraded:literal_fallback]',
        );
      }
      if (degradedFlags.has('and_relaxed_to_or')) {
        noteLines.push(
          'Note: no node matched ALL of your terms (keyword search ANDs them), so the search was relaxed to ANY term (OR). These hits each match at least one term — a single missing word likely zeroed the strict search; drop or change it to narrow back down. [degraded:and_relaxed_to_or]',
        );
      }
      if (degradedFlags.has('encrypted_data_left_out')) {
        // #5198 (cor:sec:040:05): data is ciphertext on an encrypted memory, so a where/sort on it cannot be answered there.
        const left = ((result as { encryptedLeftOut?: string[] | null }).encryptedLeftOut ?? []).join(', ');
        noteLines.push(
          `Note: a where or sortProperty on data cannot be answered on an encrypted memory (its data is ciphertext), so ${left || 'an encrypted memory'} was left out of this search. [degraded:encrypted_data_left_out]`,
        );
      }
      // Spec 049: every scoped result says which scope it ran under, first.
      if (scopeRes) noteLines.unshift(scopeNoteLine(scopeRes));
      const note: string | null = noteLines.length ? noteLines.join('\n') : null;

      // ── Node rendering ─────────────────────────────────────────────────────
      // #497 — the top score of the result set, used to show each hit's score as
      // a fraction of the best hit. Relative score is mode-independent (it
      // normalizes within one result set), so an agent can judge "is anything
      // here actually strong?" without knowing each mode's absolute score scale.
      // Unscored expand-neighbours carry score null and are excluded.
      const scores = (result.hits ?? [])
        .map((h) => h.score)
        .filter((s): s is number => typeof s === 'number');
      // Reduce, not Math.max(...scores): `limit` is caller-controlled, so a huge
      // page would spread too many args into Math.max and throw RangeError.
      const topScore = scores.length ? scores.reduce((m, s) => (s > m ? s : m), -Infinity) : null;
      // #1608 — what each comment hit is about, so its line says it is feedback.
      const commentInfo = await commentHitInfo(db, (result.hits ?? [])
        .filter((h: { node: { nodeType?: string } }) => h.node.nodeType === COMMENT_NODE_TYPE)
        .map((h: { node: { id: string } }) => h.node.id));
      const renderHit = async (hit: {
        node: {
          id: string;
          loc: string;
          memoryId: string;
          nodeType?: string;
          name: string;
          description: string | null;
          abstract: string | null;
          abstractOriginHash: string | null;
          content: string | null;
          tags: string[] | null;
          outgoingEdges?: Array<{
            target: { loc: string; memoryId: string; deletedAt: Date | null } | null;
            name: string | null;
            loc: string;
            memoryId: string;
            deletedAt: Date | null;
          }>;
        };
        score: number | null;
      }): Promise<string> => {
        const n = hit.node;
        const { urn, fellBack: urnFellBack } = await nodeUrnResult(n.loc, n.memoryId, memoryUrnOf);
        const score = hit.score;
        // #497: show the score relative to the top hit (mode-independent signal).
        const relStr =
          score != null && topScore != null && topScore > 0
            ? `, ${Math.round((score / topScore) * 100)}% of top`
            : '';
        // #322: surface the stable PK so callers can reference this node by id.
        const parts = [
          score != null
            ? `- **${urn}** (id: ${n.id}) — ${n.name}  (score ${score.toFixed(3)}${relStr})`
            : `- **${urn}** (id: ${n.id}) — ${n.name}`,
        ];
        // #5412: a hit in a branch-only memory carries nothing from outside it (no comment target, no edges).
        const hitByBranch = branches.has(n.memoryId);
        const asComment = hitByBranch ? undefined : commentInfo.get(n.id);
        if (asComment) {
          const target = await nodeUrnResult(asComment.targetLoc, asComment.targetMemoryId, memoryUrnOf);
          parts.push(commentHitLabel(asComment, target.urn));
        }
        // Spec 033 FR-023 — `Source: abstract-stale` on a ranked hit whose stored
        // abstract no longer matches the current (plaintext) content. Unscored
        // expand-neighbours are skipped (they weren't matched via an abstract).
        const isStale =
          score != null &&
          n.content != null &&
          !isCiphertext(n.content) &&
          isAbstractUnverified(n);
        if (isStale) parts.push('  Source: abstract-stale');
        // #881 — the hit's portal URL, so an agent citing a search result hands
        // over a working link instead of assembling one from the URN above.
        // Excluded from `brief` mode for the same reason the abstract is: brief
        // stays terse (cor:api:020:03). Omitted when no portal origin is set.
        // Omitted for a best-effort fallback URN — see renderNodeReadProjection.
        if (!brief && !urnFellBack) {
          const hitPortalUrl = portalUrlForUrn(urn);
          if (hitPortalUrl) parts.push(`  URL: ${hitPortalUrl}`);
        }
        // #1885 — a hit read through a child's effective system memory names
        // its base, and shows none of the base's edges.
        const hitInheritedFrom = (n as { inheritedFrom?: InheritedFrom }).inheritedFrom;
        if (hitInheritedFrom) parts.push(`  Inherited from: ${emitEntityUrnV2('agent', hitInheritedFrom.agentUrn)}`);
        if (n.description) parts.push(`  ${n.description}`);
        // Spec 031 US2 — surface the abstract as a two-space-indented block
        // beneath the description (excluded from brief mode). `/\r?\n/` so
        // CRLF-terminated lines don't leave a trailing `\r` mid-output.
        if (!brief && n.abstract) {
          for (const absLine of n.abstract.split(/\r?\n/)) parts.push(`  ${absLine}`);
        }
        if (n.tags?.length) parts.push(`  Tags: ${n.tags.join(', ')}`);
        // Brief edge rendering — hide edges whose target is soft-deleted
        // (#180 Bug 2) or that are themselves soft-deleted (#6635); findNodes includes both, so filter here.
        if (brief && !hitByBranch) {
          // #1893 — an inherited hit's edges come through its child, never raw.
          const edges = hitInheritedFrom
            ? (hitInheritedFrom.via
              ? (await inheritedEdges(db, {
                  nodeId: n.id,
                  via: hitInheritedFrom.via,
                  direction: 'out',
                  canReadMemory: (memoryId) => canReadMemory(db, auth, memoryId, EXPLICIT_REF),
                })).map(({ edge, endpoint }) => ({ ...edge, target: endpoint }))
              : [])
            : (await concealUnreadableEdgeEnds(auth, {
                memoryId: n.memoryId,
                outgoingEdges: (n.outgoingEdges ?? []).flatMap((e) => (e.deletedAt == null && e.target && e.target.deletedAt == null ? [{ ...e, target: e.target }] : [])),
                incomingEdges: [],
              })).outgoingEdges;
          if (edges.length) {
            const edgeStrs = await Promise.all(
              edges.map(async (e) => {
                const targetUrn = await nodeUrn(e.target!.loc, e.target!.memoryId, memoryUrnOf);
                return `→ ${targetUrn} (${e.name ?? e.loc})${governedKindAnnotation((e as { governedKind?: unknown }).governedKind)}`;
              }),
            );
            parts.push(`  Edges: ${edgeStrs.join(', ')}`);
          }
        }
        return parts.join('\n');
      };

      const lines = await Promise.all((result.hits ?? []).map(renderHit));
      if (lines.length === 0) {
        // Preserve the byte-identical "no match" output for the lexical path —
        // when hybrid degraded to keyword AND found nothing, prepend the note.
        const baseMsg = `No nodes found matching "${safeQuery}".`;
        // #7217: a page from the search can be empty with more behind it (rows changed between reads, or past the end).
        return textResult(withPagingNote(note ? `${note}\n\n${baseMsg}` : baseMsg, result.hasMore));
      }

      // #497 — "weak results" heuristic. When several scored hits all sit in a
      // narrow band just below the top (the weakest is still a large fraction of
      // the best), the ranking failed to single out a clear match — the classic
      // "the answer isn't here, but the search dumped 50 plausible-looking rows
      // anyway" failure. Flag it so an agent can rule the query out without
      // reading the whole tail. Advisory only: it annotates, never drops (that's
      // what minScore is for). The band is measured over the shown scored hits,
      // and relative (fraction of top), so it's sound across every mode.
      let weakNote: string | null = null;
      if (scores.length >= 5 && topScore != null && topScore > 0) {
        const lo = scores.reduce((m, s) => (s < m ? s : m), Infinity); // reduce, not spread (see topScore)
        const relLo = lo / topScore;
        if (relLo >= 0.6) {
          weakNote =
            `Note: these ${scores.length} hits sit in a narrow score band ` +
            `(${lo.toFixed(3)}–${topScore.toFixed(3)}; the weakest is ${Math.round(relLo * 100)}% of the top), ` +
            `so the ranking did not single out a clear best match — what you're looking for may not be present. ` +
            `Verify the top hits directly, or try a narrower query / different mode before trusting the full list. [weak_results]`;
        }
      }

      const body = `Found ${lines.length} node(s):\n\n${lines.join('\n')}`;
      const notes = [note, weakNote].filter(Boolean).join('\n\n');
      return textResult(withPagingNote(notes ? `${notes}\n\n${body}` : body, result.hasMore));
    },
  );
}
