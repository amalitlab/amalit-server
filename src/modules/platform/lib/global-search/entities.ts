/**
 * Per-entity search adapters. Each applies (a) its access scope and (b) the
 * field predicates the caller searched, fetches a capped candidate set, scores
 * each row in JS, and emits unified `GlobalSearchHit`s.
 *
 * Access scope per entity (non-admin):
 *   - Organization:    id ∈ orgIds
 *   - Memory / Node:   memoryId ∈ accessibleMemoryIds (admin: owner-only carve-out)
 *   - Agent / App:     organizationId ∈ orgIds  (App also: uninstalledAt = null)
 *   - AiServiceConfig: the id read's gate (#3917, aiConfigReadScope): org ADMIN+, a user-owned App/Agent's owner, platform admin for server-owned
 *   - User:            authenticated viewer only (parity with `searchUsers`)
 *
 * A worker session's credential (hadron-internal#207, cor:dmo:050:12, `principal.credentialOwner`) is bounded further by
 * the owner of its own App, AND-ed onto each scope above, so it only narrows:
 *   - Organization:    that organization, or a discoverable one (any signed-in caller finds it, a stranger included)
 *   - Memory / Node:   unchanged here: the accessible set the surface hands in is already the credential's
 *   - Agent:           the owner's Agents and those installed in a live App of it (`agentsOfAppOwnerWhere`)
 *   - App:             the owner's Apps
 *   - AiServiceConfig: the owner's own configs, and those of its Apps and Agents; never a server's
 *   - User:            a live member of the owner organization; for a person, that person
 *   - AgentTask:       tasks of the owner's Apps
 *
 * Encryption: only Node `content` is ciphertext on encrypted memories
 * (`name`/`loc`/`description` stay plaintext — see `nodeCrypto.ts`), so the
 * `content` predicate is guarded to non-encrypted memories and emits a degraded
 * note; every other field is searchable everywhere.
 *
 * Spec: cor:api:050:02
 */

