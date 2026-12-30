import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { safeEdgeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { remedyLine, remedyOf } from './nodeAdviceRemedy.js';

export const REVERSE_EDGE_CODE = 'edge.create.reverse-exists';
export const REVERSE_EDGE_TEXT = 'A link with the same name already points in the opposite direction.';
export const REVERSE_EDGE_REMEDY = remedyOf('edge.create.reverse-exists');
export type ReverseEdgeWarning = { code: typeof REVERSE_EDGE_CODE; text: string; remedy: string; edgeUrn: string };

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
        // The readable set travels as ONE array parameter: Postgres caps bind parameters at 32,767, and an
        // `IN (...)` list spends one per id. One ordered query keeps "the first by loc" over the whole set (#7342).
        const page = await tx.$queryRaw<{ id: string; memoryId: string; loc: string; urn: string; deletedAt: Date | null }[]>`
          SELECT e.id, e.memory_id AS "memoryId", e.loc, m.urn, m.deleted_at AS "deletedAt"
          FROM edges e JOIN memories m ON m.id = e.memory_id
          WHERE e.source_id = ${targetId} AND e.target_id = ${sourceId} AND e.name = ${name} AND e.deleted_at IS NULL
            AND e.memory_id = ANY(${readable}::text[])
            AND NOT (e.memory_id = ${saved.memoryId} AND e.loc = ${saved.loc})
            AND (${after ? after.loc : null}::text IS NULL OR (e.loc, e.id) > (${after ? after.loc : null}::text, ${after ? after.id : null}::text))
          ORDER BY e.loc ASC, e.id ASC LIMIT 64`;
        for (const edge of page) {
          if (Date.now() >= deadline) throw new Error('advisory budget');
          if (edge.deletedAt || !await canRead(tx, edge.id, edge.memoryId)) continue;
          return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, remedy: REVERSE_EDGE_REMEDY, edgeUrn: safeEdgeUrnV2(edge.urn, edge.loc) };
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
export const REVERSE_EDGE_MORE_REMEDY = remedyOf('edge.create.reverse-more');
export type ReverseEdgeMoreWarning = { code: typeof REVERSE_EDGE_MORE_CODE; text: string; remedy: string };
export type ReverseEdgeAdvice = ReverseEdgeWarning | ReverseEdgeMoreWarning;
export const REVERSE_EDGE_ADVICE_CAP = 5;
/**
 * A link the call wrote, as stored: its endpoints, its exact name and its address. `heldIn` names the memories of the
 * links with the same source, target and exact name that the source held before the call; the lookup decides from the
 * caller's reads whether they mean the link is not new (hadron-internal#152).
 */
export interface WrittenLink { sourceId: string; targetId: string; name: string | null; memoryId: string; loc: string; heldIn?: readonly string[] }
/** Whether the caller may read a link that had its row and both ends in these memories. */
export type CanReadHeldLink = (tx: Prisma.TransactionClient, memories: { edge: string; source: string; target: string }) => Promise<boolean>;
export type WrittenLinkLookup = (links: WrittenLink[]) => Promise<ReverseEdgeAdvice[]>;

/**
 * #6948: a call that made more new links than this gives no advice: the lookup is skipped, with its own fixed event, as
 * a lookup that timed out gives none (the spec's "the search stops after a few seconds"). It keeps a large merge's
 * lookup inside the bind-parameter limit and its own time limit, and bounds what a writer collects.
 */
export const REVERSE_EDGE_LINK_LIMIT = 500;
export const REVERSE_EDGE_SKIPPED_EVENT = JSON.stringify({ event: 'edge.create.reverse_warning.skipped' });
const UNAVAILABLE_EVENT = JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' });
/** A gate that could not answer for an earlier link: one fixed event, no id, name or link text (the log must not carry what the advice hides). */
export const REVERSE_EDGE_GATE_UNANSWERED_EVENT = JSON.stringify({ event: 'edge.create.reverse_warning.gate_unanswered' });
const DROPPED_EVENT = JSON.stringify({ event: 'edge.create.reverse_warning.dropped' });

const at = (memoryId: string, loc: string) => `${memoryId}\u0000${loc}`;
const triple = (sourceId: string, targetId: string, name: string) => `${sourceId}\u0000${targetId}\u0000${name}`;
/** #6948: one outgoing link of a known source as (target, exact name). A link with no name keys apart from every name. */
export const linkKey = (targetId: string, name: string | null) => name === null ? `${targetId}\u0001` : `${targetId}\u0000${name}`;

/**
 * #6948: the live outgoing links of a node, read in the write's transaction before it changes them: per
 * {@link linkKey}, the memories that hold one. It judges nothing: a caller's read gate must not run inside the write
 * (the advice is read-only and best effort: a gate fault or a slow gate inside the write's transaction would fail or delay
 * a write the advice must never touch, cor:agt:110:02 rule 7; the gate runs after the commit, in
 * {@link reverseEdgeWarnings}'s own transaction).
 *
 * It does not run `edge()`'s own checks on a link: `edge()` resolves its ref before reading the row, and the earlier
 * link is read here by id already (a live row, `deletedAt: null`), so the one check left is the memory gate, which
 * {@link alreadyReadable} asks afterwards (hadron-internal#165, BLIND F3).
 */
export async function liveOutgoingLinks(tx: Prisma.TransactionClient, sourceNodeId: string): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  for (const edge of await tx.edge.findMany({
    where: { sourceId: sourceNodeId, deletedAt: null }, select: { targetId: true, name: true, memoryId: true },
  })) {
    const key = linkKey(edge.targetId, edge.name);
    const memories = held.get(key);
    if (!memories) held.set(key, [edge.memoryId]);
    else if (!memories.includes(edge.memoryId)) memories.push(edge.memoryId);
  }
  return held;
}

