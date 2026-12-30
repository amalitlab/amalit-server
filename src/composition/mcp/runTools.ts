/**
 * #46 seam B: the run tools (spec cor:api:060): amalit_run_action, amalit_get_run and amalit_run_task, with the run core
 * they share (loading a node for a run, rendering its bundle, by-name resolution), moved out of `server.ts` with no
 * change of behavior.
 *
 * What the tools share with the rest of `createMcpServerInstance` (the connection's auth and database, the chat
 * context) arrives through `deps` rather than being copied.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mcpRequestSessionContext } from '../../modules/auth/mcp/requestSession.js';
import { generateId } from '../../shared/lib/id.js';
import { recordNodeUsage, trackUsageWrite, toUsageNodeRefs, usageAppKeyOf } from '../../modules/analytics/lib/usageRecorder.js';
import { parseUrnInput, assertFullyQualifiedUrn, splitNodeUrn, normalizeUrnForLookup, UrnNotQualifiedError } from '../../shared/lib/urn.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { inCurrentForm } from '../../shared/lib/urnScheme.js';
import { findLiveUrnAliasTargets, dedupeById } from '../../modules/core/lib/urnAlias.js';
import { db } from '../../shared/integrations/db/client.js';
import { reservedJsonKeyRefusal, refusalResult, toolErrorResult, urnRefusalResult } from '../../modules/core/mcp/toolError.js';
import { federationRefusalOf } from '../../modules/fed/lib/federationRefusal.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_RUN_ACTION, SHAPE_HADRON_GET_RUN, SHAPE_HADRON_RUN_TASK } from '../../modules/platform/mcp/platformToolShapes.js';
import { canReadMemory, filterReadableMemoryIds, getAccessibleMemoryIds, getMemoryAccess } from '../../modules/core/mcp/access-control.js';
import { isPlatformAdmin } from '../../modules/auth/lib/auth/platformRole.js';
import { assembleRunNodePrompt } from '../../modules/platform/lib/runNodeRender.js';
import { usageActionArgs } from '../../modules/platform/lib/templateArgs.js';
import { foreignIncludeReader } from '../../modules/core/lib/includes/foreignIncludeReader.js';
import { compileTemplate } from '../../modules/core/lib/includes/template.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { chargeRequestServed } from '../../modules/core/lib/includes/resolveNodeContent.js';
import { CONTENT_RESOLUTION_LIMIT_EXCEEDED, isContentResolutionLimitError, resolutionLimitMessage } from '../../modules/core/lib/includes/resolutionBudget.js';
import { nodeFragmentRefusal } from '../../modules/core/lib/splitNodeUrnTolerant.js';
import { edgeRunOrder } from '../../modules/core/lib/edgeOrder.js';
import { Prisma } from '../../generated/prisma/index.js';
import { refusalText } from '../../shared/lib/refEcho.js';
import { memoizedMemoryUrnLookup, nodeUrn, resolveReadableMemoryByUrn } from '../../modules/core/mcp/urnResolution.js';
import { UrnTextBudgetError } from '../../shared/lib/urnTextBudget.js';
/**
 * #8290 item 11: a run-task hint with a former root, in the current form, with the whitespace around it kept. The lead
 * and trail are taken off by length (`trimStart`/`trimEnd`), never by a regex: an anchored lazy pattern backtracks
 * quadratically on a long whitespace run inside the hint (BLIND on amalit-server#9448).
 */
export function hintInCurrentForm(hint: string): string {
  const ref = hint.trim();
  if (ref === '') return hint;
  const lead = hint.slice(0, hint.length - hint.trimStart().length);
  const trail = hint.slice(hint.trimEnd().length);
  return `${lead}${inCurrentForm(ref)}${trail}`;
}

type RunToolsDeps = {
  auth: AuthContext;
  sessionless: boolean;
  isReconnect: boolean;
  /** The connection's active memory URN, read at call time (it changes with `amalit_set_active_memory`). */
  getActiveMemoryUrn: () => string | undefined;
  scopeCtx: () => Context;
  chatCtx: () => Context;
  EVENT_CODE_REF_RE: RegExp;
  RETIRED_ACTION_REF_RE: RegExp;
  resolveEventCodeEntryRef: (
    rawUrn: string,
    opts?: { agentGate?: boolean },
  ) => Promise<{ id: string; memoryId: string; loc: string } | null>;
};

/** Cap on any one JSON field amalit_get_run renders, so a large envelope or trail cannot blow the MCP result ceiling (#1041). */
const RUN_FIELD_RENDER_CAP = 20_000;

/** Render one JSON field for amalit_get_run, capped with an honest truncation note. */
function renderRunJson(label: string, value: unknown): string {
  if (value === null || value === undefined) return `${label}: (none)`;
  const text = JSON.stringify(value, null, 2);
  if (text.length <= RUN_FIELD_RENDER_CAP) return `${label}:\n${text}`;
  return `${label} (truncated to ${RUN_FIELD_RENDER_CAP} of ${text.length} characters; read it in full via GraphQL appRun(ref:)):\n${text.slice(0, RUN_FIELD_RENDER_CAP)}`;
}