import { GraphQLError } from 'graphql';
import { COMMENT_NODE_TYPE } from '../../../core/lib/comments/index.js';
import { escapePrismaLikePattern } from '../../../core/lib/literalLocPrefix.js';
import { searchContains, searchStartsWith } from '../../../../shared/integrations/db/provider.js';
import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import {
  bestMatch,
  urnMatchTier,
  urnSearchVariants,
  type FieldCandidate,
} from './match.js';
import { emitEntityUrnV2, emitNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { ANY_SCHEME_PATTERN, urnPrefix } from '../../../../shared/lib/urnScheme.js';
import type { GlobalSearchHit, SearchEntityType, SearchField, SearchPrincipal } from './types.js';
import { userUrn } from '../../../auth/lib/userHandle.js';
import { canSeeUserPersonalFields, type UserVisibilityCtx } from '../../../auth/lib/auth/userVisibility.js';
import { getMemberOrgIds } from '../../../auth/lib/auth/memberOrgIds.js';
import { foreignIdentityScopedMemoryFilter } from '../../../core/lib/auth/memoryOwnership.js';
import { discoverableOrgWhere } from '../../../auth/lib/orgDiscoverability.js';
import { aiConfigReadScope } from '../aiConfigReadScope.js';
import { aiConfigOwnerKey, loadAiConfigOwners, type AiConfigOwnerRef } from '../aiConfigOwner.js';
import { composeAiConfigUrn } from '../entityRef/aiConfigRef.js';
import { AGENT_TASK_URN_PREFIX, servedAgentTaskUrn } from '../agentTasks/taskUrn.js';
import { agentsOfAppOwnerWhere, type CredentialAppOwnerWhere } from '../auth/sessionCredentialReach.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';

type AnyWhere = Record<string, unknown>;

export interface AdapterCtx {
  db: PrismaClient;
  principal: SearchPrincipal;
  /** Raw, trimmed query. */
  q: string;
  /** URN term with any `hrn:<type>:` prefix stripped. */
  urnTerm: string;
  /** The fields actually being searched (post-sniff or explicit). */
  fields: Set<SearchField>;
  /** Max candidate rows to fetch per entity before scoring. */
  cap: number;
  /** Sink for reduced-fidelity notes. */
  degraded: string[];
}

// ── Scope helpers ──────────────────────────────────────────────────────────

// org-scope narrowing (issue #463): when `orgScopeId` is set, AND it onto the
// access scope so it can only ever *narrow*, never widen (the Memory + Node
// slices; the org-rooted slices are confined via `orgIds` instead). When unset,
// the base `where` is returned untouched — no empty-`AND` wrapper.

/** Memory scope as a Memory `where` (used by the Memory slice + encrypted count). */
function memoryScopeWhere(p: SearchPrincipal): AnyWhere {
  const base: AnyWhere =
    p.accessibleMemoryIds !== null
      ? { id: { in: p.accessibleMemoryIds } }
      // Admin: everything except OTHER users' personal/private (034 carve-out)
      // AND other users' user-owned memories (spec 047 strict ownership).
      : {
          NOT: foreignIdentityScopedMemoryFilter(p.viewerUserId),
        };
  const scoped = p.leaveOutWhere ? { AND: [base, { NOT: p.leaveOutWhere }] } : base;
  return p.orgScopeId ? { AND: [scoped, { organizationId: p.orgScopeId }] } : scoped;
}

/** Memory scope projected onto a Node `where`. */
function nodeScopeWhere(p: SearchPrincipal): AnyWhere {
  const base: AnyWhere =
    p.accessibleMemoryIds !== null
      ? { memoryId: { in: p.accessibleMemoryIds } }
      : {
          memory: {
            NOT: foreignIdentityScopedMemoryFilter(p.viewerUserId),
          },
        };
  const scoped = p.leaveOutWhere ? { AND: [base, { memory: { NOT: p.leaveOutWhere } }] } : base;
  return p.orgScopeId ? { AND: [scoped, { memory: { organizationId: p.orgScopeId } }] } : scoped;
}

/**
 * hadron-internal#207: the credential's owner bound for each kind but Memory and Node, as a `where` to AND onto the kind's
 * scope; `{}` for a caller that is not a credential. A credential with no owner never reaches an adapter (`globalSearch`).
 */
const ownerBound = {
  organization: (o: CredentialAppOwnerWhere): Prisma.OrganizationWhereInput =>
    // A discoverable organization stays: any signed-in caller finds it, so it is nothing the holder's membership adds.
    o.organizationId ? { OR: [{ id: o.organizationId }, discoverableOrgWhere()] } : discoverableOrgWhere(),
  agent: (o: CredentialAppOwnerWhere): Prisma.AgentWhereInput => agentsOfAppOwnerWhere(o),
  app: (o: CredentialAppOwnerWhere): Prisma.AppWhereInput => o,
  aiServiceConfig: (o: CredentialAppOwnerWhere): Prisma.AiServiceConfigWhereInput => ({
    OR: [...(o.organizationId ? [{ organizationId: o.organizationId }] : []), { app: o }, { agent: o }],
  }),
  user: (o: CredentialAppOwnerWhere): Prisma.UserWhereInput =>
    'ownerUserId' in o ? { id: o.ownerUserId } : { memberships: { some: { organizationId: o.organizationId, ...LIVE_ORG_MEMBERSHIP } } },
};

function credentialBound<K extends keyof typeof ownerBound>(p: SearchPrincipal, kind: K): ReturnType<(typeof ownerBound)[K]> | AnyWhere {
  return p.credentialOwner ? ownerBound[kind](p.credentialOwner) as ReturnType<(typeof ownerBound)[K]> : {};
}

// ── Predicate builders ──────────────────────────────────────────────────────

function pkPred(q: string): AnyWhere {
  return { id: q };
}

/**
 * #6385: Prisma's string filters compile to LIKE/ILIKE without escaping, so `_`, `%` and `\` in a term would act as a
 * pattern and match rows that can never match (they then spend the capped fetch). A term is a literal substring
 * (cor:api:050:01): every predicate below takes the RAW term and escapes it HERE, once, after the URN variants are built.
 */
const literal = escapePrismaLikePattern;

function urnPreds(column: string, urnTerm: string): AnyWhere[] {
  return urnSearchVariants(urnTerm).map((v) => searchContains(column, literal(v)) as AnyWhere);
}

function textPred(column: string, q: string): AnyWhere {
  return searchContains(column, literal(q)) as AnyWhere;
}

/**
 * The whole value, case-insensitively. Prisma compiles an insensitive `equals` to ILIKE, so the term is escaped (`literal`):
 * an address with `_` matches itself and a `%` or `_` in the term is a character, not a pattern.
 */
function emailEquals(q: string): AnyWhere {
  return { email: { equals: literal(q), mode: 'insensitive' } };
}
function handleEquals(q: string): AnyWhere {
  return { handle: { equals: literal(q), mode: 'insensitive' } };
}

/**
 * A substring of memory.urn + ':' + loc is either wholly inside one column,
 * or crosses their separator. Try every separator of the normalized query as
 * that boundary: the memory must END with the left half and loc START with
 * the right half. No assumption about how many leading atoms were supplied.
 * Two-sided boundaries join the direct loc predicates; memory-only and
 * one-sided matches fill unused slots separately in searchNodes. Memory URNs
 * may still store the legacy double-colon spelling; loc is single-colon. Final scoring uses the shared
 * URN emitter.
 */
function nodeUrnPreds(urnTerm: string): { direct: AnyWhere[]; broad: AnyWhere[] } {
  const term = urnTerm.replace(/:+/g, ':');
  const direct: AnyWhere[] = [textPred('loc', term)];
  const broad: AnyWhere[] = [{ memory: { OR: urnPreds('urn', term) } }];
  for (let i = 0; i < term.length; i++) {
    if (term[i] !== ':') continue;
    const memoryTail = term.slice(0, i);
    const locHead = term.slice(i + 1);
    for (const variant of urnSearchVariants(memoryTail)) {
      // One-sided splits are real URN substrings, but can match an entire
      // memory or every loc prefix. Like #301, they must not flood the cap
      // before direct matches; keep them in the remaining-slot pool.
      (memoryTail && locHead ? direct : broad).push({ AND: [
        { memory: { urn: { endsWith: literal(variant), mode: 'insensitive' } } },
        { loc: { startsWith: literal(locHead), mode: 'insensitive' } },
      ] });
    }
  }
  return { direct, broad };
}

/**
 * Compute a node's full + bare canonical URN. `full` (hrn:node:…) is for
 * display; `bare` (root:mem:loc) is what we tier-match the urnTerm against, so
 * a node-URN query is anchored on the WHOLE URN — not just the loc, which would
 * false-match the same loc tail in unrelated memories. Returns null on a
 * malformed memory URN rather than crashing the whole search.
 */
function nodeUrnPair(memUrn: string | null | undefined, loc: string): { full: string; bare: string } | null {
  if (!memUrn) return null;
  try {
    const full = emitNodeUrnV2(memUrn, loc);
    const prefix = urnPrefix('node');
    return { full, bare: full.startsWith(prefix) ? full.slice(prefix.length) : full };
  } catch {
    return null;
  }
}

/**
 * v2 entity URN with the serve-on-failure fallback the search must not crash on:
 * an un-v2-able stored bare urn falls back to the raw stored value (mirrors the
 * old `canonicalUrn` try/catch posture).
 */
function safeEntityUrn(type: 'org' | 'memory' | 'agent' | 'app', bareUrn: string): string {
  try {
    return emitEntityUrnV2(type, bareUrn);
  } catch {
    return bareUrn;
  }
}

// ── Adapters ────────────────────────────────────────────────────────────────

async function searchOrganizations(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (preds.length === 0) return [];

  // Spec 048: `isVisible` was dropped with the auto-personal org — every org is
  // now a real (listable) org. #610 (cor:acl:080:02): a NON-admin discovers own
  // member orgs OR any org with a public footprint (`discoverableOrgWhere`), so a
  // non-member can find a public org — hence NO early-return on empty orgIds.
  //   - non-admin (`orgIds !== null`): own member orgs OR any discoverable org.
  //   - admin (`orgIds === null`): every org (a superset of the above).
  const orgScope: Prisma.OrganizationWhereInput =
    principal.orgIds !== null
      ? { OR: [{ id: { in: principal.orgIds } }, discoverableOrgWhere()] }
      : {};

  const rows = await ctx.db.organization.findMany({
    where: {
      AND: [orgScope, credentialBound(principal, 'organization'), { deletedAt: null }, { OR: preds }],
    } as Prisma.OrganizationWhereInput,
    select: { id: true, urn: true, name: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'organization',
      id: r.id,
      urn: safeEntityUrn('org', r.urn),
      name: r.name,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.id,
    });
  }
  return hits;
}

async function searchMemories(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];

  const rows = await ctx.db.memory.findMany({
    where: {
      AND: [memoryScopeWhere(principal), { deletedAt: null }, { OR: preds }],
    } as Prisma.MemoryWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'memory',
      id: r.id,
      urn: safeEntityUrn('memory', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: r.id,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

async function searchNodes(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  // #5169: identifier predicates (pk, the direct node-URN/loc matches, name) and text predicates (description,
  // content) are fetched apart, identifiers first; see the candidate fetch below.
  const identifierPreds: AnyWhere[] = [];
  const textPreds: AnyWhere[] = [];
  if (fields.has('pk')) identifierPreds.push(pkPred(q));
  let broadUrnPreds: AnyWhere[] = [];
  if (fields.has('urn')) {
    const urnPredicates = nodeUrnPreds(urnTerm);
    identifierPreds.push(...urnPredicates.direct);
    broadUrnPreds = urnPredicates.broad;
  }
  if (fields.has('name')) identifierPreds.push(textPred('name', q));
  if (fields.has('description')) textPreds.push(textPred('description', q));
  if (fields.has('content')) {
    // content is ciphertext on encrypted memories → restrict to plaintext rows.
    textPreds.push({ AND: [textPred('content', q), { memory: { isEncrypted: false } }] });
  }
  if (identifierPreds.length === 0 && textPreds.length === 0) return [];

  if (fields.has('content')) {
    const encCount = await ctx.db.memory.count({
      where: { AND: [memoryScopeWhere(principal), { deletedAt: null }, { isEncrypted: true }] } as Prisma.MemoryWhereInput,
    });
    if (encCount > 0) {
      ctx.degraded.push(
        `Content search skipped ${encCount} encrypted ${encCount === 1 ? 'memory' : 'memories'} — substring search cannot read encrypted content. Use semantic search (nodeSearch / amalit_find_nodes).`,
      );
    }
  }

  // Build select conditionally — `content: false` inside a Prisma select is
  // non-idiomatic; only add `content` when it's actually searched.
  const nodeSelect: Prisma.NodeSelect = {
    id: true,
    name: true,
    description: true,
    loc: true,
    memoryId: true,
    memory: { select: { urn: true, organizationId: true, isEncrypted: true } },
  };
  if (fields.has('content')) nodeSelect.content = true;

  // #1586: direct node-field and two-sided boundary matches take candidate slots
  // before memory-only and one-sided matches. A large memory whose address
  // contains a word must not crowd out a node named that word.
  // #5169 (cor:api:050:03): within the direct matches, the identifier candidates
  // (pk, direct node-URN/loc, name) take slots before the text candidates
  // (description, content), so more content mentions than the cap cannot crowd
  // out the node whose loc or name the query is. Each tier fills only the
  // remaining slots, so the total fetched/scored node budget stays ctx.cap (not
  // cap per tier), and every tier runs under the same scope, deleted and comment
  // filters. Scoring is unchanged: only which rows reach it.
  const rows: Prisma.NodeGetPayload<{ select: typeof nodeSelect }>[] = [];
  for (const tier of [identifierPreds, textPreds, broadUrnPreds]) {
    if (tier.length === 0 || rows.length >= ctx.cap) continue;
    const tierRows = await ctx.db.node.findMany({
      where: {
        // #1608 (cor:dmo:110:08) — global search is content only; comments are
        // searched by asking for them (findNodes contentScope COMMENTS/ALL).
        AND: [
          nodeScopeWhere(principal), { deletedAt: null }, { nodeType: { not: COMMENT_NODE_TYPE } },
          ...(rows.length > 0 ? [{ id: { notIn: rows.map((row) => row.id) } }] : []),
          { OR: tier },
        ],
      } as Prisma.NodeWhereInput,
      select: nodeSelect,
      take: ctx.cap - rows.length,
    });
    rows.push(...tierRows);
  }

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const np = nodeUrnPair(r.memory?.urn, r.loc);
    // Tier the urn match against the WHOLE node URN, not the loc — so a broad
    // loc-tail SQL prefilter hit in an unrelated memory scores 0 and is dropped.
    const urnTier = np ? urnMatchTier(np.bare, urnTerm) : 0;
    // Only score content when the memory is non-encrypted (matches the predicate).
    const contentVal =
      fields.has('content') && r.memory && !r.memory.isEncrypted
        ? ((r as { content?: string | null }).content ?? null)
        : null;
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: np?.bare ?? r.loc, tier: urnTier },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'content', value: contentVal },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'node',
      id: r.id,
      urn: np?.full ?? null,
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: r.memoryId,
      organizationId: r.memory?.organizationId ?? null,
    });
  }
  return hits;
}