/**
 * hadron-internal#152 (cor:agt:110:02 rule 6): the links of `links` the caller could already read before the call, so
 * they are not new to them. Judged once per combination of memories; a gate that cannot be answered counts the earlier
 * link as unreadable and logs {@link REVERSE_EDGE_GATE_UNANSWERED_EVENT}. A gate that fails with a database error inside
 * this transaction leaves the transaction aborted (Postgres refuses every later statement in it), so the lookup's next
 * query throws and the whole call gives no advice (`unavailable` event): that is the documented answer, not a fault to
 * repair here (hadron-internal#165).
 */
async function alreadyReadable(
  tx: Prisma.TransactionClient, links: readonly WrittenLink[], readable: ReadonlySet<string>,
  canReadHeld: CanReadHeldLink, deadline: number,
): Promise<Set<WrittenLink>> {
  const held = links.filter(l => l.heldIn?.length);
  if (!held.length) return new Set();
  const memoryOf = new Map((await tx.node.findMany({
    where: { id: { in: [...new Set(held.flatMap(l => [l.sourceId, l.targetId]))] } }, select: { id: true, memoryId: true },
  })).map(n => [n.id, n.memoryId]));
  const answers = new Map<string, boolean>();
  const known = new Set<WrittenLink>();
  for (const link of held) {
    const source = memoryOf.get(link.sourceId);
    const target = memoryOf.get(link.targetId);
    if (!source || !target) continue;
    for (const edge of link.heldIn!) {
      if (!readable.has(edge)) continue;
      const key = `${edge}\u0000${source}\u0000${target}`;
      let answer = answers.get(key);
      if (answer === undefined) {
        if (Date.now() >= deadline) throw new Error('advisory budget');
        answer = await canReadHeld(tx, { edge, source, target }).catch(() => {
          console.warn(REVERSE_EDGE_GATE_UNANSWERED_EVENT);
          return false;
        });
        answers.set(key, answer);
      }
      if (answer) { known.add(link); break; }
    }
  }
  return known;
}

/**
 * #6948: the links a merge re-pointed, as they stand after the whole merge committed (a later phase can still move or
 * drop one). Ids past {@link REVERSE_EDGE_LINK_LIMIT} mean the merge is too large for advice. Never fails the merge: a
 * fault logs the fixed event and gives none.
 */