/** #1561 — the plain-text view of an AppRun row that amalit_get_run returns. */
function renderAppRun(run: Record<string, unknown>): string {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ?? '—');
  const hops = Array.isArray(run.hops) ? run.hops : null;
  const lines = [
    `Run ${run.id}${run.urn ? ` (${run.urn})` : ''}`,
    `Status: ${run.status}`,
    `Entry: ${run.entryNodeUrn}`,
    `Current node: ${run.curNodeUrn ?? '—'}`,
    `Trigger: ${run.triggerKind}${run.parentRunId ? ` · spawned by run ${run.parentRunId}` : ''}`,
    `Started: ${iso(run.startedAt)} · Finished: ${iso(run.finishedAt)} · Attempts: ${run.attempts ?? 0}`,
    // Codex-worker P2 (Jane): budgetTokens/budgetActions are REMAINING
    // balances, decremented as the run spends, so the denominator is the
    // initial budget; and a null spend means unknown (legacy runs), never 0.
    // A legacy run with no initial-budget column has an UNKNOWN budget: the
    // remaining balance is not the budget (Copilot on #1565).
    `Spent: ${run.tokensSpent ?? 'unknown'} tokens of ${run.budgetTokensInitial ?? 'unknown'} · ` +
      `${run.actionsSpent ?? 'unknown'} actions of ${run.budgetActionsInitial ?? 'unknown'}`,
    renderRunJson('Failure', run.failure),
    renderRunJson('Data (run envelope)', run.data),
    renderRunJson(`Hops${hops ? ` (${hops.length} completed)` : ''}`, run.hops),
  ];
  return lines.join('\n');
}

