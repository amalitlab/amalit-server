/**
 * `amalit_list_memories` (#7499, PR 2 of 4: moved from the composition's MCP server). A personal App key's reach comes
 * from the access rules' `personalKeyReach`, as it does in `access-control.ts`, and the active App's URN from its owner
 * kind (`urnOf`, a removed App's included); each filler runs the very read the tool ran before.
 */
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { db } from '../../../shared/integrations/db/client.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { vectorIndexForList } from '../api/graphql/schema/resolvers.memoryVectorIndex.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { OwnerKindMissingError, contextOwnerKind } from '../lib/ownerKinds.js';
import { CONTEXT_COLUMN } from '../needs.js';
import { canReadMemory, canWriteToMemory, filterWritableMemoryIds, getMemoryAccess, readableSharedMemoryIds } from './access-control.js';
import { cutLineOf, listOffsetRefusal, MCP_LIST_PAGE_SHAPE, pageOfList, pastEndLine } from '../lib/mcpListPage.js';
import { mcpScopeCtx } from './callContext.js';
import { refusalResult } from './toolError.js';
import { safeEmitEntityUrnV2 } from './urnResolution.js';

export function registerMemoryListTools(server: AmalitMcpServer, { auth }: { auth: AuthContext }): void {
  const scopeCtx = (): Context => mcpScopeCtx(auth);

  // ── amalit_list_memories ──────────────────────────────────────────────────────

  server.tool(
    'amalit_list_memories',
    'List the memories this caller has access to, with URN and access level (read-only or read-write), ordered by URN. Shows at most 20 by default (limit, up to 200); a list that is cut ends with a [cut] line naming the next offset. The total counts only memories you may read. Every readable memory is gated one by one, so a page bounds the answer, not that work.',
    MCP_LIST_PAGE_SHAPE,
    async ({ limit, offset }) => {
      // #9340 (cor:api:120:04): an offset past the shared bound is refused before any read, as amalit_list_nodes does.
      const pastBound = listOffsetRefusal(offset);
      if (pastBound) return refusalResult(pastBound);
      // Spec 026 / D-2026-05-21-003: amalit_list_memories is advisory — it
      // works without an active App. When auth.appId is unset but
      // auth.userId is set (multi-App OAuth caller without selection),
      // getMemoryAccess unions memory access across the user's
      // accessible Apps. No requireAppScope() gate on purpose.
      if (!auth.clientId && !auth.appId && !auth.userId) return refusalResult('Not authenticated.');

      // Effective access level per memory. The App/org access map is
      // personal-free by design, so fold in personal-key reads and the
      // caller's own personal/private memories separately below.
      const accessMap = await getMemoryAccess(db, auth);
      const levels = new Map<string, string>(accessMap);
      for (const id of await memoryAccessRules().personalKeyReach.reach({ db, caller: auth })) levels.set(id, 'READ_ONLY');

      // #282: a user's own personal/private memories are reachable per-node via
      // canReadMemory but absent from the access map — so without this they
      // can't be *discovered* over MCP, the CLI-vs-MCP asymmetry #282 reported.
      // Fold them in here for a user. The personal-key read-only fold above is separate.
      // canReadMemory / canWriteToMemory
      // are the canonical gates, so the listing can never disagree with what
      // amalit_get_node allows — including per-App isolation for app-scoped personal
      // rows and the spec-034 free-standing owner-only case.
      if (auth.userId) {
        const owned = await db.memory.findMany({
          where: {
            userId: auth.userId,
            class: { in: ['personal', 'private'] },
            deletedAt: null,
          },
          select: { id: true },
        });
        // Each memory is independent and keyed by a unique id, so run the gate
        // checks concurrently rather than as a serial 2N+1 round-trip when a
        // user owns many personal memories. The synchronous `levels.set`
        // between awaits is race-free: the ids are distinct, so no two
        // callbacks ever touch the same key.
        await Promise.all(
          owned.map(async ({ id }) => {
            if (levels.has(id)) return;
            if (!(await canReadMemory(db, auth, id))) return;
            levels.set(id, (await canWriteToMemory(db, auth, id)) ? 'READ_WRITE' : 'READ_ONLY');
          }),
        );
      }
      // #6352: the personal memories shared with a person acting as themselves, listed as the owner's own are: the
      // row gate already decided each (App scope included), and the write gate gives the level a writer share earns.
      // #6958: in one batch each: the shares and the grantee's memberships are read once, whatever their number.
      const sharedIds = new Set(await readableSharedMemoryIds(db, auth, { access: accessMap }));
      const unleveled = [...sharedIds].filter((id) => !levels.has(id));
      const writableShared = await filterWritableMemoryIds(db, auth, unleveled, { access: accessMap });
      for (const id of unleveled) levels.set(id, writableShared.has(id) ? 'READ_WRITE' : 'READ_ONLY');

      // Surface the active scope so a narrow list isn't silently mistaken for
      // "no access" (#282; also the #187/#190 dual-namespace confusion) — an
      // App-Key session is intentionally narrower than a user session.
      let scope: string;
      if (auth.appId) {
        // #7902: no registered context kind is a fault (the slot `ownerKinds` is filled at boot), never a line that
        // names the App by its id; scopeTools.ts answers the same way (#7755). A registered kind that finds no row for
        // the session's own App (`urnOf` is asked with `includeRemoved`, so a row hard-deleted under a live session) falls
        // back to that id, which is the caller's own, as scopeTools.ts does for an owner it cannot name (#8164 item 1).
        const contextKind = contextOwnerKind();
        if (!contextKind) throw new OwnerKindMissingError(CONTEXT_COLUMN);
        const appUrn = (await contextKind.urnOf({ db, id: auth.appId, includeRemoved: true })) ?? null;
        const who = appUrn ? safeEmitEntityUrnV2('app', appUrn) : auth.appId;
        scope = auth.userId
          ? `Scope: user · active App ${who} — this App's agent memories + org-readable memories + your personal memories and those shared with you, scoped to this App.`
          : `Scope: App key · ${who} (App-scoped) — this App's accessible memories; a user-owned App key also reads its owner's personal memories and personal shares in this App or free-standing. Private and organization-owned memory access remains restricted.`;
      } else if (auth.userId) {
        scope = `Scope: user · no active App — the union across your Apps + org-readable memories + all your personal memories and those shared with you. Select one with amalit_set_active_app to narrow the view.`;
      } else {
        scope = `Scope: ${auth.clientId ?? 'authenticated caller'}.`;
      }

      if (levels.size === 0) {
        return textResult(`${scope}\n\nNo memories accessible. Subscribe to an agent with memories first.`);
      }

      const memoryIds = [...levels.keys()];
      // #9340: the URN is unique, so its code-unit order is a total order and a walk of the offsets shows every memory once.
      const allMemories = (await db.memory.findMany({
        where: { id: { in: memoryIds } },
        select: { id: true, urn: true, name: true, data: true, schema: true, class: true },
      })).sort((a, b) => (a.urn < b.urn ? -1 : a.urn > b.urn ? 1 : 0));

      // #339, #6936, #7952: the displayed level MUST equal what mutating ops enforce (cor:dmo:050:13: managing an Agent covers
      // editing its system memory, for an organization's ADMINs as for its OWNERs). getMemoryAccess, which `levels` is
      // built from, tops out at READ_ONLY for an org-readable row and never encodes the write gate's own grants (a
      // platform ADMIN/OWNER's bypass, an Agent's manager), nor its refusals (an Agent's definition, #6715, an install
      // memory). So every non-personal row is asked of the write gate itself, for every caller on the caller's own auth
      // context, whatever level the map gave it: that label is set from the answer in both directions. One batch:
      // filterWritableMemoryIds loads the rows, the Agent definitions and the caller's App reach once and reuses this access
      // map, so the statement count does not grow with the rows.
      // Personal/private rows keep the strict-ownership level the owned fold above already computed via canWriteToMemory.
      const isSuperWriter = !!auth.roles?.includes('ADMIN') || !!auth.roles?.includes('OWNER'); // the vector-index lines below
      const asked = allMemories.filter((m) => m.class !== 'personal' && m.class !== 'private');
      if (asked.length > 0) {
        const writable = await filterWritableMemoryIds(db, auth, asked.map((m) => m.id), { access: accessMap });
        for (const m of asked) levels.set(m.id, writable.has(m.id) ? 'READ_WRITE' : 'READ_ONLY');
      }

      // #358: a manager's line `Vector index: N indexed, N waiting, N failed`. Every memory the caller can write is gated
      // first (the field's own manage gate: nothing is said about a memory the caller does not manage), then the managed,
      // indexed ones are scanned, 50 to a grouped statement, so no statement grows with the list and none is left
      // without its line. A failure leaves the lines off and never fails the listing.
      // #9340: only the page's rows are shown, so only the page's rows get a vector-index line.
      const page = pageOfList(allMemories, limit, offset);
      if (page.pastEnd) return textResult(`${scope}\n\n${pastEndLine(page, 'memories')}`);
      const askable = page.rows.filter((m) => {
        const isPersonal = m.class === 'personal' || m.class === 'private';
        return levels.get(m.id) === 'READ_WRITE' || (isSuperWriter && !isPersonal);
      });
      let vectorIndexOf = new Map<string, { indexed: number; waiting: number; failed: number }>();
      try {
        vectorIndexOf = await vectorIndexForList(scopeCtx(), askable.map((m) => m.id));
      } catch (err) {
        console.warn('[amalit_list_memories] vector index lines skipped:', err);
      }

      const lines = page.rows.map((m) => {
        const isPersonal = m.class === 'personal' || m.class === 'private';
        const writable = levels.get(m.id) === 'READ_WRITE';
        const level = writable ? 'read-write' : 'read-only';
        // Tag personal/private rows so it's clear *why* an otherwise-private
        // memory shows up (it's the caller's own); knowledge/app/group rows
        // keep the bare `(level)` form they've always had.
        const cls = isPersonal ? `${m.class}, ${sharedIds.has(m.id) ? 'shared with you, ' : ''}` : '';
        const head = `- **${safeEmitEntityUrnV2('memory', m.urn)}** — ${m.name} (${cls}${level})`;
        // Free-form metadata bag (no server-side semantics). Surfaced
        // read-only on its own indented line, only when non-null so the
        // listing stays scannable — mirrors amalit_get_node's `Data: <json>`
        // idiom. Writing `data` is a GraphQL-only path: the MCP surface has
        // no memory-mutation tool (memories are created/edited via
        // createMemory / updateMemory). MCP also bypasses encryption (#206),
        // but `data` is plaintext-by-design metadata, so there's no
        // decrypt-parity gap to bridge here.
        // #725 — surface the property schema read-only for discovery (which
        // collections + typed fields this memory declares), so an agent knows
        // what objectType/where to query. Authoring stays GraphQL-only.
        const dataLine = m.data != null ? `\n  data: ${JSON.stringify(m.data)}` : '';
        const schemaLine = m.schema != null ? `\n  schema: ${JSON.stringify(m.schema)}` : '';
        const vi = vectorIndexOf.get(m.id);
        const vectorLine = vi ? `\n  Vector index: ${vi.indexed} indexed, ${vi.waiting} waiting, ${vi.failed} failed` : '';
        return `${head}${dataLine}${schemaLine}${vectorLine}`;
      });

      const note = cutLineOf(page);
      return textResult(`${scope}\n\n${page.total} accessible memories:\n\n${lines.join('\n')}${note ? `\n${note}` : ''}`);
    },
  );
}
