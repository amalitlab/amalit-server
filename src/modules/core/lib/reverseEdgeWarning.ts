import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { safeEdgeUrnV2 } from '../../../shared/lib/urnEmit.js';

export const REVERSE_EDGE_CODE = 'edge.create.reverse-exists';
export const REVERSE_EDGE_TEXT = 'A link with the same name already points in the opposite direction.';
export type ReverseEdgeWarning = { code: typeof REVERSE_EDGE_CODE; text: string; edgeUrn: string };

/** Bound a post-commit read: an unavailable or timed-out gate never fails the write (cor:agt:110:02 rule 7). */
export const REVERSE_EDGE_READ_TIMEOUT_MS = 4000;
export const REVERSE_EDGE_MAX_WAIT_MS = 1000;
export async function reverseEdgeWarning(
  db: PrismaClient, sourceId: string, targetId: string, name: string | null | undefined,
  saved: { memoryId: string; loc: string },
  readableMemories: (tx: Prisma.TransactionClient) => Promise<string[]>,
  canRead: (tx: Prisma.TransactionClient, edgeId: string, memoryId: string) => Promise<boolean>,
): Promise<ReverseEdgeWarning | null> {
  if (!name) return null;
  try {
    return await db.$transaction(async tx => {
      // Each SQL statement and the entire advisory transaction have a deadline.
      // The timeout can omit advice; it cannot change the already committed write.
      await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
      const readable = await readableMemories(tx);
      if (!readable.length) return null;
      const deadline = Date.now() + 3000;
      let after: { loc: string; id: string } | undefined;
      for (;;) {
        if (Date.now() >= deadline) throw new Error('advisory budget');
        const page = await tx.edge.findMany({
          // This is the same memory-access filter used by edgeQueries.edge. The
          // per-edge gate below still rechecks the edge and both endpoints.
          where: { sourceId: targetId, targetId: sourceId, name, deletedAt: null,
            memoryId: { in: readable }, NOT: { memoryId: saved.memoryId, loc: saved.loc },
            ...(after ? { OR: [{ loc: { gt: after.loc } }, { loc: after.loc, id: { gt: after.id } }] } : {}) },
          orderBy: [{ loc: 'asc' }, { id: 'asc' }], take: 64,
          select: { id: true, memoryId: true, loc: true, memory: { select: { urn: true, deletedAt: true } } },
        });
        for (const edge of page) {
          if (Date.now() >= deadline) throw new Error('advisory budget');
          if (edge.memory.deletedAt || !await canRead(tx, edge.id, edge.memoryId)) continue;
          return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) };
        }
        if (page.length < 64) return null;
        const last = page[page.length - 1];
        after = { id: last.id, loc: last.loc };
      }
    }, { maxWait: REVERSE_EDGE_MAX_WAIT_MS, timeout: REVERSE_EDGE_READ_TIMEOUT_MS });
  } catch {
    // Fixed structured event only: never put errors or inaccessible addresses in logs.
    console.warn(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    return null;
  }
}

/**
 * #6948 (cor:dmo:060:03, cor:agt:110:02; cap V105): the reverse-link advice of the writers other than the two #6762
 * doors (node writes that carry links, mergeNodes, mergeMemories, renaming a link).
 *
 * A writer passes only the links its call made NEW (no live link with the same source, target and exact name just
 * before the call); a node write that replaces its whole set reads the old set in its own transaction for that. Here:
 * - a link with no name, or a self-link, never warns;
 * - a link that a live link outside this call's new set already duplicates (same source, target and exact name) is
 *   not new and does not count;
 * - a reverse link that is itself new in this call is not named (a pair a merge moves with both its ends);
 * - only links the caller may read are named or counted; deleted links and links in deleted memories never are.
 * At most five items per operation, ordered by the reverse link's loc, then id, each named once: up to five are all
 * named; with more, the first four are named and the fifth item is `edge.create.reverse-more` (no URN, no count).
 * One transaction and one time limit cover the whole call; a fault or a timeout gives no advice and never touches the
 * committed write (rule 7).
 */
export const REVERSE_EDGE_MORE_CODE = 'edge.create.reverse-more';
export const REVERSE_EDGE_MORE_TEXT = 'More links in this call have a link with the same name in the opposite direction. Only the first ones are named.';
export type ReverseEdgeMoreWarning = { code: typeof REVERSE_EDGE_MORE_CODE; text: string };
export type ReverseEdgeAdvice = ReverseEdgeWarning | ReverseEdgeMoreWarning;
export const REVERSE_EDGE_ADVICE_CAP = 5;
/** A link the call made new, as stored: its endpoints, its exact name and its address. */
export interface NewLink { sourceId: string; targetId: string; name: string | null; memoryId: string; loc: string }
export type NewLinkLookup = (links: NewLink[]) => Promise<ReverseEdgeAdvice[]>;

const at = (memoryId: string, loc: string) => `${memoryId}\u0000${loc}`;
const triple = (sourceId: string, targetId: string, name: string) => `${sourceId}\u0000${targetId}\u0000${name}`;