async function searchAgents(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];
  if (principal.orgIds !== null && principal.orgIds.length === 0) return [];

  const scope: AnyWhere[] = [{ deletedAt: null }, { OR: preds }, credentialBound(principal, 'agent')];
  if (principal.orgIds !== null) {
    scope.push({ organizationId: { in: principal.orgIds } });
  }
  // Exclude other users' PERSONAL (creator-only draft) agents — mirrors the
  // Organization.agents resolver, which applies this carve-out by viewer
  // identity REGARDLESS of admin, so admin global search doesn't leak drafts.
  // #876 class sweep: same creator-keyed clause as Organization.agents — an
  // impersonated principal must not match the target's PERSONAL drafts.
  if (principal.viewerUserId && !principal.impersonationOrgId) {
    scope.push({ OR: [{ visibility: { not: 'PERSONAL' } }, { createdBy: principal.viewerUserId }] });
  } else {
    scope.push({ visibility: { not: 'PERSONAL' } });
  }

  const rows = await ctx.db.agent.findMany({
    where: { AND: scope } as Prisma.AgentWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'agent',
      id: r.id,
      urn: safeEntityUrn('agent', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

async function searchApps(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];
  if (principal.orgIds !== null && principal.orgIds.length === 0) return [];

  const rows = await ctx.db.app.findMany({
    where: {
      AND: [
        principal.orgIds !== null ? { organizationId: { in: principal.orgIds } } : {},
        credentialBound(principal, 'app'),
        { deletedAt: null },
        { uninstalledAt: null }, // active rows only (021 FR-028 partial-unique URN)
        { OR: preds },
      ],
    } as Prisma.AppWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'app',
      id: r.id,
      urn: safeEntityUrn('app', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

/** The most gated configs the URN leg reads per search; a URN is computed, so it is matched here, not in SQL. */
const AICONF_URN_SCAN_MAX = 2000;
const AICONF_URN_PREFIX = urnPrefix('aiconf');

/**
 * #3917: AiServiceConfig search. Every leg (urn, name, pk) sits behind the id
 * read's gate (`aiConfigReadScope`, the filter form of `requireAiConfigOwnerAdmin`),
 * applied in the candidate query so an unreadable config neither ranks, counts
 * toward `total`, nor takes a cap slot (cor:api:050:02/03; cor:urn:010:01 V63).
 * The URN is computed (cor:urn:010:01 point 3), so the urn leg composes it for
 * the gated rows and matches that.
 */
async function searchAiServiceConfigs(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const wantUrn = fields.has('urn');
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (preds.length === 0 && !wantUrn) return [];

  const scope = await aiConfigReadScope(ctx.db, {
    viewerUserId: principal.viewerUserId,
    isPlatformAdmin: principal.isPlatformAdmin,
    orgIds: principal.orgIds,
    orgScopeId: principal.orgScopeId,
    impersonationOrgId: principal.impersonationOrgId,
  });
  if (!scope) return [];
  const readable: Prisma.AiServiceConfigWhereInput = { AND: [scope, credentialBound(principal, 'aiServiceConfig')] };

  // AiServiceConfig has NO deletedAt (hard-deleted) — no soft-delete filter.
  const select = {
    id: true,
    name: true,
    organizationId: true,
    appId: true,
    agentId: true,
    hadronServerId: true,
    app: { select: { organizationId: true } },
    agent: { select: { organizationId: true } },
  } satisfies Prisma.AiServiceConfigSelect;
  type Row = Prisma.AiServiceConfigGetPayload<{ select: typeof select }>;

  const byId = new Map<string, Row>();
  if (preds.length > 0) {
    const rows = await ctx.db.aiServiceConfig.findMany({
      where: { AND: [readable, { OR: preds }] } as Prisma.AiServiceConfigWhereInput,
      select,
      take: ctx.cap,
    });
    for (const r of rows) byId.set(r.id, r);
  }
  if (wantUrn) {
    const rows = await ctx.db.aiServiceConfig.findMany({
      where: readable,
      select,
      orderBy: { id: 'asc' },
      take: AICONF_URN_SCAN_MAX + 1,
    });
    if (rows.length > AICONF_URN_SCAN_MAX) {
      rows.length = AICONF_URN_SCAN_MAX;
      ctx.degraded.push(`aiServiceConfig URN search read the first ${AICONF_URN_SCAN_MAX} readable configs only`);
    }
    for (const r of rows) byId.set(r.id, r);
  }
  const rows = [...byId.values()];

  const owners = await loadAiConfigOwners(
    ctx.db,
    rows.flatMap((r): AiConfigOwnerRef[] =>
      r.organizationId ? [{ ownerType: 'ORGANIZATION', ownerId: r.organizationId }]
      : r.appId ? [{ ownerType: 'APP', ownerId: r.appId }]
      : r.agentId ? [{ ownerType: 'AGENT', ownerId: r.agentId }]
      : r.hadronServerId ? [{ ownerType: 'HADRON_SERVER', ownerId: r.hadronServerId }]
      : [],
    ),
  );
  const urnOf = (r: Row): string | null => {
    const ref: AiConfigOwnerRef | null = r.organizationId ? { ownerType: 'ORGANIZATION', ownerId: r.organizationId }
      : r.appId ? { ownerType: 'APP', ownerId: r.appId }
      : r.agentId ? { ownerType: 'AGENT', ownerId: r.agentId }
      : r.hadronServerId ? { ownerType: 'HADRON_SERVER', ownerId: r.hadronServerId }
      : null;
    const info = ref ? owners.get(aiConfigOwnerKey(ref)) : undefined;
    if (!ref || !info) return null;
    // The reserved `server` root names THE SERVER ANSWERING: another server's config has no URN here.
    if (ref.ownerType === 'HADRON_SERVER') return info.current ? composeAiConfigUrn({ kind: 'server' }, r.name) : null;
    if (info.urn == null) return null;
    const kind = ref.ownerType === 'ORGANIZATION' ? 'org' : ref.ownerType === 'APP' ? 'app' : 'agent';
    return composeAiConfigUrn({ kind, urn: info.urn }, r.name);
  };

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const urn = urnOf(r);
    const candidates: FieldCandidate[] = [
      {
        field: 'urn',
        value: urn,
        tier: wantUrn && urn ? Math.max(urnMatchTier(urn.slice(AICONF_URN_PREFIX.length), urnTerm), urnMatchTier(urn, urnTerm)) as 0 | 1 | 2 | 3 : 0,
      },
      { field: 'name', value: r.name },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'aiServiceConfig',
      id: r.id,
      urn,
      name: r.name,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId ?? r.app?.organizationId ?? r.agent?.organizationId ?? null,
    });
  }
  return hits;
}

async function searchUsers(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  // Parity with the searchUsers query: authenticated viewer only.
  if (!principal.viewerUserId) return [];
  const wantName = fields.has('name');
  const wantPk = fields.has('pk');
  // A user's URN is hrn:user:<handle>, so URN matching is a match on the handle
  // column against the prefix-stripped urnTerm (#325).
  const wantUrn = fields.has('urn');
  if (!wantName && !wantPk && !wantUrn) return [];

  const preds: AnyWhere[] = [];
  if (wantPk) preds.push(pkPred(q));
  if (wantUrn) preds.push(...urnPreds('handle', urnTerm));
  if (wantName) {
    // The SQL matches only on the fields this viewer may see (cor:acl:070:01, :02), so a page of at most 20 holds the users who
    // matched on one of those. A handle and a GitHub username are public identifiers: any
    // substring. An email matches its whole value only, for every viewer (as the `users` query matches it). A name matches
    // for a platform admin and for a user who shares a live organization with the viewer; the viewer finds their own name
    // through that same arm, so a viewer with no live membership finds themself by handle or GitHub username only.
    preds.push(textPred('handle', q));
    preds.push(textPred('githubUsername', q));
    preds.push(emailEquals(q));
    if (principal.isPlatformAdmin) {
      preds.push(textPred('name', q));
    } else {
      // The viewer's live organizations, narrowed to the one shared org under impersonation: the same set the
      // `canSeeUserPersonalFields` check below uses, so the two cannot disagree.
      const viewerOrgIds = await getMemberOrgIds(ctx.db, principal.viewerUserId, principal.impersonationOrgId ?? undefined);
      preds.push({ AND: [textPred('name', q), { memberships: { some: { organizationId: { in: viewerOrgIds }, ...LIVE_ORG_MEMBERSHIP } } }] });
    }
  }

  const take = Math.min(ctx.cap, 20);
  const select = { id: true, name: true, handle: true, githubUsername: true, email: true } as const;
  // A fixed order, on columns every viewer may see (never `name` or `email`), so the page is the same page every time.
  const orderBy = [{ handle: 'asc' }, { id: 'asc' }] as const;
  const bound = [{ deletedAt: null }, credentialBound(principal, 'user')];
  // The rows the term names exactly (an id, a handle, a GitHub username, a whole email) come first, so a page of substring
  // matches that sorts ahead of them by handle cannot cut them off. The substring page then fills what is left.
  const exact: AnyWhere[] = [];
  if (wantPk) exact.push(pkPred(q));
  if (wantUrn) exact.push(...urnSearchVariants(urnTerm).map((v) => handleEquals(v)));
  if (wantName) exact.push(handleEquals(q), { githubUsername: { equals: literal(q), mode: 'insensitive' } }, emailEquals(q));
  const exactRows = exact.length === 0 ? [] : await ctx.db.user.findMany({
    where: { AND: [...bound, { OR: preds }, { OR: exact }] } as Prisma.UserWhereInput,
    select, orderBy: [...orderBy], take,
  });
  const restRows = take - exactRows.length <= 0 ? [] : await ctx.db.user.findMany({
    where: { AND: [...bound, { OR: preds }, { id: { notIn: exactRows.map((r) => r.id) } }] } as Prisma.UserWhereInput,
    select, orderBy: [...orderBy], take: take - exactRows.length,
  });
  const rows = [...exactRows, ...restRows];

  // #384: name/email are PII. For rows the viewer can't fully see (not a
  // co-member), drop name/email from BOTH the match candidates and the display
  // fallback — so a stranger can locate a user by handle/urn/githubUsername, or by typing the
  // whole email, but can't discover them by a name or a part of an email, or read back their real
  // name or the stored email. handle and githubUsername are public-ish identifiers and stay visible.
  // The SQL above already admits only rows that match on a field the viewer may see; this check
  // stays as the one rule for what a hit shows, and as a second line if the two ever drift.
  const visCtx: UserVisibilityCtx = {
    db: ctx.db,
    userId: principal.viewerUserId ?? undefined,
    roles: principal.isPlatformAdmin ? ['ADMIN'] : undefined,
    // Impersonation: judge name/email co-membership within the shared org only.
    impersonation: principal.impersonationOrgId
      ? { orgId: principal.impersonationOrgId }
      : undefined,
  };

  // Resolve visibility for all candidate rows concurrently (each may hit the DB
  // for a co-membership check); the helper memoizes the viewer's orgs per visCtx.
  const visById = new Map<string, boolean>();
  await Promise.all(rows.map(async (r) => visById.set(r.id, await canSeeUserPersonalFields(visCtx, r.id))));

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const canSee = visById.get(r.id) ?? false;
    const name = canSee ? r.name : null;
    const email = canSee ? r.email : null;
    const candidates: FieldCandidate[] = [
      // URN match tiers the handle against the urnTerm (the handle IS the slug).
      { field: 'urn', value: r.handle ?? '', tier: urnMatchTier(r.handle, urnTerm) },
      { field: 'name', value: name },
      { field: 'name', value: r.handle },
      { field: 'name', value: r.githubUsername },
      // An email is a candidate when the viewer may see it, or when the term IS the whole address (what the SQL admits it on).
      // The candidate is then the term itself, never the stored address. The hit's display below uses `email`, null when hidden.
      { field: 'name', value: email ?? (r.email && r.email.toLowerCase() === q.toLowerCase() ? q : null) },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'user',
      id: r.id,
      urn: userUrn(r.handle),
      // `email` is already null for non-visible rows, so this fallback can't leak.
      name: name ?? r.handle ?? r.githubUsername ?? email ?? null,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: null,
    });
  }
  return hits;
}

/** Added to a task's score on an exact handle match: above a tie with an exact title (tier 3 x name weight). */
const EXACT_HANDLE_BOOST = 0.5;

export const taskSearchLimits = {
  /** Distinct Apps examined per page. */
  page: 100,
  /** Stop once this many Apps are admitted: the per-entity candidate cap bounds what they can contribute. */
  admittedApps: 200,
  /** Hard safety bound on Apps examined (denied ones included), so a broad query by a stranger stays bounded. */
  maxScanned: 10_000,
};

/** The next page of at most `take` distinct App ids (ascending, after `after`) holding a task that matches. */
async function taskAppPage(db: PrismaClient, match: AnyWhere, after: string | null, take: number): Promise<{ appId: string }[]> {
  return db.agentTask.findMany({
    where: { AND: [match, after ? { appId: { gt: after } } : {}] } as Prisma.AgentTaskWhereInput,
    distinct: ['appId'],
    select: { appId: true },
    orderBy: { appId: 'asc' },
    take,
  });
}

/**
 * One admission walk (#3945, #6013): distinct App ids holding a task that matches `match`, in App-id order, kept when the
 * read gate admits them, until `limit` are admitted or the SHARED scan bound is spent. Both bounds are shared by the
 * direct and the broad walk (#6345 LOCAL F1/F2): the broad walk's `limit` is what the direct walk left of `admittedApps`,
 * and no page asks for more Apps than the scan bound has left, so a search admits at most `admittedApps` Apps and asks the
 * gate about at most `maxScanned`. Denied Apps never count against the admitted bound; only the scan bound stops a walk
 * that keeps finding denied Apps. Every App on a page is judged and counted, and admitted ones past `limit` are dropped.
 * `takes` (#6012) names the read-admitted Apps that may use one of the `limit` slots.
 */
async function admitTaskApps(
  db: PrismaClient,
  match: AnyWhere,
  verdict: (appId: string) => Promise<boolean>,
  budget: { scanned: number },
  limit: number,
  takes: (appIds: string[]) => Promise<ReadonlySet<string>>,
): Promise<string[]> {
  const admitted: string[] = [];
  let after: string | null = null;
  while (admitted.length < limit && budget.scanned < taskSearchLimits.maxScanned) {
    const take = Math.min(taskSearchLimits.page, taskSearchLimits.maxScanned - budget.scanned);
    const groups = await taskAppPage(db, match, after, take);
    const ok = await Promise.all(groups.map((g) => verdict(g.appId)));
    const passed = groups.filter((_, i) => ok[i]).map((g) => g.appId);
    const kept = await takes(passed);
    admitted.push(...passed.filter((id) => kept.has(id)));
    budget.scanned += groups.length;
    if (groups.length < take) break;
    after = groups[groups.length - 1]!.appId;
  }
  return admitted.slice(0, limit);
}

/** The scheme and type prefix a task URN query may carry; ignored like every other URN's (cor:api:050:01). */
const TASK_URN_PREFIX = new RegExp(`^${ANY_SCHEME_PATTERN}:+agenttask:+`, 'i');

/**
 * #3950: the URN term a task is matched against: the query with any `hrn:`/`urn:` scheme and the `agenttask` type
 * stripped (the legacy types are already stripped upstream by `urnSearchTerm`), its separators collapsed to one `:`.
 * It is compared with the BARE served URN `<root>:<slug>:<handle>`, as every other kind's urn is.
 *
 * Not lower-cased here (#5977): `urnMatchTier` lower-cases its term and every SQL predicate is case-insensitive.
 * Two cases (decided and pinned in #5977, F3): a scheme-qualified `hrn:agenttask:` / `urn:agenttask:` prefix is removed (cor:api:050 names the
 * scheme prefix; the type goes with it), and a bare `agenttask:<…>` term is NOT: it is searched as the text it is and matches only a urn that contains it.
 */
export function taskUrnTerm(urnTerm: string): string {
  return urnTerm.trim().replace(TASK_URN_PREFIX, '').replace(/:+/g, ':');
}

/** The bare form (`<root>:<slug>:<handle>`) of a served task URN; null when none is served. */
function bareTaskUrn(servedUrn: string | null): string | null {
  return servedUrn === null ? null : servedUrn.slice(AGENT_TASK_URN_PREFIX.length);
}

/**
 * #3950 (cor:api:050:01): the SQL pre-filter for a task URN substring, refined in JS against the served URN. The bare
 * served URN is `A + ':' + H`, the App's stored urn and the handle, and a handle holds no colon. So a substring either
 * lies inside H (the term has no colon), or crosses the A/H separator at the term's LAST colon (A ends with the left part,
 * H starts with the right part), or lies inside A. The first two are DIRECT; the third is App-only and BROAD: it fills only
 * the candidate slots the direct matches leave (the #3584 budget class,
 * hrn:node:hadronmemory.com:hadron-server:findings:computed-urn-substring-crosses-storage-boundary).
 * #6012: a row that cannot match must not take one of those capped slots. So the broad arm tests A for the WHOLE term,
 * trailing colon included (a term ending exactly at A's end is the direct arm's), and every part is escaped (#6385: by `textPred`/`urnPreds`
 * and `literal`, from the raw term) so that `_`, `%` and `\` match only themselves. Nor may a row that serves no URN at all: {@link servableTaskUrnApps}.
 */
function taskUrnPreds(term: string): { direct: AnyWhere[]; broad: AnyWhere[] } {
  if (term.length === 0) return { direct: [], broad: [] };
  const broad: AnyWhere[] = [{ app: { OR: urnPreds('urn', term) } }];
  const last = term.lastIndexOf(':');
  if (last === -1) return { direct: [textPred('handle', term)], broad };
  const appTail = term.slice(0, last);
  const handleHead = term.slice(last + 1);
  const direct: AnyWhere[] = urnSearchVariants(appTail).map((v) => ({
    AND: [
      v.length > 0 ? { app: { urn: { endsWith: literal(v), mode: 'insensitive' } } } : {},
      searchStartsWith('handle', literal(handleHead)) as AnyWhere,
    ],
  }));
  return { direct, broad };
}

/**
 * #6012: those of these Apps that can serve a task URN, the only ones a URN term may spend a capped slot on. An App whose
 * stored urn composes none serves none for any of its tasks. Decided by the composer itself, so the two cannot drift.
 */
async function servableTaskUrnApps(db: AdapterCtx['db'], appIds: string[]): Promise<string[]> {
  if (appIds.length === 0) return [];
  const apps = await db.app.findMany({ where: { id: { in: appIds } }, select: { id: true, urn: true } });
  return apps.filter((a) => servedAgentTaskUrn(a.urn, 'AT0') !== null).map((a) => a.id);
}

/**
 * #3945 (cor:api:050:02): tasks match on title and handle, both under `name` (case-insensitive substring), an exact
 * handle ranking first. #3950: and on the SERVED task URN under `urn` (separator-agnostic substring, scheme ignored), the
 * hit carrying that URN. The per-App read gate runs on every App BEFORE a task becomes a candidate, so an unreadable task
 * is indistinguishable from a missing one in hits, ranking and `total`, by name or by URN. No gate (MCP, a userless
 * caller) or neither `name` nor `urn` searched ⇒ nothing.
 */
async function searchAgentTasks(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, principal } = ctx;
  const gate = principal.taskReadGate;
  if (!gate || !(fields.has('name') || fields.has('urn'))) return [];
  const urnTerm = taskUrnTerm(ctx.urnTerm);
  const urn = fields.has('urn') ? taskUrnPreds(urnTerm) : { direct: [], broad: [] };
  const byName: AnyWhere[] = fields.has('name') ? [textPred('title', q), textPred('handle', q)] : [];
  const anyDirect = [...byName, ...urn.direct];
  if (anyDirect.length === 0 && urn.broad.length === 0) return [];
  const appScope: AnyWhere =
    principal.orgScopeId || principal.taskAppScope || principal.credentialOwner
      ? {
          app: {
            AND: [
              ...(principal.orgScopeId ? [{ organizationId: principal.orgScopeId }] : []),
              ...(principal.taskAppScope ? [principal.taskAppScope] : []),
              // hadron-internal#207: a credential's tasks are those of its own App's owner's Apps.
              ...(principal.credentialOwner ? [principal.credentialOwner] : []),
            ],
          },
        }
      : {};
  // #6013: admission is direct-first. Apps holding a direct candidate are admitted by their own walk; Apps matching on
  // the App part of the URN alone (broad) are walked only for the room the direct candidates leave, so a crowd of them
  // can never take an admitted-App slot from a direct match. Both walks share one scan bound and one verdict per App.
  const budget = { scanned: 0 };
  const verdicts = new Map<string, Promise<boolean>>();
  const verdict = (appId: string): Promise<boolean> => {
    let v = verdicts.get(appId);
    if (!v) {
      v = Promise.resolve()
        .then(() => gate(appId))
        .catch((e: unknown) => {
          // A typed refusal reads as denied (never a signal); a database or programming failure must not read as "not allowed".
          if (e instanceof GraphQLError) return false;
          throw e;
        });
      verdicts.set(appId, v);
    }
    return v;
  };
  const admit = (preds: AnyWhere[], limit: number, takes: (appIds: string[]) => Promise<ReadonlySet<string>>) =>
    admitTaskApps(ctx.db, { AND: [appScope, { OR: preds }] }, verdict, budget, limit, takes);
  // #6012: an App that can serve no URN uses a slot only for a title or handle match, which needs none.
  const takesDirect = async (appIds: string[]): Promise<ReadonlySet<string>> => {
    if (urn.direct.length === 0) return new Set(appIds);
    const servable = new Set(await servableTaskUrnApps(ctx.db, appIds));
    const rest = appIds.filter((id) => !servable.has(id));
    if (rest.length === 0 || byName.length === 0) return servable;
    const named = await taskAppPage(ctx.db, { AND: [appScope, { OR: byName }, { appId: { in: rest } }] }, null, rest.length);
    return new Set([...servable, ...named.map((g) => g.appId)]);
  };
  const takesBroad = async (appIds: string[]): Promise<ReadonlySet<string>> => new Set(await servableTaskUrnApps(ctx.db, appIds));

  const select = { id: true, handle: true, title: true, appId: true, app: { select: { organizationId: true, urn: true } } } as const;
  const admittedDirect = anyDirect.length > 0 ? await admit(anyDirect, taskSearchLimits.admittedApps, takesDirect) : [];
  const inDirect = { appId: { in: admittedDirect } };
  // #6012: the URN arm spends the fetch only on Apps that can serve a URN; a name match needs no URN.
  const servableDirect = urn.direct.length > 0 && admittedDirect.length > 0 ? { appId: { in: await servableTaskUrnApps(ctx.db, admittedDirect) } } : {};
  const direct: AnyWhere[] = urn.direct.length > 0 ? [...byName, { AND: [servableDirect, { OR: urn.direct }] }] : byName;
  const [exact, rows] = await Promise.all([
    fields.has('name') && admittedDirect.length > 0
      ? ctx.db.agentTask.findMany({
          where: { AND: [inDirect, appScope, { handle: { equals: literal(q), mode: 'insensitive' } }] } as Prisma.AgentTaskWhereInput,
          select,
          orderBy: { id: 'asc' },
          take: ctx.cap,
        })
      : Promise.resolve([]),
    admittedDirect.length > 0
      ? ctx.db.agentTask.findMany({
          where: { AND: [inDirect, appScope, { OR: direct }] } as Prisma.AgentTaskWhereInput,
          select,
          orderBy: { id: 'asc' },
          take: ctx.cap,
        })
      : Promise.resolve([]),
  ]);
  const fetched = new Map<string, (typeof rows)[number]>();
  for (const r of [...exact, ...rows]) if (!fetched.has(r.id)) fetched.set(r.id, r);
  // App-only URN matches fill only what the direct candidates left of the budget.
  const room = ctx.cap - fetched.size;
  // The broad walk skips every App the direct walk already judged (#6345 BLIND F2): an admitted one is fetched below
  // anyway and a denied one stays denied, so neither is gated or counted against the shared scan bound a second time.
  const judged = [...verdicts.keys()];
  const broadLimit = taskSearchLimits.admittedApps - admittedDirect.length;
  const admittedBroad =
    room > 0 && urn.broad.length > 0 && broadLimit > 0
      ? await admit(judged.length > 0 ? [{ AND: [{ appId: { notIn: judged } }, { OR: urn.broad }] }] : urn.broad, broadLimit, takesBroad)
      : [];
  // App-only hits come from every admitted App, the direct walk's included (#6345 BLIND F1): an App admitted for a direct
  // match keeps its App-only tasks for the room left.
  const admittedForBroad = [...admittedDirect, ...admittedBroad];
  if (room > 0 && urn.broad.length > 0 && admittedForBroad.length > 0) {
    const servable = { appId: { in: await servableTaskUrnApps(ctx.db, admittedForBroad) } };
    const broad = await ctx.db.agentTask.findMany({
      where: {
        AND: [{ appId: { in: admittedForBroad } }, appScope, servable, { OR: urn.broad }, { id: { notIn: [...fetched.keys()] } }],
      } as Prisma.AgentTaskWhereInput,
      select,
      orderBy: { id: 'asc' },
      take: room,
    });
    for (const r of broad) fetched.set(r.id, r);
  }

  const hits: GlobalSearchHit[] = [];
  for (const r of fetched.values()) {
    const servedUrn = r.handle === null ? null : servedAgentTaskUrn(r.app.urn, r.handle);
    const bare = bareTaskUrn(servedUrn);
    const m = bestMatch(
      [
        { field: 'name', value: r.title },
        { field: 'name', value: r.handle },
        // Matched against the served URN only (cor:urn:010:01's one emission): no served URN, no URN match.
        { field: 'urn', value: bare, tier: bare === null ? 0 : urnMatchTier(bare, urnTerm) },
      ],
      q,
      fields,
    );
    if (!m) continue;
    hits.push({
      entityType: 'agentTask',
      id: r.id,
      urn: servedUrn,
      name: r.title,
      description: null, // pinned for this slice
      matchedField: m.field,
      // An exact handle (ignoring case) outranks every other match, an exact title included (cor:api:050:02).
      score:
        fields.has('name') && r.handle !== null && r.handle.toLowerCase() === q.toLowerCase() ? m.score + EXACT_HANDLE_BOOST : m.score,
      memoryId: null,
      organizationId: r.app.organizationId,
      handle: r.handle,
    });
    if (hits.length >= ctx.cap) break;
  }
  return hits;
}

export const ADAPTERS: Record<SearchEntityType, (ctx: AdapterCtx) => Promise<GlobalSearchHit[]>> = {
  organization: searchOrganizations,
  memory: searchMemories,
  node: searchNodes,
  agent: searchAgents,
  app: searchApps,
  aiServiceConfig: searchAiServiceConfigs,
  user: searchUsers,
  agentTask: searchAgentTasks,
};
