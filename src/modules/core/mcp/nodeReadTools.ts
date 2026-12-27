/**
 * `core`'s node reads over MCP: `amalit_get_node`, `amalit_get_nodes`, `amalit_get_next_node` and `amalit_list_nodes`
 * (#7499, PR 2 of 4: moved from the composition's MCP server).
 *
 * What they asked of the modules above now goes through what `core` already declares: a base's inherited node through
 * the slot `memoryInheritance` (`inheritedNodeAtLoc`: only an inherited node, which is all both callers used of the
 * old lookup), a read's usage record through `nodesUsed`, a federated URN's refusal through `toolRefusal`. What
 * belongs to the connection comes from the host: the register entry an event code URN names, and the lint text a boot
 * prompt source adds to an answer.
 */
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { db } from '../../../shared/integrations/db/client.js';
import { InvalidContentScopeError, NodeNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { isId } from '../../../shared/lib/entityRef/shape.js';
import { portalUrlForUrn } from '../../../shared/lib/portalUrl.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { assertFullyQualifiedUrn, parseUrnInput, splitNodeUrn, UrnNotQualifiedError, UrnParseError, validateUrnType } from '../../../shared/lib/urn.js';
import { emitEntityUrnV2 } from '../../../shared/lib/urnEmit.js';
import { urnPrefix } from '../../../shared/lib/urnScheme.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { signingSurfacePolicy } from '../../auth/lib/signing/surface.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { validationTaskSetsForNodes } from '../api/graphql/schema/resolvers.validationTaskSet.js';
import { branchNodeWhereArms } from '../lib/auth/branchRead.js';
import { branchAdmitsLoc } from '../lib/auth/locPrefix.js';
import { BATCH_READ_MAX_BYTES, BATCH_READ_MAX_EDGES, BATCH_READ_MAX_NODES } from '../lib/batchRead.js';
import { COMMENT_NODE_TYPE } from '../lib/comments/index.js';
import { openThreadCounts } from '../lib/comments/summary.js';
import { governedKindAnnotation } from '../lib/edgeGovernedKind.js';
import { edgeDisplayOrder } from '../lib/edgeOrder.js';
import {
  CONTENT_RESOLUTION_LIMIT_EXCEEDED, isContentResolutionLimitError, resolutionLimitPhrase, type ResolutionLimit,
} from '../lib/includes/resolutionBudget.js';
import { resolveNodeContent } from '../lib/includes/resolveNodeContent.js';
import type { InheritedFrom } from '../lib/inheritedFrom.js';
import { effectiveScope, inheritedNodeAtLoc, markInherited, retainEffective, stillInherited } from '../lib/memoryInheritance.js';
import { nodesUsed } from '../lib/nodeUse.js';
import { InvalidParentRelError, validateParentRel } from '../lib/parentRel.js';
import { normalizeFindNodesPaging, offsetPastBoundRefusal } from '../lib/findNodesPaging.js';
import { sortSiblings } from '../lib/siblingOrder.js';
import { loadSignatureStatuses, type NodeSignatureStatusView } from '../lib/signing/status.js';
import { splitNodeUrnTolerant } from '../lib/splitNodeUrnTolerant.js';
import type { InheritanceReader, NodeRef } from '../needs.js';
import { canReadMemory, EXPLICIT_REF, filterReadableMemoryIds, getAccessibleMemoryIds } from './access-control.js';
import { mcpBranchPrefixesFor, mcpNodeBranchScopes } from './branchRead.js';
import { mcpScopeCtx, mcpValidationReadCtx } from './callContext.js';
import { SHAPE_HADRON_GET_NEXT_NODE, SHAPE_HADRON_GET_NODE, SHAPE_HADRON_GET_NODES, SHAPE_HADRON_LIST_NODES } from './coreToolShapes.js';
import { EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE } from './eventCodeRef.js';
import {
  batchEventCodeUrns, batchHumanNames, batchReadableTaskRefs, batchShownLinkCount, batchValidationReports, concealUnreadableEdgeEnds,
  loadCurrentReadProjection, mcpDecryptOrMark, noteFragment, readProjectionInclude, renderNodeReadProjection, type ReadProjectionNode,
} from './readProjection.js';
import { federatedRefResult, federationRefusalResult, refusalResult, urnRefusalResult } from './toolError.js';
import {
  memoizedMemoryUrnLookup, nodeUrn, nodeUrnResult, resolveNodeRefForAuth, resolveParentForRead, resolveReadableMemoryByUrn,
} from './urnResolution.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';
import { belowWindow, listingWindow } from '../lib/listingWindow.js';

/**
 * #6116 — the batch read's refusal of a malformed or unqualified ref (the caller's text is never quoted). The pre-pass
 * appends `(the ref at index N)`.
 */
const MALFORMED_BATCH_REF_REFUSAL =
  'amalit_get_nodes: the ref is neither a node id nor a fully-qualified node URN (hrn:node:<root>:<memory>:<loc>). A relative or malformed ref is a caller error, not an access outcome, so it is reported here rather than in the Unavailable list.';

/**
 * #8235 (from #8194, ruling QLZ A; hrn:node:hadronmemory.com:specs:cor:api:040:01): the node a child memory INHERITS at a
 * ref's address, the one lookup `amalit_get_node` and `amalit_get_nodes` both use, so the two tools cannot drift on it.
 *
 * The literal loc first (a stored loc can BE `<loc>#data`), then, for a registered fragment (`literalLoc` set), the parent
 * loc; both under the same child-memory gate. `child` is that gate: the child memory and whether this caller reads it
 * whole (`canReadMemory`). A child the caller does not read yields nothing, so a fragment changes nothing about who may
 * read an inherited node (cor:api:040:03); `child` null (no such memory) yields nothing too. `matchedLiteral` says the
 * literal loc matched, so nothing was resolved away and the read carries no fragment notice.
 */
export async function inheritedNodeAtRef(
  client: InheritanceReader,
  child: { memoryId: string; callerReadsWhole: boolean } | null,
  ref: { loc: string; literalLoc?: string },
): Promise<{ effective: { id: string; memoryId: string; inheritedFrom: InheritedFrom } | null; matchedLiteral: boolean }> {
  if (!child?.callerReadsWhole) return { effective: null, matchedLiteral: false };
  // `inheritedNodeAtLoc` answers null or a node WITH its base, so a non-null answer is already an inherited one.
  const literal = await inheritedNodeAtLoc(client, child.memoryId, ref.literalLoc ?? ref.loc);
  if (literal) return { effective: literal, matchedLiteral: !!ref.literalLoc };
  if (!ref.literalLoc) return { effective: null, matchedLiteral: false };
  return { effective: await inheritedNodeAtLoc(client, child.memoryId, ref.loc), matchedLiteral: false };
}

/**
 * #8288 (the #1955 narrow-catch class): the child memory of an inherited ref in the batch read, judged as the batch's main
 * path judges it (`resolveReadableMemoryByUrn`: an ambiguous address no claimant of which the caller reads is concealed as
 * absent). Only the parser's own refusals mean "no such memory" here; a database failure, or anything else, is a fault and
 * surfaces as one, never as an `unavailable` ref.
 */
export async function resolveInheritedChildMemory(
  memoryUrn: string,
  canRead: (memoryId: string) => Promise<boolean>,
): Promise<{ id: string; urn: string } | null> {
  try {
    return await resolveReadableMemoryByUrn(memoryUrn, canRead);
  } catch (e) {
    if (e instanceof UrnNotQualifiedError || e instanceof UrnParseError) return null;
    throw e;
  }
}

/**
 * The moved node an old address names, as `amalit_get_node` admits it (cor:urn:030:02: an old address is judged under the same
 * predicates as the current one; cor:api:140:03: what the caller may not read answers as a missing node). The one place both of
 * that tool's paths (a memory read whole, a memory read only by a `branch` grant) build and judge the candidates, so they cannot drift.
 *
 * Candidates, in order: the literal old address, then, for a `#data` ref (`literalLoc` and `fragment` set), its parent. Each is
 * judged as it resolves, by the node's CURRENT memory and loc, never the old address's: read whole (`branch` undefined), or a `branch`
 * grant whose prefixes contain its current loc. One the caller may not read is a miss and the next is tried. Nothing is returned
 * unjudged. `null` means no candidate is readable; the caller answers its own not-found text.
 */
async function movedNodeCandidate(
  rawUrn: string,
  ref: { literalLoc?: string; fragment?: string },
  auth: AuthContext,
): Promise<{ id: string; memoryId: string; loc: string; branch: readonly string[] | undefined; matchedLiteral: boolean } | null> {
  const candidates = ref.literalLoc && ref.fragment ? [rawUrn, rawUrn.slice(0, rawUrn.lastIndexOf('#'))] : [rawUrn];
  for (const candidate of candidates) {
    let target: { id: string; memoryId: string; loc: string } | null = null;
    try {
      const { id } = await resolveNodeRefForAuth(candidate, auth);
      target = await db.node.findFirst({ where: { id, deletedAt: null }, select: { id: true, memoryId: true, loc: true } });
    } catch (e) {
      if (!(e instanceof NodeNotFoundError)) throw e;
    }
    if (!target) continue;
    const matchedLiteral = candidate === rawUrn && !!ref.literalLoc;
    if (await canReadMemory(db, auth, target.memoryId, EXPLICIT_REF)) return { ...target, branch: undefined, matchedLiteral };
    const branch = await mcpBranchPrefixesFor(db, auth, target.memoryId);
    if (branch && branchAdmitsLoc(branch, target.loc)) return { ...target, branch, matchedLiteral };
  }
  return null;
}

export function registerNodeReadTools(
  server: AmalitMcpServer,
  { auth, eventCodeEntry, bootPromptLint }: {
    auth: AuthContext;
    /** The register entry an event code URN names, gated as the read surface gates it; null for every refusal. */
    eventCodeEntry: (rawUrn: string) => Promise<{ id: string; memoryId: string; loc: string } | null>;
    /** The warnings that hold now for a boot-prompt source, as text to append; '' for any other node. */
    bootPromptLint: (node: { id: string; role: string | null }) => Promise<string>;
  },
): void {
  const scopeCtx = (): Context => mcpScopeCtx(auth);
  const validationReadCtx = (): Context => mcpValidationReadCtx(auth);
  const resolveEventCodeEntryRef = eventCodeEntry;

  // ── amalit_get_node ──────────────────────────────────────────────────────────

  /**
   * The read tail shared by amalit_get_node's two address forms — the node URN
   * path and the #2610 action-URN path — so one projection, one reconcile, one
   * usage event and one lint pass serve both of a node's addresses and cannot
   * drift (the same rule cor:api:040:01 holds the batch to).
   */
  const serveNodeReadProjection = async (
    node: { id: string; memoryId: string; loc: string },
    o: {
      rawUrn: string;
      contentScope?: 'content' | 'abstract' | 'all';
      raw?: boolean;
      inheritedFrom?: InheritedFrom | null;
      fragment?: string;
      matchedLiteral?: boolean;
      /** #5412 section 5: the node's memory is read only under these branch prefixes. */
      branch?: readonly string[];
    },
  ) => {
      // Spec 031 — contentScope-driven response shape. Default 'content'
      // preserves pre-spec output byte-for-byte. Defensive enum check: zod
      // validates the same set at the MCP transport boundary, but direct-
      // handler callers (createTestableMcpServer's _registeredTools shortcut)
      // bypass that parsing, so re-validate here. InvalidContentScopeError is
      // the single source of truth for the message (and any future GraphQL
      // `extensions.code` mapping). MCP convention: return error text, not throw.
      if (
        o.contentScope !== undefined &&
        o.contentScope !== 'content' &&
        o.contentScope !== 'abstract' &&
        o.contentScope !== 'all'
      ) {
        const err = new InvalidContentScopeError(String(o.contentScope));
        return refusalResult(err.message);
      }
      const scope = o.contentScope ?? 'content';
      // Reconcile + fetch under one row lock. The first lookup selects the
      // address and authorizes its memory; it must not supply the body after a
      // reconciliation advanced the counter.
      const current = await loadCurrentReadProjection(node.id, node.memoryId, auth, o.inheritedFrom?.via ?? node.memoryId, 'body', !!o.branch);
      if (
        !current ||
        current.memoryId !== node.memoryId ||
        current.loc !== node.loc ||
        // #5412: a branch-only node is judged again, by its memory's branches now and its own current loc.
        (o.branch && !branchAdmitsLoc(await mcpBranchPrefixesFor(db, auth, current.memoryId), current.loc)) ||
        // An inherited node was admitted through the child's memory above.
        (!o.branch && !o.inheritedFrom && !(await canReadMemory(db, auth, current.memoryId, EXPLICIT_REF)))
      ) {
        return refusalResult('Node not found.');
      }
      // The version actually served must still be the child's to show
      // (Diego, #1891 P2-1): not turned boot prompt, not overridden since.
      if (o.inheritedFrom && !(await stillInherited(db, o.inheritedFrom, current))) {
        return refusalResult('Node not found.');
      }
      if (o.inheritedFrom) markInherited([current], new Map([[current.memoryId, o.inheritedFrom]]));
      // Spec 041: decrypt when this session holds the key; mark locked
      // otherwise (blanked fields + Locked meta line, never raw ciphertext).
      const lockState = mcpDecryptOrMark(current);
      // Shared with amalit_get_nodes (batch) so the per-node projection can never
      // drift between the single-read and batch-read surfaces (cor:api:040:01).
      // #2041 — include tags resolve with the caller's own read access; `raw` skips it.
      // #5412: a branch-only node serves its stored text (an include can name any node of the memory).
      const served = lockState === 'locked' || o.raw || o.branch
        ? current
        : { ...current, content: await resolveNodeContent(scopeCtx(), current, { raw: o.raw }) };
      const projection = await renderNodeReadProjection(served, scope, {
        locked: lockState === 'locked',
        encryptedMemory: lockState !== 'plaintext',
        auth,
        viaBranch: !!o.branch,
        // The rules are the base memory's, and a report is recorded against the base node.
        validationTasks: o.inheritedFrom || o.branch ? undefined : (await validationTaskSetsForNodes(validationReadCtx(), [current.id])).get(current.id),
      });

      // Record usage event (fire-and-forget), AFTER the projection is in hand:
      // the defensive contentScope check above returns an error for a direct
      // handler call with a bad scope, and recording first would count a read
      // for content never returned (PR #1062 review — Copilot).
      //
      // #796: `memoryId` is attributed directly so the event stays counted for
      // this memory after the node is deleted (nodeId is SetNull).
      //
      // #930 (PR-933 Codex P1): the shared recorder attributes the event to the
      // bound session. `auth.sessionId` is a validated Session.id — an App-key
      // caller's X-Amalit-Session, checked in resolveAppKey for existence, App
      // ownership, not-ended and not-past-expiry — so this is a real FK, not the
      // MCP transport session id. It was hardcoded null in all five MCP usage
      // writers, which meant MCP work produced no session heartbeat at all: the
      // #930 reaper counts the latest attributed UsageEvent as liveness, so a
      // The residual this comment used to describe — "user-credential MCP
      // callers cannot bind a session today" — was CLOSED by #934 four days
      // after it was written: `bindSession` takes both principal shapes, and a
      // user principal binds a session attributed to them. The real gap was
      // narrower and outlived it: a desktop caller's session is created
      // mid-conversation by `amalit_start_session`, so it can never reach an
      // `X-Amalit-Session` header on a connection that already exists, leaving
      // `auth.sessionId` null and every event here unattributed. #1081 gives
      // that caller an explicit heartbeat instead (`heartbeatSession`).
      //
      // A LOCKED node still records: the projection is what crossed the
      // boundary, and the caller did read this node's addressable state.
      // An alias read names the node at its CURRENT address; never pair the
      // historical input loc with the target memory in the usage event.
      nodesUsed(db, 'read', { id: current.id, loc: current.loc, memoryId: current.memoryId }, auth);

      // #696: `#data` addresses the node's DATA, not the node — and before the
      // urn-lib-js 0.0.15 bump the fragment stayed glued to the loc, so such a
      // read simply missed. Now it decomposes, and returning the parent's
      // projection with no word said would answer a question the caller did not
      // ask — the hadron-server#994 harm (resolving to the parent) arriving on
      // a read surface. This tool has no data view, so it serves the node and
      // SAYS which resource that is; `resolveUrn` tags its result the same way.
      // No notice when the LITERAL row matched: nothing was resolved away, the
      // caller got exactly the loc they named.
      // #2048 (cor:agt:040:13 R19): the warnings that hold for this boot-prompt source now, recomputed on every read.
      const lint = lockState === 'locked' || o.branch ? '' : await bootPromptLint(current);
      return textResult(noteFragment(projection, o.matchedLiteral ? undefined : o.fragment) + lint);
  };

  server.tool(
    'amalit_get_node',
    "Read a node by its fully-qualified URN. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>). An event code URN (hrn:eventcode:<root>:<agent-slug>:<code>) is also accepted — the register entry's SECOND address, resolved to that entry and served as the same projection; the retired hrn:action spelling names nothing. Optional `contentScope` selects what the response includes: 'content' (default) — meta block + body, with the abstract substituted into the body slot when content is null/empty (a `Source: abstract-fallback` line then appears in the meta block); 'abstract' — meta block + abstract, no body; 'all' — meta block + abstract + body. When the abstract is in the response and its origin hash disagrees with the current content's hash, the meta block also carries a `Source: abstract-stale` line — treat the abstract as a possibly-outdated preview (spec 032 FR-010; on encrypted memories only while unlocked — spec 041). It means the content changed after the abstract was written, NOT that the abstract is known to be wrong. To clear it: read both, then either rewrite the abstract, or — if it still describes the node — re-save the identical text via amalit_update_node (or assert `abstractStillAccurate`). Rewriting an abstract you have not first found inaccurate is the wrong move; the marker is a prompt to check, not a verdict. Spec 031 + 032. The meta block also carries a `URL:` line — the node's portal link. To refer a human to this node, COPY that URL verbatim; never build a link yourself and never put a bare `hrn:` URN in a markdown href (it renders as a link and resolves to nothing). When the line is absent this deployment has no portal configured, so there is no link to give. A node that is an entry of the event code register also carries an `Event code URN:` line — its event code address; cite THAT (not the node URN) when naming the event code.",
    SHAPE_HADRON_GET_NODE,
    async ({ urn: rawUrn, contentScope, raw }) => {
      // #2610 — an event code URN is a register entry's SECOND address, not a node
      // URN: the node-qualification gate below would refuse it as a wrong-kind
      // prefix. Resolve it through the eventcode arm's steps and serve the ENTRY's
      // projection — one projection for both of a node's addresses, so the
      // surfaces cannot drift.
      if (RETIRED_ACTION_REF_RE.test(rawUrn)) return refusalResult('Node not found.');
      // #700: ahead of every shape test, so `<urn>@<instance>` is never answered as a miss (the event code form was).
      const federated = federatedRefResult(rawUrn);
      if (federated) return federated;
      if (EVENT_CODE_REF_RE.test(rawUrn)) {
        const entry = await resolveEventCodeEntryRef(rawUrn);
        if (!entry) return refusalResult('Node not found.');
        return serveNodeReadProjection(entry, { rawUrn, contentScope, raw });
      }

      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(rawUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return urnRefusalResult(e);
        throw e;
      }

      // Tolerant of an already-corrupt stored loc containing `#`: reads are
      // how a bad row is discovered, so the decomposer refusing one would make
      // exactly the row you need to see the one row you cannot read (urn-lib-js
      // 0.0.14 → 0.0.15 bump). `#data` still decomposes normally and is
      // reported below rather than silently serving the parent.
      const { memoryUrn, loc, fragment, literalLoc } = splitNodeUrnTolerant(rawUrn);
      // #5891 (cor:urn:030:02, ruling 0221; cor:api:140:03): a memory prefix held by several live memories refuses as
      // ambiguous when this caller reads ANY claimant, the same refusal as amalit_list_nodes / amalit_find_nodes. Only
      // when it reads none is the ambiguity concealed (null): the node reference below then answers exactly as before,
      // 'Memory not found.' unless a moved node's alias names a node it reads. "Reads" is this door's own predicate for
      // one memory: whole-memory read, or a `branch` grant (#5412 section 5), since this door serves a node inside one.
      const readsClaimant = async (id: string) =>
        await canReadMemory(db, auth, id, EXPLICIT_REF) || !!(await mcpBranchPrefixesFor(db, auth, id));
      const memory = await resolveReadableMemoryByUrn(memoryUrn, readsClaimant);
      const sourceReadable = !!memory && await canReadMemory(db, auth, memory.id, EXPLICIT_REF);
      // #5412 section 5: a memory read only through a `branch` grant answers inside the branch; everything else in it answers
      // exactly like a missing node, and the memory itself is named (the grant names it), so the text is 'Node not found.'.
      const branch = !sourceReadable && memory ? await mcpBranchPrefixesFor(db, auth, memory.id) : undefined;
      const missing = () => refusalResult(sourceReadable || branch
        ? 'Node not found.'
        : 'Memory not found.');
      if (branch && memory) {
        // No inheritance for a branch-only memory (a branch is the grant giver's memory, never an Agent's base), and every
        // candidate row is judged by its own loc.
        const admitted = async (candidate: string) => {
          const row = await db.node.findFirst({ where: { loc: candidate, memoryId: memory.id, deletedAt: null }, include: readProjectionInclude });
          return row && branchAdmitsLoc(branch, row.loc) ? row : null;
        };
        let hit = await admitted(literalLoc ?? loc);
        const literal = !!hit && !!literalLoc;
        if (!hit && literalLoc) hit = await admitted(loc);
        if (!hit) {
          // A moved node: the alias names the node; its CURRENT memory decides, whole or by branch (hadron-internal#256).
          const movedHit = await movedNodeCandidate(rawUrn, { literalLoc, fragment }, auth);
          if (movedHit) {
            const { matchedLiteral: matchedMovedLiteral, branch: movedBranch, ...target } = movedHit;
            return serveNodeReadProjection(target, { rawUrn, contentScope, raw, fragment, matchedLiteral: matchedMovedLiteral, branch: movedBranch });
          }
          return missing();
        }
        return serveNodeReadProjection(hit, { rawUrn, contentScope, raw, fragment, matchedLiteral: literal, branch });
      }

      // The projection's include, named so the two candidate lookups below
      // cannot drift apart.
      const nodeReadInclude = readProjectionInclude;

      // A LITERAL match wins over the fragment reading. `#data` decomposes to
      // parent + fragment, but a row's stored loc can BE `foo#data` (it
      // predates loc validation), and only the database can tell which was
      // meant — so the exact loc is tried first and the parent is the fallback
      // (PR #1088 review, Codex P2). Without this the read either misses or
      // returns a different node that happens to exist under the parent loc.
      //
      // #180 Bug 2: soft-deleted nodes are not addressable via read —
      // findFirst with an explicit `deletedAt: null` rather than findUnique, so
      // a tombstoned row returns "not found" instead of leaking its last
      // content.
      let matchedLiteral = false;
      let node = sourceReadable && memory
        ? await db.node.findFirst({
            where: { loc: literalLoc ?? loc, memoryId: memory.id, deletedAt: null },
            include: nodeReadInclude,
          })
        : null;
      if (node && literalLoc) matchedLiteral = true;
      if (!node && literalLoc && sourceReadable && memory) {
        node = await db.node.findFirst({
          where: { loc, memoryId: memory.id, deletedAt: null },
          include: nodeReadInclude,
        });
      }
      let inheritedFrom: InheritedFrom | null = null;
      // The moved node an old address names, as this read admits it: read whole (`branch` undefined), or by a `branch` grant whose
      // prefixes contain its CURRENT loc.
      let moved: { id: string; memoryId: string; loc: string; branch: readonly string[] | undefined } | undefined;
      if (!node) {
        // #1391 — the old memory or loc can have vanished on a move. Resolve
        // the full address (LIVE first, alias on miss) before gating the node
        // at its CURRENT memory. Even when the old memory is unreadable, a live
        // occupant there must beat a historical alias to another node.
        //
        // The candidates and their judgement are `movedNodeCandidate`'s, shared with the branch-only path above.
        const movedHit = await movedNodeCandidate(rawUrn, { literalLoc, fragment }, auth);
        if (movedHit) {
          moved = { id: movedHit.id, memoryId: movedHit.memoryId, loc: movedHit.loc, branch: movedHit.branch };
          if (movedHit.matchedLiteral) matchedLiteral = true;
        }
        if (!moved) {
          // #1885 (cor:dmo:050:14) — no node of its own at the loc, and none
          // moved from it: an Agent's system memory reads through to the
          // nearest base that passes one down (GraphQL's node(ref:) resolves
          // in the same order). The answer keeps the base's address and says
          // it is inherited.
          // #8194 / #8235: the literal loc, then the parent loc for a `#data` ref, under the child-memory gate (`sourceReadable`).
          const inheritedAtRef = await inheritedNodeAtRef(db, memory ? { memoryId: memory.id, callerReadsWhole: sourceReadable } : null, { loc, literalLoc });
          const effective = inheritedAtRef.effective;
          matchedLiteral ||= inheritedAtRef.matchedLiteral;
          if (!effective) return missing();
          node = await db.node.findFirst({ where: { id: effective.id, deletedAt: null }, include: nodeReadInclude });
          if (!node) return missing();
          inheritedFrom = effective.inheritedFrom;
        }
      }
      if (!node && moved) {
        if (moved.branch) {
          // `rawUrn` stays the OLD address the caller asked for on purpose: the projection keys on the node it is handed (`id`, `memoryId`,
          // `loc`, all CURRENT), and prints the node's current address, so the old address yields the same output as the current one.
          const movedNode = { id: moved.id, memoryId: moved.memoryId, loc: moved.loc };
          return serveNodeReadProjection(movedNode, { rawUrn, contentScope, raw, fragment, matchedLiteral, branch: moved.branch });
        }
        node = await db.node.findFirst({
          where: { id: moved.id, memoryId: moved.memoryId, deletedAt: null },
          include: nodeReadInclude,
        });
        if (!node) return missing();
      }
      if (!node) return missing();

      return serveNodeReadProjection(node, { rawUrn, contentScope, raw, inheritedFrom, fragment, matchedLiteral });
    },
  );

  // ── amalit_get_nodes (batch multi-node read) ──────────────────────────────────

  server.tool(
    'amalit_get_nodes',
    "Batch read — return the full per-node projection (meta + edges + contentScope body, identical to amalit_get_node) for MANY nodes in one call. Two mutually-exclusive forms: (1) `refs` — an explicit list of node references, returned in input order; (2) `memoryUrn` + `locPrefix` — every readable node whose loc starts with the prefix in one memory, returned in loc order. Each `refs` entry is a node's primary key OR its fully-qualified URN, so a caller holding either form reads in ONE call. Optional `contentScope` ('content' default | 'abstract' | 'all') applies to every node, so abstract-only triage is cheap. Per-node authorization: unreadable or non-existent refs are reported in a separate Unavailable list (denied and not-found are indistinguishable) and never fail the batch. A ref whose SHAPE is wrong (relative/unqualified, or a URN of another entity kind) is a loud error instead — a caller mistake never hides among denials; that refusal names the FIRST bad ref, of either kind, by its 0-based position in `refs` as sent (before any duplicate is collapsed), ending '(the ref at index N)' (a malformed or unqualified ref and a wrong-type ref are judged in caller order, so the earlier one is named; a federated URN keeps its own refusal, which carries no position). Bounded by hard caps — exceeding the node-count cap is a loud error; the links the selected nodes show (outgoing plus incoming, only links you can read) share one cap of 2,000, the same as GraphQL nodeBatch, and over it the call is refused with `[bad_user_input]` and returns no node (read one node's links with amalit_get_node, or in pages with the CLI or GraphQL edges); exceeding the response-size cap returns a partial result flagged `truncated` (never a silent short read). Spec cor:api:040.",
    SHAPE_HADRON_GET_NODES,
    async ({ refs, memoryUrn, locPrefix, contentScope, raw }) => {
      // Defensive contentScope validation — parity with amalit_get_node (covers
      // direct-handler callers that bypass the transport's zod parsing).
      if (
        contentScope !== undefined &&
        contentScope !== 'content' &&
        contentScope !== 'abstract' &&
        contentScope !== 'all'
      ) {
        return refusalResult(new InvalidContentScopeError(String(contentScope)).message);
      }
      const scope = contentScope ?? 'content';

      const hasSet = Array.isArray(refs) && refs.length > 0;
      // locPrefix '' is a valid "whole memory" prefix — test for presence, not
      // truthiness, so an empty prefix isn't mistaken for the absent form.
      const hasPrefix = memoryUrn !== undefined && locPrefix !== undefined;
      // Exactly one form (FR-002: both capabilities exist; one tool, two modes).
      if (hasSet === hasPrefix) {
        return refusalResult(
          'amalit_get_nodes: provide EITHER `refs` (an explicit set) OR `memoryUrn` + `locPrefix` (a subtree) — not both, not neither.',
        );
      }

      // Authorized, existing nodes in caller-meaningful order, plus the refs we
      // couldn't return — denied OR not-found, reported indistinguishably so the
      // result never discloses whether an unreadable node exists (cor:api:040:03).
      const ordered: Array<ReadProjectionNode & { id: string }> = [];
      /** node id -> the fragment its ref named, for the shared notice below. */
      const fragmentByNodeId = new Map<string, string>();
      /** resolved node id -> caller ref; prefix reads naturally fall back to id. */
      const echoByNodeId = new Map<string, string>();
      const unavailable: string[] = [];
      let prefixInheritance: Awaited<ReturnType<typeof effectiveScope>> | null = null;
      let prefixReadMemoryId: string | undefined;
      // #5412 section 5: the memories this caller reads only under a branch, judged once for the call, and the nodes admitted
      // through one (they render without anything from outside the node, and are judged by branch again at render).
      const branches = await mcpNodeBranchScopes(db, auth);
      const branchNodeIds = new Set<string>();
      const admitsByBranch = (n: { memoryId: string; loc: string }) => branchAdmitsLoc(branches.get(n.memoryId), n.loc);

      if (hasPrefix) {
        // ── Prefix subtree (one memory, gated once) ──────────────────────────
        const mem = await resolveReadableMemoryByUrn(
          memoryUrn!, async (id) => branches.has(id) || (await canReadMemory(db, auth, id, EXPLICIT_REF)),
        );
        const memBranch = mem ? branches.get(mem.id) : undefined;
        if (mem && memBranch) {
          // #5412: a branch-only memory's subtree is the prefix intersected with the branch, in the statement; no inheritance.
          const rows = await db.node.findMany({
            where: { AND: [{ memoryId: mem.id, loc: { startsWith: escapePrismaLikePattern(locPrefix!) }, deletedAt: null }, ...branchNodeWhereArms(new Map([[mem.id, memBranch]]))] },
            orderBy: { loc: 'asc' },
            take: BATCH_READ_MAX_NODES + 1,
            include: readProjectionInclude,
            omit: { content: true },
          });
          if (rows.length > BATCH_READ_MAX_NODES) {
            return refusalResult(
              `amalit_get_nodes: prefix "${locPrefix}" matches more than the ${BATCH_READ_MAX_NODES}-node cap. Narrow the prefix (or page by sub-prefix); the batch read does not silently truncate.`,
            );
          }
          for (const r of rows) branchNodeIds.add(r.id);
          ordered.push(...(rows as unknown as Array<ReadProjectionNode & { id: string }>));
        } else if (!mem || !(await canReadMemory(db, auth, mem.id, EXPLICIT_REF))) {
          // Don't leak existence — mirror the single read's phrasing.
          return refusalResult('Memory not found.');
        } else {
        prefixReadMemoryId = mem.id;
        // Count cap (cor:api:040:02): take MAX+1 to detect overflow, then fail
        // loud rather than silently returning a truncated subtree.
        // #1885 (cor:dmo:050:14) — the subtree of an Agent's system memory
        // reads as its effective memory, as amalit_list_nodes does.
        const inheritance = await effectiveScope(db, [mem.id]);
        prefixInheritance = inheritance;
        const rows = await db.node.findMany({
          where: {
            memoryId: { in: inheritance.memoryIds },
            loc: { startsWith: escapePrismaLikePattern(locPrefix!) },
            deletedAt: null,
            ...(inheritance.excludeNodeIds.length > 0 ? { id: { notIn: inheritance.excludeNodeIds } } : {}),
          },
          orderBy: { loc: 'asc' },
          take: BATCH_READ_MAX_NODES + 1,
          include: readProjectionInclude,
          omit: { content: true },
        });
        markInherited(rows, inheritance.inheritedFrom);
        if (rows.length > BATCH_READ_MAX_NODES) {
          return refusalResult(
            `amalit_get_nodes: prefix "${locPrefix}" matches more than the ${BATCH_READ_MAX_NODES}-node cap. Narrow the prefix (or page by sub-prefix); the batch read does not silently truncate.`,
          );
        }
        ordered.push(...(rows as unknown as Array<ReadProjectionNode & { id: string }>));
        }
      } else {
        // ── Explicit set (mixed-memory; per-node gate) ───────────────────────
        // Count cap up front — the caller knows the count, so fail loud before
        // any work (cor:api:040:02).
        if (refs!.length > BATCH_READ_MAX_NODES) {
          return refusalResult(
            `amalit_get_nodes: ${refs!.length} refs exceeds the ${BATCH_READ_MAX_NODES}-node cap. Split into smaller batches; the batch read does not silently truncate.`,
          );
        }
        // #5268 / #6116 — a bad SHAPE is a caller mistake, not a miss, and the refusal names the failing ref by its
        // POSITION: the 0-based index in the caller's `refs` as sent, of the FIRST bad ref in caller order (first
        // occurrence), whatever its kind (ruling QDG A): a wrong-type URN (`hrn:mem:…`, `hrn:app:…`) answers the
        // parser's kind refusal, a malformed or unqualified ref answers the "neither a node id nor a fully-qualified
        // node URN" refusal, each ending `(the ref at index N)`. The screen is ONE synchronous PRE-PASS over the raw list,
        // judging each ref's kind and then its qualification, before the dedup and the PK/URN split below lose the
        // caller's positions, so an earlier malformed ref beats a later wrong-type one and the reverse. A federated URN
        // keeps its own typed refusal (#700), which carries no position. The position is not caller-typed, so the no-echo
        // rule of #5168 / cor:api:140:01 holds; the shared parser reports only the URN KIND, never the value. MCP text
        // results carry no extensions, so the position lives in the message alone.
        for (let i = 0; i < refs!.length; i++) {
          const ref = refs![i];
          if (isId(ref)) continue;
          const typeErr = validateUrnType(parseUrnInput(ref), 'node');
          if (typeErr) {
            // #6469: urn-lib-js names the parsed kind `memory`; the URN a caller writes is `hrn:mem:`.
            const kindRefusal = typeErr.replace(`got ${urnPrefix('memory')}`, `got ${urnPrefix('mem')}`);
            return refusalResult(`amalit_get_nodes: ${kindRefusal} (the ref at index ${i})`);
          }
          try {
            assertFullyQualifiedUrn(ref, 'node');
            // The same tolerant split the read below runs, so a ref it would refuse (an empty loc before a fragment) is
            // named here, by its own index, and not after a later wrong-type ref.
            splitNodeUrnTolerant(ref);
          } catch (e) {
            const federated = federationRefusalResult(e);
            if (federated) return federated;
            // Only the parser's own refusals are the caller's mistake; anything else is a fault and must surface as one.
            if (!(e instanceof UrnNotQualifiedError) && !(e instanceof UrnParseError)) throw e;
            return refusalResult(`${MALFORMED_BATCH_REF_REFUSAL} (the ref at index ${i})`);
          }
        }
        // Dedup the input strings up front so a repeated ref isn't rendered (and
        // billed via a UsageEvent) twice. This only collapses byte-identical
        // repeats; the load-bearing dedup is on the RESOLVED node below, since a
        // PK and that node's URN are different strings naming one node.
        // First-occurrence order is preserved.
        const uniqueRefs = [...new Set(refs!)];

        // A ref is a PK or a fully-qualified node URN (cor:api:140). Splitting by
        // shape keeps the URN path's group-by-memory fetch — one gate + one query
        // per distinct memory, not N lookups — while a PK needs no resolution at
        // all: it IS the node id, and the gate below still decides readability.
        //
        // A ref whose SHAPE is wrong fails the whole call. Filing it under
        // `unavailable` next to genuinely-denied nodes is what let this tool's
        // missing PK capability sit unnoticed: the symptom was indistinguishable
        // from a legitimate access outcome (#822, mirroring #813 on GraphQL).
        type UrnRef = { raw: string; memoryUrn: string; loc: string; literalLoc?: string };
        // A `#data` ref reaches its PARENT node, and the projection must say so
        // exactly as the single read does (cor:api:040:01). Keyed by raw ref,
        // then re-keyed to node id below, because one node can be named twice
        // in a batch — once by PK and once by a fragment URN.
        const fragmentByRef = new Map<string, string>();
        const urnRefs: UrnRef[] = [];
        const pkRefs: string[] = [];
        for (const raw of uniqueRefs) {
          if (isId(raw)) {
            pkRefs.push(raw);
            continue;
          }
          // A wrong-type URN never reaches here: the synchronous pre-pass
          // above already refused it with the caller's index (#5268), so this
          // loop only splits refs whose type screen passed.
          try {
            assertFullyQualifiedUrn(raw, 'node');
            // Tolerant, exactly as amalit_get_node is: cor:api:040:01 promises
            // this batch produces the SAME per-node projection as the single
            // read, and a corrupt stored loc containing `#` readable one way
            // and a "malformed ref" the other breaks that promise for the rows
            // most likely to be looked up in bulk (PR #1088 review, Codex P2).
            const { memoryUrn: mu, loc, fragment, literalLoc } = splitNodeUrnTolerant(raw);
            if (fragment) fragmentByRef.set(raw, fragment);
            urnRefs.push({ raw, memoryUrn: mu, loc, literalLoc });
          } catch (e) {
            // #700: a federated URN has its own typed refusal, and quotes nothing.
            const federated = federationRefusalResult(e);
            if (federated) return federated;
            if (!(e instanceof UrnNotQualifiedError) && !(e instanceof UrnParseError)) throw e;
            // The pre-pass has judged every ref, so this is reached only by a ref the tolerant split refuses; it names the
            // first occurrence in the caller's list, the same index the pre-pass would have given.
            return refusalResult(`${MALFORMED_BATCH_REF_REFUSAL} (the ref at index ${Math.max(0, refs!.indexOf(raw))})`);
          }
        }

        // The per-node projection every fetch below must produce, identical to
        // amalit_get_node's (cor:api:040:01) — kept in one place so the PK and
        // URN paths cannot drift apart.
        const projectionInclude = readProjectionInclude;

        const nodeByRef = new Map<string, ReadProjectionNode & { id: string }>();
        const movedFallbacks: UrnRef[] = [];

        // URN refs: group by memory so each distinct memory is gated + fetched
        // once (not N findFirsts).
        const byMemory = new Map<string, UrnRef[]>();
        for (const r of urnRefs) {
          const arr = byMemory.get(r.memoryUrn);
          if (arr) arr.push(r);
          else byMemory.set(r.memoryUrn, [r]);
        }
        for (const [mu, group] of byMemory) {
          // #6059 (cor:api:040:03 r8; cor:urn:030:02): a memory address held by several live
          // memories refuses the WHOLE batch (AmbiguousLegacyUrnError, naming no memory and no count) when this caller
          // reads ANY claimant. Only when it reads none is the ambiguity concealed (null): the group then falls to the
          // unavailable list, byte-identical to a never-existing address. "Reads" is this door's own predicate for one
          // memory: whole read, or a `branch` grant (#5412), as amalit_get_node's (#5891).
          const reads = async (id: string) => branches.has(id) || await canReadMemory(db, auth, id, EXPLICIT_REF);
          const mem = await resolveReadableMemoryByUrn(mu, reads);
          const viaBranch = !!mem && branches.has(mem.id);
          if (!mem || !(await reads(mem.id))) {
            movedFallbacks.push(...group);
            continue;
          }
          // Both candidates for a fragmented ref, in ONE query: the literal
          // stored loc (`foo#data`, a row predating loc validation) and the
          // decomposed parent. The literal wins where it exists — same rule as
          // the single read, since only the database can tell which was meant
          // (PR #1088 review, Codex P2).
          const wanted = new Set<string>();
          for (const r of group) {
            wanted.add(r.loc);
            if (r.literalLoc) wanted.add(r.literalLoc);
          }
          const rows = await db.node.findMany({
            where: { memoryId: mem.id, loc: { in: [...wanted] }, deletedAt: null },
            include: projectionInclude, omit: { content: true },
          });
          const rowByLoc = new Map(rows.map((r) => [r.loc, r]));
          // #5412: a branch-only memory's rows outside the branch are not there for this caller.
          if (viaBranch) for (const [loc, row] of rowByLoc) if (!admitsByBranch(row)) rowByLoc.delete(loc);
          for (const r of group) {
            const literal = r.literalLoc ? rowByLoc.get(r.literalLoc) : undefined;
            const row = literal ?? rowByLoc.get(r.loc);
            if (!row) {
              movedFallbacks.push(r);
              continue;
            }
            // A literal match resolved nothing away, so it carries no notice.
            if (literal) fragmentByRef.delete(r.raw);
            if (viaBranch) branchNodeIds.add(row.id);
            nodeByRef.set(r.raw, row as unknown as ReadProjectionNode & { id: string });
          }
        }

        // #1391: old addresses are a fallback only after the grouped live
        // lookup missed. Bound resolver concurrency, then coalesce the target
        // liveness probes, memory gates and projections for the WHOLE fallback
        // set. Without this, 200 historical refs did their target gate and
        // projection serially, turning a batch read back into N+1 round trips.
        const movedIdByRef = new Map<string, string>();
        // A ref's candidates, in order: the literal address, then (a `#data` ref) its parent. The parent is resolved only when
        // the literal names no node this caller may read: an unreadable literal is a miss, exactly as a missing one is
        // (cor:api:140:03), so it can never stop the parent from answering. Each round resolves one candidate per pending ref
        // and judges all of them together under the gate below, so the batch stays at a few queries per round.
        let pending = movedFallbacks.map((r) => ({
          r,
          candidates: r.literalLoc && fragmentByRef.has(r.raw) ? [r.raw, r.raw.slice(0, r.raw.lastIndexOf('#'))] : [r.raw],
        }));
        const readableMemory = new Map<string, boolean>();
        const allowedById = new Map<string, { id: string; memoryId: string; loc: string }>();
        for (let round = 0; pending.length > 0; round++) {
          const resolvedId = new Map<string, string>();
          let next = 0;
          const resolveWorker = async () => {
            while (next < pending.length) {
              const { r, candidates } = pending[next++];
              try {
                resolvedId.set(r.raw, (await resolveNodeRefForAuth(candidates[round]!, auth)).id);
              } catch (e) {
                if (e instanceof NodeNotFoundError) continue;
                // #6059: an ambiguous historical address escapes as the batch's refusal. resolveNodeRefForAuth has
                // already turned one the caller reads no claimant of into NodeNotFoundError (cor:urn:030:02), so what
                // reaches here is for a caller who reads a claimant (cor:api:040:03 r8).
                throw e;
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(8, pending.length) }, () => resolveWorker()));
          const ids = [...new Set(resolvedId.values())].filter((id) => !allowedById.has(id));
          const probes = ids.length
            ? await db.node.findMany({
                where: { id: { in: ids }, deletedAt: null, memory: { deletedAt: null } },
                select: { id: true, memoryId: true, loc: true },
              })
            : [];
          await Promise.all([...new Set(probes.map((n) => n.memoryId))].filter((m) => !readableMemory.has(m)).map(async (memoryId) => {
            readableMemory.set(memoryId, await canReadMemory(db, auth, memoryId, EXPLICIT_REF));
          }));
          // #5412: a moved node whose current memory is branch-only counts when its current loc is inside the branch.
          for (const n of probes) if (!readableMemory.get(n.memoryId) && admitsByBranch(n)) branchNodeIds.add(n.id);
          for (const n of probes) if (readableMemory.get(n.memoryId) || branchNodeIds.has(n.id)) allowedById.set(n.id, n);
          const stillPending: typeof pending = [];
          for (const entry of pending) {
            const id = resolvedId.get(entry.r.raw);
            if (id !== undefined && allowedById.has(id)) {
              movedIdByRef.set(entry.r.raw, id);
              if (round === 0 && entry.r.literalLoc) fragmentByRef.delete(entry.r.raw);
            } else if (round + 1 < entry.candidates.length) {
              stillPending.push(entry);
            }
          }
          pending = stillPending;
        }
        const allowedProbes = [...allowedById.values()];
        const movedRows = allowedProbes.length
          ? await db.node.findMany({
              where: { OR: allowedProbes.map((n) => ({ id: n.id, memoryId: n.memoryId })), deletedAt: null },
              include: projectionInclude, omit: { content: true },
            })
          : [];
        const movedRowById = new Map(movedRows.map((n) => [n.id, n]));
        // #1885 (cor:dmo:050:14) — a ref with no live node and no moved one
        // reads through an Agent's system memory to the nearest base that
        // passes one down, exactly as amalit_get_node does (cor:api:040:01).
        const childGate = new Map<string, { memoryId: string; callerReadsWhole: boolean } | null>();
        for (const r of movedFallbacks) {
          const id = movedIdByRef.get(r.raw);
          const row = id && movedRowById.get(id);
          if (row) {
            nodeByRef.set(r.raw, row as unknown as ReadProjectionNode & { id: string });
            continue;
          }
          if (!childGate.has(r.memoryUrn)) {
            // A branch-only memory never reads through to a base (canReadMemory is false for it).
            const reads = (id: string) => canReadMemory(db, auth, id, EXPLICIT_REF);
            const mem = await resolveInheritedChildMemory(r.memoryUrn, reads);
            childGate.set(r.memoryUrn, mem ? { memoryId: mem.id, callerReadsWhole: await reads(mem.id) } : null);
          }
          // #8194 / #8235: the literal loc, then the parent loc for a `#data` ref, under the child's gate, as amalit_get_node.
          const inheritedAtRef = await inheritedNodeAtRef(db, childGate.get(r.memoryUrn) ?? null, { loc: r.loc, literalLoc: r.literalLoc });
          const effective = inheritedAtRef.effective;
          // A literal match resolved nothing away, so it carries no notice (as the live lookup above).
          if (inheritedAtRef.matchedLiteral) fragmentByRef.delete(r.raw);
          const inherited = effective
            ? await db.node.findFirst({ where: { id: effective.id, deletedAt: null }, include: projectionInclude, omit: { content: true } })
            : null;
          if (inherited && effective) {
            markInherited([inherited], new Map([[inherited.memoryId, effective.inheritedFrom]]));
            nodeByRef.set(r.raw, inherited as unknown as ReadProjectionNode & { id: string });
          } else {
            unavailable.push(r.raw);
          }
        }

        // PK refs: gate BEFORE fetching the projection, mirroring the URN path
        // above (which gates a memory, then reads only inside it). A PK carries
        // no memory, so that takes two queries: a cheap id+memoryId probe to
        // learn each row's memory, then the full projection for the readable
        // subset only. Fetching everything first and filtering after would pull
        // denied nodes' content and edges into memory just to discard them —
        // wasted work on a 200-ref batch, and content the caller was refused
        // has no reason to be materialized at all (PR #824 review, Copilot).
        //
        // A PK naming an unreadable node and a PK naming nothing both land in
        // `unavailable`, indistinguishably — the same answer the URN path gives
        // (cor:api:040:03).
        if (pkRefs.length > 0) {
          const probes = await db.node.findMany({
            where: { id: { in: pkRefs }, deletedAt: null },
            select: { id: true, memoryId: true, loc: true },
          });
          const readable = new Map<string, boolean>();
          for (const memId of new Set(probes.map((p) => p.memoryId))) {
            readable.set(memId, !branches.has(memId) && await canReadMemory(db, auth, memId, EXPLICIT_REF));
          }
          // #5412: a PK in a branch-only memory counts when its loc is inside the branch.
          for (const p of probes) if (branches.has(p.memoryId) && admitsByBranch(p)) branchNodeIds.add(p.id);
          const allowedIds = probes.filter((p) => readable.get(p.memoryId) || branchNodeIds.has(p.id)).map((p) => p.id);
          const rowById = new Map(
            (allowedIds.length > 0
              ? await db.node.findMany({
                  where: { id: { in: allowedIds } },
                  include: projectionInclude, omit: { content: true },
                })
              : []
            ).map((r) => [r.id, r]),
          );
          for (const pk of pkRefs) {
            const row = rowById.get(pk);
            if (row) {
              nodeByRef.set(pk, row as unknown as ReadProjectionNode & { id: string });
            } else {
              unavailable.push(pk);
            }
          }
        }

        // Reassemble in input order (cor:api:040:01), deduping on the RESOLVED
        // node so a PK and that node's URN in one call render — and bill — once.
        const seenIds = new Set<string>();
        for (const raw of uniqueRefs) {
          const n = nodeByRef.get(raw);
          if (!n) continue;
          // Recorded BEFORE the seen-check: one node can be named twice in a
          // batch — once by PK, once by a #data URN — and skipping first drops
          // the notice whenever the plain ref happens to come earlier. My last
          // commit claimed to have handled exactly this and did not
          // (PR #1088 review, Copilot).
          const frag = fragmentByRef.get(raw);
          if (frag && !fragmentByNodeId.has(n.id)) fragmentByNodeId.set(n.id, frag);
          if (seenIds.has(n.id)) continue;
          seenIds.add(n.id);
          echoByNodeId.set(n.id, raw);
          ordered.push(n);
        }
      }

      // Render in order, packing until the response-size cap. Over the cap we
      // stop and flag `truncated` (cor:api:040:02) — never a silent short read.
      // At least one node always renders so a single oversize node still
      // returns. One `read` UsageEvent per RETURNED node (cor:api:040:01 —
      // per-node parity with amalit_get_node).
      const blocks: string[] = [];
      const omitted: string[] = [];
      // hadron-internal#40: nodes whose resolved read is over a resolution limit, with the limit (never partial text).
      const refused: Array<{ urn: string; limit: ResolutionLimit }> = [];
      const readEvents: NodeRef[] = [];
      let bytes = 0;
      let truncated = false;
      const visible: ReadProjectionNode[] = [];
      let shownLinks = 0;
      for (const selected of ordered) {
        // #1885 — recheck the child through which the inherited row was admitted.
        const inheritedFrom = (selected as { inheritedFrom?: InheritedFrom }).inheritedFrom;
        const byBranch = branchNodeIds.has(selected.id);
        const n = await loadCurrentReadProjection(selected.id, selected.memoryId, auth, inheritedFrom?.via ?? prefixReadMemoryId ?? selected.memoryId, 'metadata', byBranch);
        if (
          !n ||
          n.memoryId !== selected.memoryId ||
          n.loc !== selected.loc ||
          (byBranch && !admitsByBranch(n)) ||
          (!byBranch && !inheritedFrom && !(await canReadMemory(db, auth, n.memoryId, EXPLICIT_REF)))
        ) {
          unavailable.push(echoByNodeId.get(selected.id) ?? selected.id);
          continue;
        }
        // Re-check the version actually served (Diego, #1891 P2-1): a single
        // ref against the child it came through, a prefix row against the
        // prefix's whole scope.
        const stillShown = !inheritedFrom
          || (inheritedFrom.via
            ? await stillInherited(db, inheritedFrom, n)
            : prefixInheritance !== null && (await retainEffective(db, [n], prefixInheritance)).length === 1);
        if (!stillShown) {
          unavailable.push(echoByNodeId.get(selected.id) ?? selected.id);
          continue;
        }
        if (inheritedFrom) markInherited([n], new Map([[n.memoryId, inheritedFrom]]));
        // #2854 (cor:api:040:02): the links the result shows share one cap with GraphQL nodeBatch, refused before any
        // body is read. Only links this caller is shown count, so the refusal reveals no hidden link (cor:api:140:03).
        shownLinks += await batchShownLinkCount(auth, n, { viaBranch: byBranch, remaining: BATCH_READ_MAX_EDGES - shownLinks });
        if (shownLinks > BATCH_READ_MAX_EDGES) {
          return refusalResult(
            `[bad_user_input] amalit_get_nodes: the selected nodes show more than ${BATCH_READ_MAX_EDGES} links, which exceeds the link cap; nothing was returned. Read one node's links with amalit_get_node, read links in pages with the CLI (amalit edge ...) or GraphQL edges(filter, limit, offset), or select fewer nodes.`,
          );
        }
        visible.push(n);
      }
      // #1326: the single-node renderer queries one latest report and up to
      // two task refs per node. At the 200-node batch cap those lookups were
      // serialized inside this loop. Prefetch only after reconciliation, so
      // each report is judged against the revision the batch will actually
      // render, and gate each distinct task memory before exposing its URN.
      // #5412: a branch-only node takes none of the batch's records (see renderBranchOnlyProjection).
      const recordable = visible.filter((n) => !branchNodeIds.has(n.id));
      const reports = await batchValidationReports(recordable);
      const memoryUrnOf = memoizedMemoryUrnLookup();
      // #1632: signatures for the batch in one load; their signers join the
      // one human-name lookup. #1885: never for an inherited node, whose line
      // is blank, so the base's signers are not even looked up.
      const signatures = signingSurfacePolicy().signing
        ? await loadSignatureStatuses(db, recordable
          .filter((n) => !(n as { inheritedFrom?: InheritedFrom }).inheritedFrom)
          .map((n) => n.id))
        : new Map<string, NodeSignatureStatusView>();
      const signerIds = [...signatures.values()].flatMap((st) => st.signatures.map((sig) => sig.signerId));
      const [taskRefs, humanNames, feedback, eventCodeUrns] = await Promise.all([
        batchReadableTaskRefs(recordable, reports, auth, memoryUrnOf),
        batchHumanNames(recordable, signerIds),
        openThreadCounts(db, recordable.map((n) => n.id)),
        batchEventCodeUrns(recordable),
      ]);
      const batchProvenance = { reports, taskRefs, humanNames, feedback, signatures, eventCodeUrns };
      const batchReadCtx = scopeCtx(); // one memo for the whole call (#2041)
      const validationTaskSets = await validationTaskSetsForNodes(validationReadCtx(),
        recordable.filter((n) => !(n as { inheritedFrom?: InheritedFrom }).inheritedFrom).map((n) => n.id));
      for (const metadata of visible) {
        if (truncated) {
          omitted.push(await nodeUrn(metadata.loc, metadata.memoryId, memoryUrnOf));
          continue;
        }
        const inheritedFrom = (metadata as { inheritedFrom?: InheritedFrom }).inheritedFrom;
        const via = inheritedFrom?.via ?? prefixReadMemoryId ?? metadata.memoryId;
        const mode = scope === 'abstract' ? (raw ? 'abstract-raw' : 'abstract-expanded') : 'body';
        const byBranch = branchNodeIds.has(metadata.id);
        const n = await loadCurrentReadProjection(metadata.id, metadata.memoryId, auth, via, mode, byBranch);
        if (!n || n.memoryId !== metadata.memoryId || n.loc !== metadata.loc
          || (byBranch && !admitsByBranch(n))
          || (!byBranch && !inheritedFrom && !(await canReadMemory(db, auth, n.memoryId, EXPLICIT_REF)))
          || (inheritedFrom && !(inheritedFrom.via
            ? await stillInherited(db, inheritedFrom, n)
            : prefixInheritance !== null && (await retainEffective(db, [n], prefixInheritance)).length === 1))) {
          unavailable.push(echoByNodeId.get(metadata.id) ?? metadata.id);
          continue;
        }
        if (inheritedFrom) markInherited([n], new Map([[n.memoryId, inheritedFrom]]));
        // A concurrent revision after metadata prefetch must not pair the new
        // body with provenance selected for an older revision. Only raced rows
        // fall back to the single renderer's current provenance reads.
        const provenance = n.revSeq === metadata.revSeq ? batchProvenance : undefined;
        const lockState = mcpDecryptOrMark(n); // spec 041 — same posture as amalit_get_node
        let served = n;
        if (lockState !== 'locked' && !raw && !byBranch) {
          try {
            served = { ...n, content: await resolveNodeContent(batchReadCtx, n, { raw }) };
          } catch (e) {
            // A per-node, loud reason (cor:api:040:02); the other nodes still return.
            if (!isContentResolutionLimitError(e)) throw e;
            refused.push({ urn: await nodeUrn(n.loc, n.memoryId, memoryUrnOf), limit: e.limit });
            continue;
          }
        }
        const projection = await renderNodeReadProjection(served, scope, {
          locked: lockState === 'locked',
          encryptedMemory: lockState !== 'plaintext',
          auth,
          batch: provenance,
          memoryUrnOf,
          viaBranch: byBranch,
          // Gated on this copy, as the single read is: the map is keyed by node id, and an inherited
          // copy carries the base node's id (BLIND 6704825426).
          validationTasks: inheritedFrom ? undefined : validationTaskSets.get(n.id),
        });
        // Measured on the ANNOTATED block, which is what actually ships: sizing
        // the bare projection and pushing the annotated one lets a block cross
        // the advertised hard cap and leaves every later check counting from an
        // undercounted total (PR #1088 review, Codex P2).
        const block = noteFragment(projection, fragmentByNodeId.get(n.id));
        const size = Buffer.byteLength(block, 'utf8');
        if (blocks.length > 0 && bytes + size > BATCH_READ_MAX_BYTES) {
          truncated = true;
          omitted.push(await nodeUrn(n.loc, n.memoryId, memoryUrnOf));
          continue;
        }
        blocks.push(block);
        bytes += size;
        readEvents.push({ id: n.id, loc: n.loc, memoryId: n.memoryId });
      }
      // One batched insert for all returned nodes' read events, fire-and-forget
      // (parity with amalit_get_node's non-blocking single create). A per-node
      // create loop would fire up to BATCH_READ_MAX_NODES concurrent unawaited
      // inserts and pressure the connection pool — createMany is one round-trip
      // (PR #283 review). Only nodes that made it into the response are pushed
      // above, so a node the byte cap omitted records no read.
      nodesUsed(db, 'read', readEvents, auth);

      const headerParts = [`returned ${blocks.length} node(s)`];
      if (unavailable.length) headerParts.push(`${unavailable.length} unavailable`);
      if (refused.length) headerParts.push(`${refused.length} refused`);
      if (truncated) headerParts.push(`truncated: response-size cap reached, ${omitted.length} omitted`);
      const parts: string[] = [`Batch read — ${headerParts.join('; ')}.`];
      if (blocks.length) {
        parts.push(blocks.join('\n\n────────────────────────────────────────\n\n'));
      }
      if (unavailable.length) {
        parts.push(
          `Unavailable (denied or not found):\n${unavailable.map((u) => `  - ${u}`).join('\n')}`,
        );
      }
      if (refused.length) {
        parts.push(
          `Refused (${CONTENT_RESOLUTION_LIMIT_EXCEEDED}: over a content resolution limit; nothing partial returned — read it with raw: true for the stored text):\n${refused
            .map((r) => `  - ${r.urn} (over ${resolutionLimitPhrase(r.limit)}; limit: ${r.limit})`)
            .join('\n')}`,
        );
      }
      if (truncated) {
        parts.push(
          `Omitted (response-size cap — re-request with contentScope: 'abstract' or a narrower set):\n${omitted
            .map((u) => `  - ${u}`)
            .join('\n')}`,
        );
      }
      return textResult(parts.join('\n\n'));
    },
  );

  // ── amalit_get_next_node ─────────────────────────────────────────────────────

  server.tool(
    'amalit_get_next_node',
    'Read the next sibling node under a parent, ordered by `seq`. Returns the first child if current is omitted. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>).',
    SHAPE_HADRON_GET_NEXT_NODE,
    async ({ parent: rawParent, current: rawCurrent, raw }) => {
      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(rawParent, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(`Parent: ${refusalText(e)}`);
        throw e;
      }
      if (rawCurrent) {
        try {
          assertFullyQualifiedUrn(rawCurrent, 'node');
        } catch (e) {
          if (e instanceof UrnNotQualifiedError) return refusalResult(`Current: ${refusalText(e)}`);
          throw e;
        }
      }

      const { memoryUrn, loc: parentLoc } = splitNodeUrn(rawParent);
      // #5779: an ambiguous memory part none of whose claimants the gate below admits answers the same missing text.
      const memory = await resolveReadableMemoryByUrn(memoryUrn, (id) => canReadMemory(db, auth, id, EXPLICIT_REF));
      if (!memory) {
        return refusalResult('Memory not found.');
      }
      if (!(await canReadMemory(db, auth, memory.id, EXPLICIT_REF))) {
        return refusalResult('Memory not found.');
      }
      const prefix = parentLoc + ':';

      const allNodes = await db.node.findMany({
        // #180 Bug 2: skip tombstoned children so `next` doesn't land on
        // a soft-deleted row and either error or expose stale content.
        where: { memoryId: memory.id, loc: { startsWith: escapePrismaLikePattern(prefix) }, deletedAt: null },
        orderBy: { loc: 'asc' },
      });
      // Direct children only (no further colons after prefix)
      // #857 review: the comparator is SHARED with the GraphQL `nextNode`
      // query (src/lib/siblingOrder.ts) so the two surfaces cannot present
      // different reading orders. Behavior is unchanged here — that file is
      // this logic, lifted, with the equal-seq loc tiebreak made explicit
      // rather than relying on Array.sort stability over a loc-ordered fetch.
      const children = sortSiblings(
        allNodes.filter((n) => !n.loc.slice(prefix.length).includes(':')),
      );

      if (children.length === 0) {
        return textResult(`No children found under "${parentLoc}".`);
      }

      let next;
      if (!rawCurrent) {
        next = children[0];
      } else {
        const { memoryUrn: currentMemoryUrn, loc: currentLoc } = splitNodeUrn(rawCurrent);
        if (currentMemoryUrn !== memoryUrn) {
          return textResult('The current node is not in the parent\'s memory.');
        }
        const idx = children.findIndex((n) => n.loc === currentLoc);
        if (idx === -1) {
          return refusalResult('Current node not found among the parent\'s children.');
        }
        if (idx + 1 >= children.length) {
          return textResult('No more nodes after the current node.');
        }
        next = children[idx + 1];
      }

      const nextRow = await db.node.findUnique({
        where: { id: next.id },
        include: {
          // #180 Bug 2: hide edges whose other end is tombstoned; #6635: and edges that are themselves soft-deleted.
          outgoingEdges: {
            include: { target: true },
            where: { deletedAt: null, target: { deletedAt: null } },
            orderBy: edgeDisplayOrder(),
          },
          incomingEdges: {
            include: { source: true },
            where: { deletedAt: null, source: { deletedAt: null } },
            orderBy: edgeDisplayOrder(),
          },
        },
      });
      if (!nextRow) return refusalResult('Node not found.');
      const node = await concealUnreadableEdgeEnds(auth, nextRow); // #1647

      // #1061 — this tool returns the node's full content, exactly as
      // amalit_get_node does, so it records the same single read. Its GraphQL
      // twin (`nextNode`) gets there by delegating to `node(ref:)`; this one has
      // its own projection, so it records here.
      nodesUsed(db, 'read', { id: node.id, loc: node.loc, memoryId: node.memoryId }, auth);

      const memoryUrnOf = memoizedMemoryUrnLookup();
      const { urn, fellBack: urnFellBack } = await nodeUrnResult(node.loc, node.memoryId, memoryUrnOf);
      const outEdgeLines = await Promise.all(node.outgoingEdges.map(async (e) => {
        const targetUrn = await nodeUrn(e.target.loc, (e.target as any).memoryId, memoryUrnOf);
        // #322: surface the target's stable PK alongside the URN.
        return `  - ${targetUrn} (id: ${e.target.id}) (${e.target.name}) — ${e.name ?? e.loc}${governedKindAnnotation((e as { governedKind?: unknown }).governedKind)}`;
      }));
      // #186: nodeType in the meta block, mirroring amalit_get_node's format.
      // #881 — parity with amalit_get_node, including the fallback-URN omission.
      const nextPortalUrl = urnFellBack ? null : portalUrlForUrn(urn);
      const meta = [
        `**${node.name}**`,
        urn,
        // #322: stable PK (immutable across move/rename) — see amalit_get_node.
        `ID: ${node.id}`,
        nextPortalUrl ? `URL: ${nextPortalUrl}` : '',
        node.description ? `> ${node.description}` : '',
        `Type: ${node.nodeType}`,
        node.tags.length ? `Tags: ${node.tags.join(', ')}` : '',
        node.seq !== null ? `Seq: ${node.seq}` : '',
        outEdgeLines.length ? `Related:\n${outEdgeLines.join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const body = raw ? node.content : await resolveNodeContent(scopeCtx(), node, { raw });
      return textResult(meta + '\n\n---\n\n' + (body || ''));
    },
  );

  // ── amalit_list_nodes ─────────────────────────────────────────────────────────

  server.tool(
    'amalit_list_nodes',
    'Browse the tree structure of an Amalit memory. Returns an indented tree view of at most 20 entries by default (limit, up to 200); a cut listing ends with a [cut] line naming the next offset. Offset paging reads the tree as it is at each call, so a node added or removed between calls can shift later pages: an entry may be skipped or shown twice.',
    SHAPE_HADRON_LIST_NODES,
    async ({ parentRel, memoryUrn, depth, isRunnable, limit, offset }) => {
      try {
        validateParentRel(parentRel);
      } catch (e) {
        if (e instanceof InvalidParentRelError) return refusalResult(e.message);
        throw e;
      }

      // Normalize parentRel once (matches the amalit_find_nodes pattern).
      const trimmedParentRel = parentRel?.trim();

      // Spec 022 (FR-003): no fallback to `activeMemoryUrn`. Caller MUST
      // supply either `memoryUrn` or `parentRel`.
      if (!memoryUrn && !trimmedParentRel) {
        return textResult('Please provide a memoryUrn or parentRel.');
      }

      // #8602 (cor:api:120:04): one paging rule on every transport, as amalit_find_nodes holds it: the page is normalized
      // with the shared normalizer and an offset past the shared bound is refused loudly, before any read (#8635 item 4).
      const pastBound = offsetPastBoundRefusal(offset);
      if (pastBound) return refusalResult(pastBound);
      const paging = normalizeFindNodesPaging(limit, offset);

      const memoryIds = await getAccessibleMemoryIds(db, auth);
      const maxDepth = depth ?? 1;
      // #5412 section 5: a memory named here that the caller reads only under a branch lists that branch alone.
      const branches = await mcpNodeBranchScopes(db, auth);

      // Resolve the parent prefix
      let prefix: string;
      let memoryId: string | undefined;
      if (trimmedParentRel) {
        const parent = await resolveParentForRead(trimmedParentRel, memoryUrn, memoryIds, auth, branches);
        if (!parent.ok) return refusalResult(parent.message);
        prefix = parent.loc;
        memoryId = parent.memoryId;
      } else {
        prefix = '';
        // Find memory by URN. #100 #3: route through resolveMemoryByUrn so
        // a canonical 'urn:memory:' input doesn't miss against bare-stored
        // Memory.urn. Spec 022: require qualification at this boundary.
        if (memoryUrn) {
          try {
            assertFullyQualifiedUrn(memoryUrn, 'memory');
          } catch (e) {
            if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
            throw e;
          }
          const mem = await resolveReadableMemoryByUrn(
            memoryUrn, async (id) => branches.has(id) || (await canReadMemory(db, auth, id, EXPLICIT_REF)),
          );
          if (!mem) {
            return textResult(
              `Memory not found or invalid. Use amalit_list_memories to see what is available.`,
            );
          }
          // #188 (Gemini): canReadMemory gate — same shape as the
          // amalit_find_nodes memoryUrn branch.
          if (!branches.has(mem.id) && !(await canReadMemory(db, auth, mem.id, EXPLICIT_REF))) {
            return textResult(
              `Memory not found or invalid. Use amalit_list_memories to see what is available.`,
            );
          }
          memoryId = mem.id;
        }
      }
      const branchPrefixes = memoryId ? branches.get(memoryId) : undefined;

      // #180 Bug 2: tombstoned nodes are not part of the live tree, so
      // they shouldn't show up in browse output. (Their absence also
      // means a parent ceases to be "implicit" once its only child is
      // soft-deleted — the synthesize-parent pass below operates on the
      // filtered set.)
      // #1608 (cor:dmo:110:08) — the content tree: comments are feedback beside
      // it, found with amalit_find_nodes nodeKind COMMENTS (GraphQL contentScope).
      const where: Record<string, unknown> = { deletedAt: null, nodeType: { not: COMMENT_NODE_TYPE } };
      if (prefix) where.loc = { startsWith: escapePrismaLikePattern(prefix + ':') };
      if (memoryId) where.memoryId = memoryId;
      // #6715: the accessible set is a list for every caller, a platform admin's included (no null "see all").
      else where.memoryId = { in: memoryIds };
      // NB: the runnable filter (cor:api:060) is applied IN-MEMORY below, not
      // here — see the realByKey/nodes split. Filtering it into this DB query
      // would hide real-but-non-runnable ancestors (parent nodes are usually
      // isRunnable=null), so the synthesize-parent walk would mislabel them as
      // "(missing — materialize)" even though they exist.

      // #1885 (cor:dmo:050:14) — one memory listed reads as its effective
      // memory: an Agent's system memory gains its bases' inherited nodes,
      // without their overridden nodes or boot prompts. They are listed in the
      // child's tree, under their own URNs, marked (realMemoryId below).
      if (branchPrefixes) where.AND = branchNodeWhereArms(new Map([[memoryId!, branchPrefixes]]));
      const inheritance = memoryId && !branchPrefixes ? await effectiveScope(db, [memoryId]) : null;
      if (inheritance && inheritance.memoryIds.length > 1) {
        where.memoryId = { in: inheritance.memoryIds };
        if (inheritance.excludeNodeIds.length > 0) where.id = { notIn: inheritance.excludeNodeIds };
      }

      // #8602: the tree view reads only these columns of a node, so the read of a whole subtree leaves out the content, the
      // data and the vectors (the bulk of a row) that it never shows.
      // `role` is read for retainEffective below: it drops an inherited row whose version as read is a boot prompt (#8635 item 1).
      const listedColumns = { id: true, memoryId: true, loc: true, name: true, nodeType: true, role: true, isLink: true, isRunnable: true } as const;

      // #8635 slice B (cor:api:120:04): the read is bounded by the depth window. Rows within the window come back as rows,
      // through this `where` (the access gate) plus a loc-depth predicate; everything deeper comes back as one aggregate
      // row per window ancestor (belowWindow below), which is all the synthesize-parent walk and the child counts read of
      // it. A memory read through its bases (an inheritance scope wider than itself) keeps the full read: every inherited
      // row is re-checked by retainEffective after the read, and an aggregate has no rows to re-check (#8635, the gate's
      // ruling on the inherited arm).
      const window = !(inheritance && inheritance.memoryIds.length > 1)
        ? listingWindow(prefix, maxDepth, branchPrefixes && !prefix ? branchPrefixes : null)
        : null;
      const windowWhere = window ? { ...where, AND: [...((where.AND as unknown[] | undefined) ?? []), window.where] } : where;
      const listedNodeRows = () => db.node.findMany({ where: windowWhere, orderBy: { loc: 'asc' }, select: listedColumns });
      let allNodes: Array<Awaited<ReturnType<typeof listedNodeRows>>[number] & { realMemoryId?: string; inheritedFrom?: InheritedFrom }> =
        await listedNodeRows();
      const below = window
        ? await belowWindow(db, window, {
          memoryIds: memoryId ? [memoryId] : memoryIds,
          prefix,
          branch: branchPrefixes && memoryId ? { memoryId, prefixes: branchPrefixes } : null,
          isRunnable: isRunnable ?? null,
        })
        : [];
      // The exclusion list was a snapshot: re-check what was read (P2-1).
      if (inheritance && inheritance.inheritedFrom.size > 0) allNodes = await retainEffective(db, allNodes, inheritance);
      if (inheritance && memoryId && inheritance.inheritedFrom.size > 0) {
        allNodes = allNodes.map((n) => {
          const from = inheritance.inheritedFrom.get(n.memoryId);
          return from ? { ...n, memoryId, realMemoryId: n.memoryId, inheritedFrom: from } : n;
        });
      }

      // An unpinned parent can match the same loc in more than one memory. The
      // query above is only a coarse candidate filter: an ordinary caller's
      // App-derived allow-list can contain legacy/directly-created rows. Re-run the
      // canonical gate for every candidate memory before rendering:
      // personal/private access also depends on identity, the selected App and,
      // for legacy rows, the installed Agent + active subscription.
      if (!memoryId) {
        const readableMemoryIds = await filterReadableMemoryIds(
          db,
          auth,
          [...allNodes.map((node) => node.memoryId), ...below.map((b) => b.memoryId)],
        );
        allNodes = allNodes.filter((node) => readableMemoryIds.has(node.memoryId));
        below.splice(0, below.length, ...below.filter((b) => readableMemoryIds.has(b.memoryId)));
      }

      // Deduplicate by (memoryId, loc): prefer canonical (isLink=false)
      // over link nodes. Multi-memory listings (memoryUrn unset, parentRel
      // resolving without a memoryId) can legitimately have the same loc
      // in two different memories, so the key MUST include memoryId.
      const dedupKey = (memId: string, loc: string) => `${memId}::${loc}`;
      const byKey = new Map<string, typeof allNodes[0]>();
      for (const n of allNodes) {
        const k = dedupKey(n.memoryId, n.loc);
        const existing = byKey.get(k);
        if (!existing || (existing.isLink && !n.isLink)) byKey.set(k, n);
      }
      const allDeduped = Array.from(byKey.values());
      // Runnable filter (cor:api:060) — prune the VISIBLE rows + child counts
      // to (non-)task nodes. `realByKey` is intentionally built from the
      // UNFILTERED set so the synthesize-parent walk renders a real-but-non-
      // runnable ancestor (typical parent node: isRunnable=null) as the node it
      // is, rather than a misleading "(missing — materialize)" gap. An implicit
      // parent still surfaces only when a matching descendant keeps it in view.
      const realByKey = new Map(
        allDeduped.map((n) => [dedupKey(n.memoryId, n.loc), n] as const),
      );
      const nodes =
        isRunnable != null
          ? allDeduped.filter((n) => n.isRunnable === isRunnable)
          : allDeduped;

      // Depth math: prefix has `prefixDepth` segments; a node's depth-
      // relative-to-prefix is the number of segments BEYOND the prefix
      // (1 = direct child).
      const prefixDepth = prefix ? prefix.split(':').length : 0;
      // #5500 item 7: a whole-memory listing of a memory read only under a branch counts depth from the branch
      // root's PARENT, so the branch root is the first level (as a top-level node is in a whole memory). Counted from the
      // memory's top, a root two levels deep (`docs:api`) sat past the default depth and the list read "No child nodes found".
      // With an explicit prefix the caller named the parent, so its depth stands.
      const depthRelative = (loc: string): number => {
        if (branchPrefixes && !prefix) {
          const roots = branchPrefixes.filter((p) => loc === p || loc.startsWith(p + ':'));
          if (roots.length > 0) {
            const outermost = Math.min(...roots.map((p) => p.split(':').length));
            return loc.split(':').length - (outermost - 1);
          }
        }
        return loc.split(':').length - prefixDepth;
      };
      const isWithinScope = (loc: string) =>
        !prefix || loc === prefix || loc.startsWith(prefix + ':');

      // Issue #183 (#3, #4): render a true tree rather than a flat
      // depth-from-colons list.
      //   - Indent reflects actual parent depth in this view (a depth-2
      //     loc following an unrelated depth-1 loc no longer LOOKS like
      //     a child of it — the previous renderer indented purely by
      //     colon count, which made orphaned subtrees appear nested
      //     under the previous row).
      //   - Missing intermediate parents are synthesized so a node
      //     added bottom-up (e.g. `data-model:entities:user` with no
      //     `data-model:entities`) shows the gap explicitly instead of
      //     leaving the descendant visually floating.
      interface TreeRow {
        loc: string;
        depth: number;
        node: typeof allNodes[0] | null; // null = synthesized intermediate
        memoryId: string;
      }
      const visibleByKey = new Map<string, TreeRow>();

      // Walk up the parent chain WITHIN this memory, from the node at `loc`, and add missing intermediates as synthesized
      // rows for ancestors that fall in the depth window. Before #185 F4 this loop early-exited any node deeper than
      // maxDepth, so implicit parents at depth=1 with only depth=2+ children rendered as gaps — agents read those gaps as
      // "data lost."
      const walkUp = (rowMemoryId: string, loc: string) => {
        let cur = loc;
        while (true) {
          const idx = cur.lastIndexOf(':');
          if (idx === -1) break;
          cur = cur.substring(0, idx);
          const pd = depthRelative(cur);
          if (pd <= 0) break;
          if (!isWithinScope(cur)) break;
          // #5412: never above a branch root (the caller cannot see whether such an ancestor exists).
          if (branchPrefixes && !branchAdmitsLoc(branchPrefixes, cur)) break;
          if (pd > maxDepth) continue; // ancestor out of window; keep walking up
          const pk = dedupKey(rowMemoryId, cur);
          if (visibleByKey.has(pk)) break;
          const real = realByKey.get(pk) ?? null;
          visibleByKey.set(pk, { loc: cur, depth: pd, node: real, memoryId: rowMemoryId });
        }
      };

      for (const n of nodes) {
        const d = depthRelative(n.loc);
        if (d <= 0) continue;
        // Only nodes within the depth window become visible rows; deeper
        // nodes still feed the synthesize-parent walk so their in-window
        // ancestors materialize (#185 F4 — a depth-2 orphan must surface
        // its missing depth-1 parent at maxDepth=1).
        if (d <= maxDepth) {
          visibleByKey.set(dedupKey(n.memoryId, n.loc), { loc: n.loc, depth: d, node: n, memoryId: n.memoryId });
        }
        walkUp(n.memoryId, n.loc);
      }
      // #8635 slice B: the rows below the window, as read: each aggregate row stands for the nodes under one window
      // ancestor, so the walk starts at that ancestor (the parent of `<ancestor>:`), as it would from any one of them.
      for (const b of below) walkUp(b.memoryId, `${b.ancestorLoc}:`);

      if (visibleByKey.size === 0) {
        return textResult(`No child nodes found under "${prefix || memoryUrn}".`);
      }

      // Sort so parents render before children. Across memories, sort
      // by memoryId first to keep each memory's subtree contiguous.
      // Within a memory, compare loc SEGMENT-BY-SEGMENT instead of
      // running localeCompare on the full string: `:` is ASCII 58, so
      // a sibling like `services-helper` (ASCII `-` = 45) or any digit
      // sorts BEFORE `services:db` (a child of `services`) under a
      // naive string compare, splitting parents from their descendants
      // in the rendered tree. Segment-by-segment compare keeps the
      // hierarchy intact: same prefix → shorter path wins (parent
      // first), then break the tie at the first differing segment.
      const compareLocs = (a: string, b: string): number => {
        const aParts = a.split(':');
        const bParts = b.split(':');
        const minLen = Math.min(aParts.length, bParts.length);
        for (let i = 0; i < minLen; i++) {
          if (aParts[i] !== bParts[i]) return aParts[i].localeCompare(bParts[i]);
        }
        return aParts.length - bParts.length;
      };
      const sortedRows = Array.from(visibleByKey.values()).sort((a, b) => {
        if (a.memoryId !== b.memoryId) return a.memoryId.localeCompare(b.memoryId);
        return compareLocs(a.loc, b.loc);
      });

      // #8602 (cor:api:120:04): the bound sits on the COUNTED entry set, the rows above after the depth window, the runnable
      // filter and the synthesized parents, in tree order. It is never a raw row cut: a `take` on the query would part a node
      // from its children, and the synthesize-parent walk and the child counts read what lies deeper than the window (the
      // aggregate rows of #8635 slice B).
      const total = sortedRows.length;
      const pageRows = sortedRows.slice(paging.offset, paging.offset + paging.limit);
      if (pageRows.length === 0) {
        // A page past the end is an empty page, said out loud (never the "No child nodes" of an empty subtree).
        return textResult(`offset ${paging.offset} is past the end of this listing (${total} entries); send an offset below ${total}.`);
      }

      // Direct-child counts come from the full node set (not just the visible rows), so the hint reflects what is in the memory
      // even when the depth window hides the children. One pass over the set, keyed by the parent loc.
      const childCounts = new Map<string, number>();
      for (const c of nodes) {
        const idx = c.loc.lastIndexOf(':');
        if (idx === -1) continue;
        const k = dedupKey(c.memoryId, c.loc.substring(0, idx));
        childCounts.set(k, (childCounts.get(k) ?? 0) + 1);
      }
      // #8635 slice B: a window ancestor's children one level below the window are counted by the database.
      for (const b of below) {
        if (b.directChildren === 0) continue;
        const k = dedupKey(b.memoryId, b.ancestorLoc);
        childCounts.set(k, (childCounts.get(k) ?? 0) + b.directChildren);
      }

      const memoryUrnOf = memoizedMemoryUrnLookup();
      const lines = await Promise.all(pageRows.map(async (row) => {
        const indent = '  '.repeat(row.depth - 1);
        const childCount = childCounts.get(dedupKey(row.memoryId, row.loc)) ?? 0;
        const childInfo = childCount > 0 ? ` (${childCount} children)` : '';
        const real = row.node as { realMemoryId?: string; inheritedFrom?: InheritedFrom } | null | undefined;
        const nUrn = await nodeUrn(row.loc, real?.realMemoryId ?? row.memoryId, memoryUrnOf);
        if (row.node) {
          const inherited = real?.inheritedFrom ? ` (inherited from ${emitEntityUrnV2('agent', real.inheritedFrom.agentUrn)})` : '';
          return `${indent}├── ${nUrn} — ${row.node.name} [${(row.node as { nodeType?: string }).nodeType ?? 'info'}]${inherited}${childInfo}`;
        }
        // Synthesized intermediate. Surface the gap explicitly rather
        // than silently rendering it as a real row.
        return `${indent}├── ${nUrn} — (missing — use amalit_create_parent_node to materialize)${childInfo}`;
      }));

      // #8602: a listing that does not fit says so, loudly, and is the page's LAST line. An unpaged listing (all entries shown
      // from offset 0) has the format it always had.
      const first = paging.offset + 1;
      const last = paging.offset + pageRows.length;
      const note =
        last < total
          ? `\n[cut] Showing entries ${first}-${last} of ${total} (limit ${paging.limit}); send offset: ${last} for the next page.`
          : paging.offset > 0
            ? `\n[end] Showing entries ${first}-${last} of ${total} (limit ${paging.limit}); no more entries.`
            : '';
      const header = `Tree: ${prefix || memoryUrn}`;
      return textResult(`${header}\n${lines.join('\n')}${note}`);
    },
  );
}
