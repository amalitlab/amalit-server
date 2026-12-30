import { GraphQLError } from 'graphql';

/**
 * The one definition of how a `<field>Page` sibling sizes its page (cor:api:120:04, #2213 S1, #2212 A2): an
 * omitted or null limit pages at 20; 0 is count-only; a negative limit is 0; a limit over 200 is served as 200,
 * never a refusal. Shared by the resolvers (`pageArgs`) and by complexity admission (`admissionComplexity.ts`),
 * so the work admission charges for is the work the resolver does and the two cannot drift apart.
 */
export const PAGE_ARGS_DEFAULT = 20;
export const PAGE_ARGS_MAX = 200;

/** How many rows a stated `limit` actually reads. */
export function pageTake(limit: number | null | undefined): number {
  return Math.min(PAGE_ARGS_MAX, Math.max(0, limit ?? PAGE_ARGS_DEFAULT));
}

/** The `take` and `skip` of a `<field>Page` sibling, from its size arguments. A negative or omitted offset is 0. */
export function pageArgs(args: { limit?: number | null; offset?: number | null }): { take: number; skip: number } {
  return { take: pageTake(args.limit), skip: Math.max(0, args.offset ?? 0) };
}

/** `{ items, total, hasMore }`: hasMore is whether rows remain past this page. */
export function pageEnvelope<T>(items: T[], total: number, skip: number) {
  return { items, total, hasMore: skip + items.length < total };
}

/** Code-unit order, never a locale collation: the same order in every process and every locale. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The code of the refusal for a provider reply that has a row without a usable id (#8567). */
export const PAGE_ROW_KEY_INVALID = 'PAGE_ROW_KEY_INVALID';

/**
 * The key of one row of a provider reply (#8567): a non-empty string, or a safe integer (an integer past 2^53 is refused: two distinct ids parse to one number), which GraphQL serves as the string of the
 * same digits for an `ID!` field (so `7` and `'7'` are one id). A missing, null, empty or other-typed key is refused: several
 * such rows would otherwise collapse into one and `total` and `hasMore` would leave rows out unseen (cor:api:120:04). The error
 * carries no row content: the reply belongs to the provider.
 */
function rowKey(raw: unknown): string {
  if (typeof raw === 'string' && raw !== '') return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return String(raw);
  throw new GraphQLError('The provider returned a row without a usable id, so its list cannot be paged.', {
    extensions: { code: PAGE_ROW_KEY_INVALID },
  });
}

/**
 * A page of rows a provider tool or an upstream server returned (#8411, #8378): the rows keyed by an id that is meant to be
 * unique, every key checked BEFORE anything is paged (so `limit: 0` and every page of one reply answer alike, #8567), a duplicate
 * key dropped before anything is counted so `total` and the pages agree, then ordered by that key in code-unit order, then
 * sliced. The tool's own order can differ between two calls and each page request makes a fresh call, so the kept row of a
 * duplicate is the first in THIS request's order: when the tool repeats a key with different content, which copy is served can
 * differ between two requests. A tool that keeps its keys unique is unaffected. A bad key throws {@link PAGE_ROW_KEY_INVALID}.
 */
export function pageOfKeyedRows<T>(rows: readonly T[], keyOf: (row: T) => unknown, args: { limit?: number | null; offset?: number | null }) {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = rowKey(keyOf(row));
    if (!byKey.has(key)) byKey.set(key, row);
  }
  const ordered = [...byKey.entries()].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, row]) => row);
  const { take, skip } = pageArgs(args);
  return pageEnvelope(ordered.slice(skip, skip + take), ordered.length, skip);
}
