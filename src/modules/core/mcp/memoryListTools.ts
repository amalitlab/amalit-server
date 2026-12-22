/**
 * `hadron_list_memories` (#7499, PR 2 of 4: moved from the composition's MCP server). A personal App key's reach comes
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
import { contextOwnerKind } from '../lib/ownerKinds.js';
import { canReadMemory, canWriteToMemory, filterWritableMemoryIds, getMemoryAccess, readableSharedMemoryIds } from './access-control.js';
import { mcpScopeCtx } from './callContext.js';
import { refusalResult } from './toolError.js';
import { safeEmitEntityUrnV2 } from './urnResolution.js';

export function registerMemoryListTools(server: AmalitMcpServer, { auth }: { auth: AuthContext }): void {
  const scopeCtx = (): Context => mcpScopeCtx(auth);

  // ── hadron_list_memories ──────────────────────────────────────────────────────

  server.tool(
    'hadron_list_memories',
    'List all memories this caller has access to, with URN and access level (read-only or read-write).',
    {},
    async () => {
      // Spec 026 / D-2026-05-21-003: hadron_list_memories is advisory — it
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
      // hadron_get_node allows — including per-App isolation for app-scoped personal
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
        const appUrn = (await contextOwnerKind()?.urnOf({ db, id: auth.appId, includeRemoved: true })) ?? null;
        const who = appUrn ? safeEmitEntityUrnV2('app', appUrn) : auth.appId;
        scope = auth.userId
          ? `Scope: user · active App ${who} — this App's agent memories + org-readable memories + your personal memories and those shared with you, scoped to this App.`
          : `Scope: App key · ${who} (App-scoped) — this App's accessible memories; a user-owned App key also reads its owner's personal memories and personal shares in this App or free-standing. Private and organization-owned memory access remains restricted.`;
      } else if (auth.userId) {
        scope = `Scope: user · no active App — the union across your Apps + org-readable memories + all your personal memories and those shared with you. Select one with hadron_set_active_app to narrow the view.`;
      } else {
        scope = `Scope: ${auth.clientId ?? 'authenticated caller'}.`;
      }

      if (levels.size === 0) {
        return textResult(`${scope}\n\nNo memories accessible. Subscribe to an agent with memories first.`);
      }

      const memoryIds = [...levels.keys()];
      const memories = await db.memory.findMany({
        where: { id: { in: memoryIds } },
        select: { id: true, urn: true, name: true, data: true, schema: true, class: true },
      });

      // #339, #6936: the displayed level MUST equal what mutating ops enforce. getMemoryAccess, which `levels` is built
      // from, tops out at READ_ONLY for an org-readable row and never encodes what the write gate grants: a platform
      // ADMIN/OWNER's bypass, and equally the manager of an Agent (an organization ADMIN or OWNER) over its system
      // memory (cor:dmo:050:13). So every non-personal row still below READ_WRITE is asked of the write gate itself,
      // for every caller, on the caller's own auth context: a hand-copied role check here would label a row
      // read-write while every write into it is refused (the bypass does not reach an Agent's definition, #6715),
      // or read-only while the manager's write succeeds. (cor:dmo:050:13: managing an Agent covers editing its system
      // memory, for an organization's ADMINs as for its OWNERs.)
      // Personal/private rows keep the strict-ownership level the owned fold above already computed via canWriteToMemory.
      // In one batch (Jamir BLIND delta P2-C on #6826, Peter's ruling): filterWritableMemoryIds loads the rows and the
      // Agent definitions once and reuses this access map, so an ordinary row costs no query of its own.
      // Read below, by the vector-index lines (a platform ADMIN/OWNER's non-personal rows are asked of the field's own
      // manage gate even when the write gate refused them); the label itself no longer depends on it.
      const isSuperWriter = !!auth.roles?.includes('ADMIN') || !!auth.roles?.includes('OWNER');
      const asked = memories.filter((m) =>
        levels.get(m.id) !== 'READ_WRITE' && m.class !== 'personal' && m.class !== 'private');
      // The label is only ever raised: a row `levels` already holds as READ_WRITE comes from getMemoryAccess, the same
      // predicates canWriteToMemory is built on, and listMemoriesWriteLabel6936.test.ts pins every caller kind's label
      // against the write gate, so there is no downward drift to correct.
      if (asked.length > 0) {
        for (const id of await filterWritableMemoryIds(db, auth, asked.map((m) => m.id), { access: accessMap })) levels.set(id, 'READ_WRITE');
      }

      // #358: a manager's line `Vector index: N indexed, N waiting, N failed`. Every memory the caller can write is gated
      // first (the field's own manage gate: nothing is said about a memory the caller does not manage), then the managed,
      // indexed ones are scanned, 50 to a grouped statement, so no statement grows with the list and none is left
      // without its line. A failure leaves the lines off and never fails the listing.
      const askable = memories.filter((m) => {
        const isPersonal = m.class === 'personal' || m.class === 'private';
        return levels.get(m.id) === 'READ_WRITE' || (isSuperWriter && !isPersonal);
      });
      let vectorIndexOf = new Map<string, { indexed: number; waiting: number; failed: number }>();
      try {
        vectorIndexOf = await vectorIndexForList(scopeCtx(), askable.map((m) => m.id));
      } catch (err) {
        console.warn('[hadron_list_memories] vector index lines skipped:', err);
      }

      const lines = memories.map((m) => {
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
        // listing stays scannable — mirrors hadron_get_node's `Data: <json>`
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

      return textResult(`${scope}\n\n${memories.length} accessible memories:\n\n${lines.join('\n')}`);
    },
  );
}
