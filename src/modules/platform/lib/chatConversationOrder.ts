/**
 * #3405: deterministic conversation order for chat starts and the fallback re-route.
 *
 * Spec: hrn:node:hadronmemory.com:specs:cor:cht:020:01 step 1 (ruling 0127), and the
 * order the re-route walks under cor:cht:030:02 step 3.
 *
 * Order is by `loc`, compared on UTF-16 code units in application code (`<` on JS
 * strings). It is never the database collation or a locale compare, so the answer is
 * the same on any Postgres collation and on a published snapshot's array order.
 */

type ConversationNode = { loc: string; data?: unknown; seq?: number | null };

const flags = (n: ConversationNode) => (n.data as Record<string, unknown> | null | undefined) ?? {};

/** Code-unit `loc` order. Returns a new array; the input is not reordered. */
export function byLocCodeUnits<T extends { loc: string }>(nodes: readonly T[]): T[] {
  return [...nodes].sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
}

/**
 * Historical #4039 author order: `Node.seq` ascending, nulls last, ties by code-unit loc.
 * #6196 no longer uses this order for chat selection or routing.
 */
export function byAuthorOrder<T extends { loc: string; seq?: number | null }>(nodes: readonly T[]): T[] {
  return [...nodes].sort((a, b) => {
    const as = a.seq ?? null;
    const bs = b.seq ?? null;
    if (as !== bs) {
      if (as === null) return 1;
      if (bs === null) return -1;
      return as - bs;
    }
    return a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0;
  });
}

/** #6196 QEL: top-level conversations in code-unit URN order (loc shares one memory prefix). */
export function topLevelConversations<T extends { loc: string; seq?: number | null }>(nodes: readonly T[]): T[] {
  return byLocCodeUnits(nodes.filter((n) => n.loc.startsWith('conversations:') && n.loc.split(':').length === 2));
}

/** Neither setup nor fallback. */
export function isOrdinaryConversation(n: ConversationNode): boolean {
  const d = flags(n);
  return d.isSetup !== true && d.isFallback !== true;
}

function pickSetupOrFallback<T extends ConversationNode>(ordered: readonly T[]): T | null {
  return ordered.find((n) => flags(n).isSetup === true)
    ?? ordered.find((n) => flags(n).isFallback === true)
    ?? null;
}

/**
 * #4037 (cor:cht:030:02 Q8a): the conversation a completed chat with nowhere else to go moves to: the first conversation
 * flagged fallback in URN order. One flagged both setup and fallback counts as setup (ruling 0127), so it is not a target.
 */
export function pickFallbackConversation<T extends ConversationNode>(nodes: readonly T[]): T | null {
  return topLevelConversations(nodes).find((n) => flags(n).isFallback === true && flags(n).isSetup !== true) ?? null;
}

/** True when this conversation node carries an entry condition (`data.entryCondition`, #4039 D7). */
export function hasEntryCondition(n: ConversationNode): boolean {
  const c = flags(n).entryCondition;
  return c !== undefined && c !== null;
}

/**
 * #6196 (cor:cht:020:02): scan every top-level conversation in URN order, including setup and fallback.
 * An absent condition holds. When none holds, use setup, then fallback, then null. A condition error propagates.
 * Selection does not skip a conversation without stages; the caller refuses it with CONVERSATION_HAS_NO_STAGES.
 */
export async function pickEntryConversation<T extends ConversationNode>(
  nodes: readonly T[],
  holds: (conversation: T) => Promise<boolean>,
): Promise<T | null> {
  const ordered = topLevelConversations(nodes);
  for (const n of ordered) {
    if (!hasEntryCondition(n) || await holds(n)) return n;
  }
  return pickSetupOrFallback(ordered);
}