export async function movedLinksAfterMerge(db: Pick<PrismaClient, 'edge'>, ids: readonly string[]): Promise<WrittenLink[]> {
  if (!ids.length) return [];
  if (ids.length > REVERSE_EDGE_LINK_LIMIT) {
    console.warn(REVERSE_EDGE_SKIPPED_EVENT);
    return [];
  }
  try {
    return await db.edge.findMany({
      where: { id: { in: [...ids] }, deletedAt: null },
      select: { sourceId: true, targetId: true, name: true, memoryId: true, loc: true },
    });
  } catch {
    console.warn(UNAVAILABLE_EVENT);
    return [];
  }
}

export async function reverseEdgeWarnings(
  db: PrismaClient, writtenLinks: readonly WrittenLink[],
  readableMemories: (tx: Prisma.TransactionClient) => Promise<string[]>,
  canRead: (tx: Prisma.TransactionClient, edgeId: string, memoryId: string) => Promise<boolean>,
  canReadHeld: CanReadHeldLink,
): Promise<ReverseEdgeAdvice[]> {
  const seen = new Set<string>();
  const links: Array<WrittenLink & { name: string }> = [];
  for (const link of writtenLinks) {
    if (!link.name || link.sourceId === link.targetId) continue;
    const key = triple(link.sourceId, link.targetId, link.name);
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(link as WrittenLink & { name: string });
  }
  if (!links.length) return [];
  // Links the source did not hold are new whatever the caller reads, so too many of them skip the lookup outright.
  // So do too many it held: each costs a node lookup and gate calls before anything else is judged (#165).
  if (links.filter(l => !l.heldIn?.length).length > REVERSE_EDGE_LINK_LIMIT
    || writtenLinks.filter(l => l.heldIn?.length).length > REVERSE_EDGE_LINK_LIMIT) {
    console.warn(REVERSE_EDGE_SKIPPED_EVENT);
    return [];
  }
  try {
    return await db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
      const readable = await readableMemories(tx);
      if (!readable.length) return [];
      const deadline = Date.now() + 3000; // started after the gate read, as #6762's single-link lookup does
      const known = await alreadyReadable(tx, writtenLinks, new Set(readable), canReadHeld, deadline);
      const made = links.filter(l => !known.has(l));
      if (!made.length) return [];
      if (made.length > REVERSE_EDGE_LINK_LIMIT) {
        console.warn(REVERSE_EDGE_SKIPPED_EVENT);
        return [];
      }
      const created = new Set(writtenLinks.filter(link => !known.has(link)).map(link => at(link.memoryId, link.loc)));
      // A live link outside this call's new set with the same source, target and exact name: the link is not new. Only a
      // link the caller may read counts (#7327): a hidden same-name link must not suppress the advice, or the advice
      // would tell the caller that one exists (rule 7 of cor:agt:110:02: a link whose gate is not answered is left out).
      const duplicateRows = await tx.edge.findMany({
        where: { deletedAt: null, memoryId: { in: readable }, OR: made.map(l => ({ sourceId: l.sourceId, targetId: l.targetId, name: l.name })) },
        select: { id: true, sourceId: true, targetId: true, name: true, memoryId: true, loc: true },
      });
      const duplicated = new Set<string>();
      for (const e of duplicateRows) {
        if (created.has(at(e.memoryId, e.loc))) continue;
        const key = triple(e.sourceId, e.targetId, e.name ?? '');
        if (duplicated.has(key)) continue;
        if (Date.now() >= deadline) throw new Error('advisory budget');
        if (await canRead(tx, e.id, e.memoryId)) duplicated.add(key);
      }
      const counted = made.filter(l => !duplicated.has(triple(l.sourceId, l.targetId, l.name)));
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
          named.push({ code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, remedy: REVERSE_EDGE_REMEDY, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) });
          if (named.length > REVERSE_EDGE_ADVICE_CAP) break;
        }
        if (named.length > REVERSE_EDGE_ADVICE_CAP || page.length < 64) break;
        const last = page[page.length - 1];
        after = { id: last.id, loc: last.loc };
      }
      if (named.length <= REVERSE_EDGE_ADVICE_CAP) return named;
      return [...named.slice(0, REVERSE_EDGE_ADVICE_CAP - 1), { code: REVERSE_EDGE_MORE_CODE, text: REVERSE_EDGE_MORE_TEXT, remedy: REVERSE_EDGE_MORE_REMEDY }];
    }, { maxWait: REVERSE_EDGE_MAX_WAIT_MS, timeout: REVERSE_EDGE_READ_TIMEOUT_MS });
  } catch {
    // Fixed structured event only: never put errors or inaccessible addresses in logs.
    console.warn(UNAVAILABLE_EVENT);
    return [];
  }
}