export async function reverseEdgeWarnings(
  db: PrismaClient, newLinks: readonly NewLink[],
  readableMemories: (tx: Prisma.TransactionClient) => Promise<string[]>,
  canRead: (tx: Prisma.TransactionClient, edgeId: string, memoryId: string) => Promise<boolean>,
): Promise<ReverseEdgeAdvice[]> {
  const seen = new Set<string>();
  const links: Array<NewLink & { name: string }> = [];
  for (const link of newLinks) {
    if (!link.name || link.sourceId === link.targetId) continue;
    const key = triple(link.sourceId, link.targetId, link.name);
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(link as NewLink & { name: string });
  }
  if (!links.length) return [];
  const created = new Set(newLinks.map(link => at(link.memoryId, link.loc)));
  try {
    return await db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
      const deadline = Date.now() + 3000;
      const readable = await readableMemories(tx);
      if (!readable.length) return [];
      // A live link outside this call's new set with the same source, target and exact name: the link is not new.
      const duplicated = new Set((await tx.edge.findMany({
        where: { deletedAt: null, OR: links.map(l => ({ sourceId: l.sourceId, targetId: l.targetId, name: l.name })) },
        select: { sourceId: true, targetId: true, name: true, memoryId: true, loc: true },
      })).filter(e => !created.has(at(e.memoryId, e.loc))).map(e => triple(e.sourceId, e.targetId, e.name ?? '')));
      const counted = links.filter(l => !duplicated.has(triple(l.sourceId, l.targetId, l.name)));
      if (!counted.length) return [];
      const named: ReverseEdgeWarning[] = [];
      let after: { loc: string; id: string } | undefined;
      for (;;) {
        if (Date.now() >= deadline) throw new Error('advisory budget');
        const page = await tx.edge.findMany({
          // The memory-access filter of edgeQueries.edge; canRead rechecks the edge and both endpoints.
          where: { deletedAt: null, memoryId: { in: readable },
            OR: counted.map(l => ({ sourceId: l.targetId, targetId: l.sourceId, name: l.name })),
            ...(after ? { AND: [{ OR: [{ loc: { gt: after.loc } }, { loc: after.loc, id: { gt: after.id } }] }] } : {}) },
          orderBy: [{ loc: 'asc' }, { id: 'asc' }], take: 64,
          select: { id: true, memoryId: true, loc: true, memory: { select: { urn: true, deletedAt: true } } },
        });
        for (const edge of page) {
          if (Date.now() >= deadline) throw new Error('advisory budget');
          if (created.has(at(edge.memoryId, edge.loc)) || edge.memory.deletedAt) continue;
          if (!await canRead(tx, edge.id, edge.memoryId)) continue;
          named.push({ code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) });
          if (named.length > REVERSE_EDGE_ADVICE_CAP) break;
        }
        if (named.length > REVERSE_EDGE_ADVICE_CAP || page.length < 64) break;
        const last = page[page.length - 1];
        after = { id: last.id, loc: last.loc };
      }
      if (named.length <= REVERSE_EDGE_ADVICE_CAP) return named;
      return [...named.slice(0, REVERSE_EDGE_ADVICE_CAP - 1), { code: REVERSE_EDGE_MORE_CODE, text: REVERSE_EDGE_MORE_TEXT }];
    }, { maxWait: REVERSE_EDGE_MAX_WAIT_MS, timeout: REVERSE_EDGE_READ_TIMEOUT_MS });
  } catch {
    // Fixed structured event only: never put errors or inaccessible addresses in logs.
    console.warn(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    return [];
  }
}

/** #6948: the MCP rendering, after the result's own text: one block per item, a URN only on a named link. */
export function renderReverseEdgeAdvice(advice: readonly ReverseEdgeAdvice[]): string {
  return advice.map(w => `\n\nWarning [${w.code}]: ${w.text}${'edgeUrn' in w ? `\n  ${w.edgeUrn}` : ''}`).join('');
}

// Key advice by the returned object, never a reusable caller context. #6948: a list, since one write can name several.
const results = new WeakMap<object, ReverseEdgeAdvice[]>();
export function attachReverseEdgeWarning(result: object, warning: ReverseEdgeAdvice): void {
  results.set(result, [...results.get(result) ?? [], warning]);
}
export function attachReverseEdgeWarnings(result: object, warnings: readonly ReverseEdgeAdvice[]): void {
  for (const warning of warnings) attachReverseEdgeWarning(result, warning);
}
export function takeReverseEdgeWarnings(result: object): ReverseEdgeAdvice[] {
  const warnings = results.get(result) ?? [];
  results.delete(result);
  return warnings;
}

/**
 * #6948: node writes are collected per GraphQL operation (the mutation's response key), because a bulk write returns
 * many nodes and the cap and the time limit are per operation. The writer records after its commit; the response
 * runs one lookup per operation whose write did not fail. Keyed by the request's Context; reset per request.
 */
const recorded = new WeakMap<object, Map<string, { links: NewLink[]; lookup: NewLinkLookup }>>();
export function resetNewLinkWarnings(ctx: object): void {
  recorded.delete(ctx);
}
export function recordNewLinks(ctx: object, path: string, links: readonly NewLink[], lookup: NewLinkLookup): void {
  if (!links.length) return;
  let perRequest = recorded.get(ctx);
  if (!perRequest) { perRequest = new Map(); recorded.set(ctx, perRequest); }
  const entry = perRequest.get(path);
  if (entry) entry.links.push(...links);
  else perRequest.set(path, { links: [...links], lookup });
}
export async function responseNewLinkWarnings(
  ctx: object, failed: ReadonlySet<string>,
): Promise<Array<{ path: string } & ReverseEdgeAdvice>> {
  const perRequest = recorded.get(ctx);
  recorded.delete(ctx);
  const out: Array<{ path: string } & ReverseEdgeAdvice> = [];
  for (const [path, entry] of perRequest ?? []) {
    if (failed.has(path)) continue;
    for (const warning of await entry.lookup(entry.links)) out.push({ path, ...warning });
  }
  return out;
}