export function registerRunTools(server: McpServer, deps: RunToolsDeps): void {
  const { auth, sessionless, isReconnect, getActiveMemoryUrn, scopeCtx, chatCtx, EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE, resolveEventCodeEntryRef } = deps;

  // ── amalit_run_action ─────────────────────────────────────────────────────────

  server.tool(
    'amalit_run_action',
    'Load an action node and resolve its dependencies. Returns the prompt a run of the node executes (hrn:node:hadronmemory.com:specs:cor:api:060:05): its instructions with {{placeholders}} filled from args and then from the memory default data (an unsupplied placeholder renders empty), followed by the content of every referenced node you can read. The next-step edges of a flow (next, next.<label>) are routing, not references, and are not included. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>). An event code URN (hrn:eventcode:<root>:<agent-slug>:<code>) is also accepted: it is a register entry\'s second address, resolved to that entry and run exactly as by its node URN, under the same memory read gate (the event code address additionally needs the Agent\'s system memory to be readable, so a refusal reads as not found). The retired hrn:action spelling names nothing.',
    SHAPE_HADRON_RUN_ACTION,
    async ({ urn: rawUrn, args }) => {
      // #2718 — an event code URN is a register entry's SECOND address. Resolve it
      // with the memory gates only (no `agent` arm gate: ruling (a)), then run
      // the entry through the SAME loader the node spelling uses, so the final
      // gate and the rendered bundle are one implementation. Every refusal is
      // ONE message naming nothing (cor:api:140:03): other tenant, unreadable
      // memory, unknown Agent, missing or malformed code all read alike.
      if (RETIRED_ACTION_REF_RE.test(rawUrn)) return refusalResult('Node not found.');
      // #700: as amalit_get_node, ahead of both address forms, so `<urn>@<instance>` is never answered as a miss.
      const federated = federationRefusalOf(rawUrn);
      if (federated) return urnRefusalResult(federated);
      if (EVENT_CODE_REF_RE.test(rawUrn)) {
        const unreadable = () => refusalResult('Node not found.');
        const entry = await resolveEventCodeEntryRef(rawUrn, { agentGate: false });
        if (!entry) return unreadable();
        // Carry the RESOLVED entry's id, never a re-emitted node URN: the emitted
        // v2 URN is lossy (a compound memory and its prefix twin emit the same
        // string), so re-parsing it can run a different node. Operational faults
        // (the DB reads inside) are not caught: they surface as faults, not as
        // not-found (cor:api:140:03).
        const viaEntry = await loadRunNodeById(entry);
        if ('error' in viaEntry) return unreadable();
        return runBundleResult(viaEntry.node, viaEntry.loc, args);
      }
      // Spec 022 qualification + loading + rendering are shared with amalit_run_task
      // (cor:api:060) via loadNodeForRun / renderRunNode below.
      const loaded = await loadNodeForRun(rawUrn);
      if ('error' in loaded) return refusalResult(loaded.error);
      return runBundleResult(loaded.node, loaded.loc, args);
    },
  );

  // ── Shared run core (amalit_run_action + amalit_run_task, spec cor:api:060) ──────────
  //
  // Loading a node for execution and rendering its run-bundle are factored out
  // so the direct-URN runner (amalit_run_action, above) and the by-name runner
  // (amalit_run_task, below) produce a byte-identical bundle and record the same
  // action-run usage event. These are hoisted function declarations, so the
  // thinned amalit_run_action handler above resolves them at call time.

  type RunNode = Prisma.NodeGetPayload<{
    include: { outgoingEdges: { include: { target: true } } };
  }>;

  // Qualify (spec 022) + read-gate the URN, then fetch the node with its
  // dependency edges. Returns the node or a user-facing error string.
  async function loadNodeForRun(
    rawUrn: string,
  ): Promise<{ node: RunNode; loc: string } | { error: string }> {
    try {
      assertFullyQualifiedUrn(rawUrn, 'node');
    } catch (e) {
      if (e instanceof UrnNotQualifiedError) return { error: refusalText(e) };
      throw e;
    }
    const { memoryUrn, loc, fragment } = splitNodeUrn(rawUrn);
    const actionFragRefusal = nodeFragmentRefusal(rawUrn, fragment);
    if (actionFragRefusal) return { error: actionFragRefusal };
    // #5779: an ambiguous memory part none of whose claimants the gate below admits answers the same missing text.
    const memory = await resolveReadableMemoryByUrn(memoryUrn, (id) => canReadMemory(db, auth, id));
    if (!memory || !(await canReadMemory(db, auth, memory.id))) {
      return { error: 'Memory not found.' };
    }
    const node = await findRunNode({ loc_memoryId: { loc, memoryId: memory.id } });
    if (!node) return { error: 'Node not found.' };
    return { node, loc };
  }

  // #2718 — the action spelling's loader: the entry is already RESOLVED (by id),
  // so it is gated and fetched by that id through the SAME memory gate and the
  // SAME node fetch the URN spelling uses, with no URN round trip.
  async function loadRunNodeById(
    entry: { id: string; memoryId: string },
  ): Promise<{ node: RunNode; loc: string } | { error: string }> {
    if (!(await canReadMemory(db, auth, entry.memoryId))) return { error: 'Node not readable.' };
    // Pin the fetch to the GATED memory and the live row: an id-only fetch
    // after the gate would serve a node moved away or soft-deleted in between.
    const node = await findRunNode({
      id: entry.id,
      memoryId: entry.memoryId,
      deletedAt: null,
    });
    if (!node) return { error: 'Node not found.' };
    return { node, loc: node.loc };
  }

  // The run node with its live dependency edges, by either unique key.
  async function findRunNode(where: Prisma.NodeWhereUniqueInput): Promise<RunNode | null> {
    return db.node.findUnique({
      where,
      // #1063 — the same edge filter the GraphQL `renderRunNode` query uses.
      // Without it a soft-deleted edge kept carrying its target, and a
      // soft-deleted NODE kept being served through any edge pointing at it —
      // so deleting a node did not stop it being read. Soft-delete is the
      // product's delete; a read surface that ignores it has not deleted
      // anything.
      include: {
        outgoingEdges: {
          where: { deletedAt: null, target: { deletedAt: null } },
          include: { target: true },
          // #2967 — run resolution order (cor:dmo:060:03): priority, loc, id.
          orderBy: edgeRunOrder(),
        },
      },
    });
  }

  /**
   * #863: the run bundle as a tool result. A read over a content resolution limit (#40) is the tool's named refusal,
   * with nothing partial returned and nothing recorded; every other fault stays a fault.
   */
  async function runBundleResult(node: RunNode, loc: string, args?: Record<string, unknown>) {
    // #5751: the render records `args` as the action-run usage event's actionArgs, so a `__proto__` key is refused here,
    // after both callers' read gate (loadNodeForRun / loadRunNodeById) and before the render or any write.
    const reservedArgs = reservedJsonKeyRefusal({ args });
    if (reservedArgs) return reservedArgs;
    try {
      return textResult(await renderRunNode(node, loc, args));
    } catch (e) {
      if (!isContentResolutionLimitError(e)) throw e;
      return refusalResult(`Refused (${CONTENT_RESOLUTION_LIMIT_EXCEEDED}): ${resolutionLimitMessage(e.limit)}`);
    }
  }

  // The rendered run bundle (the template compile, then the content of every
  // edge-linked reference) plus one action-run usage event.
  //
  // #818, #863: the assembly is `assembleRunNodePrompt` in
  // src/lib/runNodeRender.ts, the function `runTask` executes and the GraphQL
  // `renderRunNode` query previews with, so a preview cannot disagree with
  // what runs. The `action-run` UsageEvent stays HERE — it meters a tool
  // invocation, and the read-only GraphQL preview must not inflate the ledger
  // with one.
  async function renderRunNode(
    node: RunNode,
    loc: string,
    args?: Record<string, unknown>,
  ): Promise<string> {
    // #1061 — collected by the renderer itself (see its `onTargetInlined`
    // note): it inlines a target only when that target HAS content, so a list
    // built from `node.outgoingEdges` here would record reads for nodes the
    // bundle never carried (PR #1062 review — Copilot).
    const inlined: unknown[] = [];
    // #1063 — per-target memory-read gate, memoized for this render on TWO
    // levels, because a bundle can span many memories and each level costs
    // something different (PR #1144 review — @codex P2):
    //
    //  - the caller's access MAP is built once and threaded through
    //    `canReadMemory`'s `access` option. Without it, every DISTINCT target
    //    memory rebuilds the caller's whole App/org access graph, so the cost
    //    is (distinct memories x access graph) on a surface with no edge cap.
    //    Built lazily, so a run node with no dependencies pays nothing.
    //  - the per-memory ANSWER is memoized, since dependencies frequently
    //    share a memory and each check is still a `Memory` row read.
    //
    // The map is only ever `getMemoryAccess(db, auth)`'s own output — the
    // option's contract is that a hand-built map is not acceptable.
    let accessMap: Promise<Map<string, string>> | undefined;
    const readable = new Map<string, Promise<boolean>>();
    const canRead = (memoryId: string): Promise<boolean> => {
      let pending = readable.get(memoryId);
      if (!pending) {
        accessMap ??= getMemoryAccess(db, auth);
        pending = accessMap.then((access) => canReadMemory(db, auth, memoryId, { access }));
        readable.set(memoryId, pending);
      }
      return pending;
    };
    // #863 (cor:api:060:05): the SAME assembler `runTask` and the GraphQL `renderRunNode` preview call, with the
    // dependencies they pass: a Mustache compile over the node's memory, and no flow-routing edge inlined. A limit
    // refusal (#40) is thrown before anything is recorded and becomes the tool's named refusal in `runBundleResult`.
    const readCtx = scopeCtx();
    // #4689: foreign URN includes resolve under the caller's own read access (cor:dmo:150:04).
    const foreignReader = foreignIncludeReader(db, auth);
    const rendered = await assembleRunNodePrompt({ ...node, loc }, args, {
      memoryUrnOf: memoizedMemoryUrnLookup(),
      compileTemplate: (content, data, memoryId) =>
        compileTemplate(content, data, memoryId, db, {}, undefined, { foreignReader }).then((text) => chargeRequestServed(readCtx, content, text)),
      // The run node's OWN memory was gated by loadNodeForRun; this gates each
      // dependency separately, because an edge can cross memories (#781).
      includeTarget: (target) => !!target && canRead(target.memoryId),
      onTargetInlined: (target) => inlined.push(target),
    });
    trackUsageWrite(db, db.usageEvent
      .create({
        data: {
          id: generateId(),
          type: 'action-run',
          nodeLoc: loc,
          nodeId: node.id,
          memoryId: node.memoryId, // #796 (as in amalit_get_node's event)
          appId: auth.appId ?? null,
          appKeyId: usageAppKeyOf(auth), // #2944
          // 046-usage-metering FR-001 (as in amalit_get_node's event).
          userId: auth.userId ?? null,
          createdBy: auth.clientId ?? null,
          sessionId: auth.sessionId ?? null,
          actionArgs: usageActionArgs(args),
        },
      })
      .catch(() => {}));
    // #1061 — the `action-run` event above meters an INVOCATION; it is not a
    // read, and no read/write chart counts it. But the bundle also hands back
    // the run node's content AND every dependency node inlined into it, so
    // those are reads on the same footing as any other. Recorded separately so
    // the two questions ("how often was this run?" and "how much of the graph
    // was read?") stay separately answerable.
    //
    // Since #1063 the renderer applies the same per-target read gate the
    // GraphQL preview does, so `inlined` is the readable, non-deleted subset —
    // which is what makes these events describe exactly what crossed the
    // boundary. (Before that, this recorded an honest count of a bundle that
    // should not have contained what it did.)
    recordNodeUsage(db, 'read', toUsageNodeRefs([node, ...inlined]), auth);
    return rendered;
  }

  // ── amalit_run_task name resolution (spec cor:api:060) ─────────────────────────

  type RunTaskMem = { id: string; urn: string; name: string };
  type RunTaskNode = {
    id: string;
    loc: string;
    name: string;
    alias: string | null;
    description: string | null;
  };
  type ToolText = ReturnType<typeof textResult>;
  // cor:api:060:03 tunable — max candidates to offer before asking to narrow.
  const RUN_TASK_PICK_CAP = 25;

  // Rank runnable candidates against a loose hint: case-insensitive, matching
  // name/alias/loc/description, exact > prefix > substring. Pure (cor:api:060:02
  // — substring today; a semantic name index can swap in here later).
  function rankByHint<
    T extends { name: string; alias?: string | null; loc: string; description?: string | null },
  >(items: T[], hint: string): T[] {
    const h = hint.trim().toLowerCase();
    if (!h) return [];
    const scored: Array<{ item: T; score: number }> = [];
    for (const item of items) {
      const name = item.name.toLowerCase();
      const alias = (item.alias ?? '').toLowerCase();
      const loc = item.loc.toLowerCase();
      const desc = (item.description ?? '').toLowerCase();
      let score = 0;
      if (name === h || alias === h) score = 100;
      else if (name.startsWith(h) || alias.startsWith(h) || loc === h || loc.endsWith(`:${h}`))
        score = 80;
      else if (name.includes(h) || alias.includes(h) || loc.includes(h)) score = 60;
      else if (desc.includes(h)) score = 40;
      if (score > 0) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
    return scored.map((s) => s.item);
  }

  function clientSupportsElicitation(): boolean {
    // #2605: a per-request instance has no stream back to the client, so a picker would hang or be dropped. Report no
    // support: every caller already falls back to the list relay, which is the typed answer (cor:api:060:03).
    if (sessionless) return false;
    try {
      return !!server.server.getClientCapabilities()?.elicitation;
    } catch {
      return false;
    }
  }

  // Ask the client to pick one option. Returns the chosen value, or null on
  // decline/cancel. Throws if the transport can't service the request — callers
  // fall back to the list relay (cor:api:060:03).
  async function elicitSelect(
    options: Array<{ const: string; title: string }>,
    message: string,
  ): Promise<string | null> {
    if (sessionless) throw new Error('Elicitation is not available under sessionless serving.');
    const result = await server.server.elicitInput({
      mode: 'form',
      message,
      requestedSchema: {
        type: 'object',
        properties: {
          selection: { type: 'string', title: 'Selection', oneOf: options },
        },
        required: ['selection'],
      },
    });
    if (result.action === 'accept' && typeof result.content?.selection === 'string') {
      return result.content.selection;
    }
    return null;
  }

  // The caller's readable memory set for task discovery: the App/org access map
  // PLUS the caller's own personal/private memories (which the access map
  // excludes — their owner-only gate lives in canReadMemory), so free-standing
  // personal memories stay reachable by hint (cor:api:060:02).
  async function listRunnableMemories(): Promise<RunTaskMem[]> {
    const byId = new Map<string, RunTaskMem>();
    const ids = await getAccessibleMemoryIds(db, auth);
    // #6715 (QMT A, QMX A): the accessible set is a list for every caller, a platform admin's included (no null "see
    // all"); the row gate below judges each memory, so an Agent's instructions reach only whoever manages the Agent.
    if (ids.length > 0) {
      const mems = await db.memory.findMany({
        where: { id: { in: ids }, deletedAt: null },
        select: { id: true, urn: true, name: true },
      });
      for (const m of mems) byId.set(m.id, m);
    }
    if (auth.userId) {
      const own = await db.memory.findMany({
        where: {
          userId: auth.userId,
          class: { in: ['personal', 'private'] },
          deletedAt: null,
        },
        select: { id: true, urn: true, name: true },
      });
      for (const m of own) byId.set(m.id, m);
    }
    // The queries above deliberately over-select so their indexed predicates
    // remain cheap. Ownership is only one part of the real gate: an App-scoped
    // personal/private memory must match the selected App, and legacy rows also
    // require an installed Agent plus an active subscription. Apply that gate
    // in one batch before exposing memory or task names through discovery.
    // #6958 (P3-4): a platform admin's accessible set is already the row gate's answer (getAccessibleMemoryIds judges
    // every candidate, the admin's own personal and private memories included), so it is not judged a second time: an
    // own row it left out is one the gate refuses.
    const readableIds = isPlatformAdmin(auth) ? new Set(ids) : await filterReadableMemoryIds(db, auth, byId.keys());
    return [...byId.values()].filter((memory) => readableIds.has(memory.id));
  }

  function loadRunnableNodes(memoryId: string): Promise<RunTaskNode[]> {
    return db.node.findMany({
      where: { memoryId, isRunnable: true, deletedAt: null },
      select: { id: true, loc: true, name: true, alias: true, description: true },
      orderBy: [{ seq: 'asc' }, { loc: 'asc' }],
    });
  }

  // Build a canonical node URN from a memory's stored URN + a node loc, so
  // loadNodeForRun → splitNodeUrn (and, in execute mode, resolveNodeRef)
  // recovers the same memory. Delegates to the shared emitNodeUrnV2 (#697
  // emission flip), which composes the flat grammar-v2 node URN from the
  // stored bare urn — accepting BOTH legacy `org:memory` (single colon) and
  // migrated `org::memory` shapes. This is the same composer the GraphQL
  // runTask path uses.
  function nodeUrnFromMem(memUrn: string, loc: string): string {
    return emitNodeUrnV2(memUrn, loc);
  }

  type RunTaskCandidate = { urn: string; label: string; description: string | null };

  /**
   * A picker entry, or `null` when the node's loc has no v2 URN.
   *
   * Dropping it is deliberate, and is NOT the same call as the read path's
   * best-effort fallback. Here the URN is an execution identity — it round-trips
   * through `splitNodeUrn`/`resolveNodeRef` to load the node — so a best-effort
   * string is worse than nothing: `splitNodeUrn` takes the first two atoms as
   * the memory, so a malformed URN can silently resolve a DIFFERENT node. A
   * candidate we cannot address is one we cannot run, so offering it would
   * present an action that must fail.
   *
   * Dropping one candidate also beats the status quo, where a single
   * un-emittable loc anywhere in the match set throws and takes down the whole
   * amalit_run_task call.
   */
  function runTaskCandidate(mem: RunTaskMem, node: RunTaskNode): RunTaskCandidate | null {
    try {
      return { urn: nodeUrnFromMem(mem.urn, node.loc), label: node.name, description: node.description };
    } catch (err) {
      console.warn(
        `[amalit_run_task] skipping candidate ${JSON.stringify(node.loc)} in memory ` +
          `"${mem.urn}" — its loc has no v2 URN, so it cannot be addressed to run:`,
        err,
      );
      return null;
    }
  }

  /**
   * Build the picker list. Returns how many entries were dropped so the caller
   * can SAY so — a silently shortened list reads as "these are all the tasks".
   */
  function buildCandidates(
    pairs: Array<{ mem: RunTaskMem; node: RunTaskNode }>,
  ): { usable: RunTaskCandidate[]; skipped: number } {
    const usable: RunTaskCandidate[] = [];
    let skipped = 0;
    for (const { mem, node } of pairs) {
      const candidate = runTaskCandidate(mem, node);
      if (candidate) usable.push(candidate);
      else skipped++;
    }
    return { usable, skipped };
  }

  /** Header suffix disclosing dropped candidates; empty when none were. */
  function skippedNote(skipped: number): string {
    if (skipped === 0) return '';
    return ` (${skipped} unaddressable task${skipped === 1 ? '' : 's'} hidden — see server logs)`;
  }

  // Present candidates and run the chosen one: an interactive single-select
  // where the client supports elicitation, otherwise a numbered list the agent
  // relays for re-invocation by `urn` (cor:api:060:03).
  async function presentAndRun(
    candidates: Array<{ urn: string; label: string; description: string | null }>,
    header: string,
    run: (nodeUrn: string) => Promise<ToolText>,
  ): Promise<ToolText> {
    if (candidates.length > RUN_TASK_PICK_CAP) {
      return textResult(
        `${header}\n\n${candidates.length} matches — too many to list. Narrow it with a more specific \`task\` or \`memory\` hint.`,
      );
    }
    if (clientSupportsElicitation()) {
      try {
        const choice = await elicitSelect(
          candidates.map((c) => ({ const: c.urn, title: c.label })),
          header,
        );
        if (choice === null) return textResult('No task selected — nothing run.');
        return run(choice);
      } catch {
        // Transport can't service the picker — fall back to the list relay.
      }
    }
    const lines = candidates.map(
      (c, i) => `${i + 1}. ${c.label}${c.description ? ` — ${c.description}` : ''}\n   urn: ${c.urn}`,
    );
    return textResult(
      `${header}\n\n${lines.join('\n')}\n\nRe-run amalit_run_task with \`urn\` set to your choice.`,
    );
  }

  // #4345: match a memory-URN hint against the readable candidates. Parsed by the
  // shared URN parser (never a hand-stripped `hrn:mem:`), so legacy spellings
  // work; a legacy reference also resolves through the stored `legacy_urn` /
  // alias map (cor:urn:010:02), restricted to the candidate ids.
  async function matchRunTaskMemoryUrn(
    mems: RunTaskMem[],
    hint: string,
  ): Promise<RunTaskMem | null> {
    let parsed: ReturnType<typeof parseUrnInput>;
    try {
      parsed = parseUrnInput(hint.trim());
    } catch (e) {
      // Not a URN: the hint is ranked as a name. The budget's refusal is not ours to turn into "no match".
      if (e instanceof UrnTextBudgetError) throw e;
      return null;
    }
    if (parsed.type !== 'memory') return null;
    const lookup = normalizeUrnForLookup(parsed.value);
    const direct = mems.find((m) => normalizeUrnForLookup(m.urn) === lookup);
    if (direct) return direct;
    const ids = new Set(mems.map((m) => m.id));
    const [legacyRows, aliasRows] = await Promise.all([
      db.memory.findMany({
        where: { legacyUrn: lookup, id: { in: [...ids] }, deletedAt: null },
        select: { id: true },
        take: 2,
      }),
      findLiveUrnAliasTargets(db, 'MEMORY', lookup, (cands) =>
        db.memory.findMany({
          where: { id: { in: cands.filter((c) => ids.has(c)) }, deletedAt: null },
          select: { id: true },
        }),
      ),
    ]);
    const targets = dedupeById(legacyRows, aliasRows);
    // Ambiguous (or absent) alias: not a match — fall back to loose ranking.
    if (targets.length !== 1) return null;
    return mems.find((m) => m.id === targets[0].id) ?? null;
  }

  // Resolve the target memory from a loose hint, the active memory, or a pick.
  async function resolveRunTaskMemory(
    hint: string,
  ): Promise<{ memory: RunTaskMem } | { done: ToolText }> {
    const mems = await listRunnableMemories();
    if (mems.length === 0) {
      return {
        done: textResult('No memories you can read. Use amalit_list_memories to see what is available.'),
      };
    }
    const asRankable = (m: RunTaskMem) => ({ ...m, alias: null, loc: m.urn, description: null });

    if (hint) {
      // #4345 (cor:api:020:01 "loose name or URN"): a memory URN hint (canonical
      // `hrn:mem:`, legacy `urn:memory:`, flat or `::`) names exactly one memory,
      // judged against the READABLE candidate set only — never a direct lookup —
      // so an unreadable URN and a non-existent one fall through to the same
      // `No memory matching` answer (cor:api:140:03).
      const byUrn = await matchRunTaskMemoryUrn(mems, hint);
      if (byUrn) return { memory: byUrn };
      // #8229 (cor:urn:030:01): a bare `<former root>:<memory>` is not typed, so the parser above passes it on; rank it
      // in the current form, or it would be compared, as written, with URNs that carry the current root. Only the root
      // changes: the whitespace around the hint is kept, so the ranking reads it as it did before (#8290 item 11).
      const matches = rankByHint(mems.map(asRankable), hintInCurrentForm(hint));
      if (matches.length === 1) return { memory: matches[0] };
      if (matches.length === 0) {
        return {
          done: textResult(
            `No memory matches. Use amalit_list_memories to see what is available.`,
          ),
        };
      }
      if (clientSupportsElicitation()) {
        try {
          const choice = await elicitSelect(
            matches.map((m) => ({ const: m.urn, title: m.name })),
            `Multiple memories match "${hint}" — pick the one with your task:`,
          );
          if (choice === null) return { done: textResult('No memory selected — nothing run.') };
          const chosen = matches.find((m) => m.urn === choice);
          if (chosen) return { memory: chosen };
        } catch {
          // fall through to the list relay
        }
      }
      const lines = matches.map((m, i) => `${i + 1}. ${m.name}\n   memory: ${m.urn}`);
      return {
        done: textResult(
          `Multiple memories match "${hint}":\n\n${lines.join('\n')}\n\nRe-run amalit_run_task with \`memory\` set to one of these.`,
        ),
      };
    }

    // No memory hint — default to the session's active memory (cor:api:060:02).
    const activeMemoryUrn = getActiveMemoryUrn();
    if (activeMemoryUrn) {
      const active = mems.find((m) => m.urn === activeMemoryUrn);
      if (active) return { memory: active };
    }
    if (mems.length === 1) return { memory: mems[0] };
    if (clientSupportsElicitation() && mems.length <= RUN_TASK_PICK_CAP) {
      try {
        const choice = await elicitSelect(
          mems.map((m) => ({ const: m.urn, title: m.name })),
          'Which memory holds the task you want to run?',
        );
        if (choice === null) return { done: textResult('No memory selected — nothing run.') };
        const chosen = mems.find((m) => m.urn === choice);
        if (chosen) return { memory: chosen };
      } catch {
        // fall through
      }
    }
    const names = mems.slice(0, RUN_TASK_PICK_CAP).map((m) => m.name).join(', ');
    return {
      done: textResult(
        `Pass a \`memory\` hint (or set an active memory with amalit_set_active_memory). You can reach: ${names}.` +
          // #1009: the active-memory selection is per-connection, so after a
          // transparent reconnect this refusal appears for a caller who DID set
          // one. Without this line the only reading available is "the tool
          // forgot for no reason".
          (isReconnect
            ? ' Note: this connection was re-established, which reset any active memory you had selected.'
            : ''),
      ),
    };
  }

  // Find runnable nodes matching `hint` across the caller's OTHER readable
  // memories — the conservative widening of cor:api:060:02 (never auto-runs;
  // surfaces matches for an explicit pick).
  async function searchRunnableAcross(
    hint: string,
    excludeMemoryId: string,
  ): Promise<Array<{ mem: RunTaskMem; node: RunTaskNode }>> {
    const mems = (await listRunnableMemories()).filter((m) => m.id !== excludeMemoryId);
    const memById = new Map(mems.map((m) => [m.id, m]));
    if (memById.size === 0) return [];
    const nodes = await db.node.findMany({
      where: { memoryId: { in: [...memById.keys()] }, isRunnable: true, deletedAt: null },
      select: { id: true, loc: true, name: true, alias: true, description: true, memoryId: true },
    });
    return rankByHint(nodes, hint).map((n) => ({ mem: memById.get(n.memoryId)!, node: n }));
  }

  // ── amalit_run_task ─────────────────────────────────────────────────────────────

  // ── amalit_get_run ──────────────────────────────────────────────────────────

  /**
   * #1561 — read an app run: the counterpart of amalit_run_task, which starts
   * one and replies with its id. Delegates to GraphQL `appRun(ref:)`
   * (findings:node-write-surface-invariants: MCP tools delegate, never
   * re-implement), so the gate is exactly that resolver's: a platform admin, a
   * READER in the run's organization, whoever manages the App a person owns
   * (#5077: its owner or an owner-role member, never a platform admin, for a
   * run with no organization), the run's own App key, or a user with a
   * live App relationship for a run on their behalf or a MANUAL run they
   * started (`mayReadAppRunWithoutOrgRole`). A denial reads as not found, the
   * same answer as a missing run, so the tool is no existence oracle.
   */
  server.tool(
    'amalit_get_run',
    "Read an app run you started (or may read): its status, where it is or stopped (curNodeUrn), why it failed (failure), what it extracted (data, the run envelope) and the path it walked (hops: one entry per completed hop, with the edge it took). Pass the run id or hrn:apprun URN that amalit_run_task printed. Gated like appRun: you may read a run if you are a READER in its organization, or you manage the App a person owns (its owner or an owner-role member); if it runs on your behalf or you started it manually, while you keep a live relationship with its App (App member or active subscriber); or if you hold that App's own key. A run you cannot read answers 'not found', the same as one that does not exist. Read-only.",
    SHAPE_HADRON_GET_RUN,
    async ({ ref }) => {
      if (!auth.userId && !auth.appId) return refusalResult('Not authenticated.');
      const runRef = typeof ref === 'string' ? ref.trim() : '';
      if (!runRef) return textResult('Pass the run id or hrn:apprun URN that amalit_run_task printed.');
      let run: Record<string, unknown> | null;
      try {
        // #5077 (F3a-2): the read gate refuses an impersonated session and a refused session binding (isRefusedPrincipal) a
        // person's run, so it must see both, as GraphQL does (Rook, SEC10 on #5441).
        run = (await resolvers.Query.appRun({}, { ref: runRef }, {
          ...chatCtx(), ...mcpRequestSessionContext(auth), impersonation: auth.impersonation ?? undefined,
        })) as Record<string, unknown> | null;
      } catch (e) {
        // A denied read is indistinguishable from a missing run (no oracle).
        if (/^(Forbidden|Unauthenticated)/.test((e as Error)?.message ?? '')) run = null;
        else throw e;
      }
      if (!run) return refusalResult('Run not found.');
      return textResult(renderAppRun(run));
    },
  );

  server.tool(
    'amalit_run_task',
    "Render or execute a node. By-name task discovery, resolution and listing require isRunnable=true (hrn:node:hadronmemory.com:specs:cor:api:060:01); an explicit fully-qualified `urn` skips resolution and does not require that flag. Give `task` (and optionally `memory`); the server resolves both against what you can read and runs the match. When a name is ambiguous or omitted you get a list to choose from (an interactive picker where the client supports it, otherwise a numbered list to re-invoke with `urn`). Pass a fully-qualified `urn` to skip resolution and run directly. By DEFAULT this RENDERS the task — returns the assembled instructions (placeholders filled, referenced nodes inlined; the same prompt an execution runs) for YOU to execute. Pass `appRef` to EXECUTE server-side instead (#529): the server mints a MANUAL app run and returns the run id to poll. Spec cor:api:060.",
    SHAPE_HADRON_RUN_TASK,
    async (rawArgs) => {
      // createTestableMcpServer bypasses zod — normalize args defensively.
      const a = (rawArgs ?? {}) as {
        task?: unknown;
        memory?: unknown;
        urn?: unknown;
        args?: unknown;
        appRef?: unknown;
        agentRef?: unknown;
        runAsSelf?: unknown;
      };
      const taskHint = typeof a.task === 'string' ? a.task.trim() : '';
      const memoryHint = typeof a.memory === 'string' ? a.memory.trim() : '';
      const directUrn = typeof a.urn === 'string' ? a.urn.trim() : '';
      const args =
        a.args && typeof a.args === 'object' && !Array.isArray(a.args)
          ? (a.args as Record<string, unknown>)
          : undefined;
      const appRef = typeof a.appRef === 'string' && a.appRef.trim() ? a.appRef.trim() : undefined;
      const agentRef = typeof a.agentRef === 'string' && a.agentRef.trim() ? a.agentRef.trim() : undefined;
      const runAsSelf = a.runAsSelf === true;

      // Single run chokepoint: MCP resolves the task to a concrete node URN via
      // its own fuzzy-match + interactive picker (below), then this runs it.
      // #542 — in EXECUTE mode (appRef set) delegate to the GraphQL runTask
      // resolver with the resolved `nodeRef`, which mints a MANUAL app run via
      // the spec-040 kernel and returns the run id (#529). Without appRef,
      // RENDER the assembled prompt like amalit_run_action. Both modes now share
      // MCP's resolution UX — execute mode gets the picker too.
      const runOrRender = async (nodeUrn: string): Promise<ToolText> => {
        if (!auth.clientId && !auth.appId && !auth.userId) return refusalResult('Not authenticated.');
        if (appRef) {
          const ctx: Context = {
            db,
            clientId: auth.clientId ?? undefined,
            userId: auth.userId ?? undefined,
            workerCredential: auth.workerCredential,
            apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
            appId: auth.appId ?? undefined,
            roles: auth.roles as Context['roles'],
            organizationId: auth.organizationId ?? undefined,
            // #5077 (F3a-2): the door refuses an impersonated session and a refused session binding (isRefusedPrincipal) on
            // a person's App, so it must see both, as GraphQL does (Rook, SEC10 on #5441).
            ...mcpRequestSessionContext(auth),
            impersonation: auth.impersonation ?? undefined,
          };
          try {
            const runId = await resolvers.Mutation.runTask(
              {},
              { nodeRef: nodeUrn, args, appRef, agentRef, runAsSelf },
              ctx,
            );
            return textResult(
              `Run started: ${runId}\nRead its status, output and path with amalit_get_run(ref: "${runId}").`,
            );
          } catch (err) {
            // #2735: the one typed refusal an agent must be able to act on by name.
            const typed = (err as { extensions?: { code?: unknown } }).extensions?.code === 'RUN_AGENT_REQUIRED' ? '[RUN_AGENT_REQUIRED] ' : '';
            return toolErrorResult(err, () => `Could not start run: ${typed}${(err as Error).message}`, 'amalit_run_task');
          }
        }
        const loaded = await loadNodeForRun(nodeUrn);
        if ('error' in loaded) return refusalResult(loaded.error);
        return runBundleResult(loaded.node, loaded.loc, args);
      };

      // URN bypass — run directly, exactly like amalit_run_action (cor:api:060:02).
      if (directUrn) {
        return runOrRender(directUrn);
      }

      if (!auth.clientId && !auth.appId && !auth.userId) return refusalResult('Not authenticated.');

      const mem = await resolveRunTaskMemory(memoryHint);
      if ('done' in mem) return mem.done;
      const memory = mem.memory;

      const runnable = await loadRunnableNodes(memory.id);

      if (taskHint) {
        const matches = rankByHint(runnable, taskHint);
        if (matches.length === 1) {
          return runOrRender(nodeUrnFromMem(memory.urn, matches[0].loc));
        }
        if (matches.length > 1) {
          const { usable, skipped } = buildCandidates(matches.map((n) => ({ mem: memory, node: n })));
          if (usable.length === 0) {
            return textResult(
              `Tasks matching "${taskHint}" in ${memory.name} exist, but none can be addressed to run ` +
                '(their locs have no URN). See server logs.',
            );
          }
          return presentAndRun(
            usable,
            `Multiple tasks match "${taskHint}" in ${memory.name} — pick one:${skippedNote(skipped)}`,
            runOrRender,
          );
        }
        // Miss in the resolved memory — widen, but never auto-run elsewhere.
        const wide = await searchRunnableAcross(taskHint, memory.id);
        if (wide.length === 0) {
          return textResult(`No runnable task matching "${taskHint}" in ${memory.name}.`);
        }
        const wideBuilt = buildCandidates(wide.map((w) => ({ mem: w.mem, node: w.node })));
        if (wideBuilt.usable.length === 0) {
          return textResult(
            `No runnable task matching "${taskHint}" in ${memory.name}. Matches exist in other ` +
              'memories but none can be addressed to run (their locs have no URN). See server logs.',
          );
        }
        return presentAndRun(
          wideBuilt.usable,
          `No match in ${memory.name}, but "${taskHint}" matches runnable tasks in other memories — ` +
            `pick one:${skippedNote(wideBuilt.skipped)}`,
          runOrRender,
        );
      }

      // No task hint — offer the memory's runnable tasks.
      if (runnable.length === 0) return textResult(`No runnable tasks in ${memory.name}.`);
      if (runnable.length === 1) {
        return runOrRender(nodeUrnFromMem(memory.urn, runnable[0].loc));
      }
      const listed = buildCandidates(runnable.map((n) => ({ mem: memory, node: n })));
      if (listed.usable.length === 0) {
        return textResult(
          `No runnable tasks in ${memory.name} can be addressed to run (their locs have no URN). ` +
            'See server logs.',
        );
      }
      return presentAndRun(
        listed.usable,
        `Tasks in ${memory.name} — pick one to run:${skippedNote(listed.skipped)}`,
        runOrRender,
      );
    },
  );}