/** #6948: the MCP rendering, after the result's own text: one block per item, a URN only on a named link. */
export function renderReverseEdgeAdvice(advice: readonly ReverseEdgeAdvice[]): string {
  return advice.map(w => `\n\nWarning [${w.code}]: ${w.text}${'edgeUrn' in w ? `\n  ${w.edgeUrn}` : ''}${remedyLine(w.remedy)}`).join('');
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
const recorded = new WeakMap<object, Map<string, { links: WrittenLink[]; lookup: WrittenLinkLookup }>>();
export function resetNewLinkWarnings(ctx: object): void {
  recorded.delete(ctx);
}
export function recordNewLinks(ctx: object, path: string, links: readonly WrittenLink[], lookup: WrittenLinkLookup): void {
  if (!links.length) return;
  let perRequest = recorded.get(ctx);
  if (!perRequest) { perRequest = new Map(); recorded.set(ctx, perRequest); }
  const entry = perRequest.get(path);
  if (entry) entry.links.push(...links);
  else perRequest.set(path, { links: [...links], lookup });
}
/**
 * #7327: how many operations' lookups run at once (one transaction each). A different limit from the five items per
 * operation and the twenty per response: a document with many aliased node writes would otherwise open one lookup
 * transaction per alias at the same moment and compete for the pool.
 */
export const REVERSE_EDGE_LOOKUP_CONCURRENCY = 4;
/**
 * #7327: the response's shared time for starting lookups. A lookup that cannot start before it ends is dropped (its
 * operation carries no advice, cor:agt:110:02 rule 7) and is never retried after the response; a lookup that has
 * started keeps its own time limit. A response therefore waits at most this budget plus one lookup's own limit
 * (REVERSE_EDGE_READ_TIMEOUT_MS), and a dropped lookup logs the fixed dropped event, never a path or an error.
 */
export const REVERSE_EDGE_RESPONSE_START_BUDGET_MS = 4000;
export async function responseNewLinkWarnings(
  ctx: object, failed: ReadonlySet<string>,
): Promise<Array<{ path: string } & ReverseEdgeAdvice>> {
  const perRequest = recorded.get(ctx);
  recorded.delete(ctx);
  const todo = [...perRequest ?? []].filter(([path]) => !failed.has(path));
  const startBy = Date.now() + REVERSE_EDGE_RESPONSE_START_BUDGET_MS;
  const perPath: Array<Array<{ path: string } & ReverseEdgeAdvice>> = todo.map(() => []);
  let next = 0;
  // A small pool: at most REVERSE_EDGE_LOOKUP_CONCURRENCY lookups in flight, each with its own time limit, so a
  // response waits for at most its slowest few. Results are kept in operation order.
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= todo.length) return;
      if (Date.now() >= startBy) { console.warn(DROPPED_EVENT); return; }
      const [path, entry] = todo[i];
      try {
        perPath[i] = (await entry.lookup(entry.links)).map(warning => ({ path, ...warning }));
      } catch {
        // A warning never fails the call (cor:agt:110:02 rule 7): this operation carries none, the others still answer.
        console.warn(UNAVAILABLE_EVENT);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(REVERSE_EDGE_LOOKUP_CONCURRENCY, todo.length) }, worker));
  return perPath.flat();
}
