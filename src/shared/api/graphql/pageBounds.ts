import { defaultFieldResolver, GraphQLError, type GraphQLResolveInfo } from 'graphql';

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

/**
 * How {@link pageOfFinishedList} breaks a tie the old field's order leaves: rows next to each other in the old answer that
 * {@link sameRun} calls equal are put in {@link tieKey} order (code units), and no other row moves.
 */
export type TieBreak<T> = { sameRun: (a: T, b: T) => boolean; tieKey: (row: T) => string };

/**
 * #9342 (cor:api:120:04): a page of a list a field already answered in full, for a `<field>Page` sibling that must give
 * exactly the old field's answer (the access lists of S6 of #2213). `null` or `undefined` stays itself (the field withheld the
 * list, or never had it); a list is cut into `{ items, total, hasMore }` with `total` its whole length. The page bounds the
 * ANSWER, not the work: the old field's read runs as before. Where its order has ties, {@link TieBreak} makes it total.
 */
export function pageOfFinishedList<T>(
  list: readonly T[] | null | undefined,
  args: { limit?: number | null; offset?: number | null } | null | undefined,
  tie?: TieBreak<T>,
) {
  if (list == null) return null;
  const ordered = tie ? breakTies(list, tie) : list;
  const { take, skip } = pageArgs(args ?? {});
  return pageEnvelope(ordered.slice(skip, skip + take), ordered.length, skip);
}

function breakTies<T>(list: readonly T[], { sameRun, tieKey }: TieBreak<T>): T[] {
  const out: T[] = [];
  for (let start = 0; start < list.length;) {
    let end = start + 1;
    while (end < list.length && sameRun(list[start]!, list[end]!)) end++;
    const run = list.slice(start, end);
    if (run.length > 1) run.sort((a, b) => compareCodeUnits(tieKey(a), tieKey(b)));
    out.push(...run);
    start = end;
  }
  return out;
}

/** The same instant: the tie a `createdAt`-ordered list leaves (`Date`, or the ISO string a serialized row carries). */
export const sameInstant = (a: Date | string | null | undefined, b: Date | string | null | undefined): boolean =>
  a != null && b != null && new Date(a).getTime() === new Date(b).getTime();

type FieldResolver = (parent: any, args: any, ctx: any, info: any) => unknown;

/**
 * #9342: the resolver of `<field>Page`, built on the old field itself: it asks `resolverOf()` for the old field's resolver AT
 * CALL TIME (so the one a module's guards wrapped, the metadata-record guard and the closed-organization one included), calls it
 * with no arguments and an `info` naming the old field (GraphQL's default resolver reads the parent's property of that name),
 * and pages the answer ({@link pageOfFinishedList}). A null answer stays null; an error is the old field's own error. So the page
 * cannot answer anything the old field would not: the same rows, the same withholding, the same refusal.
 */
export function pageOfField<T>(fieldName: string, resolverOf: () => unknown, tie?: TieBreak<T>) {
  const resolve = async (parent: unknown, args: { limit?: number | null; offset?: number | null }, ctx: unknown, info?: GraphQLResolveInfo) => {
    const resolver = resolverOf();
    const fieldInfo = { ...(info ?? {}), fieldName } as GraphQLResolveInfo;
    const list = typeof resolver === 'function'
      ? await (resolver as FieldResolver)(parent, {}, ctx, fieldInfo)
      : await defaultFieldResolver(parent, {}, ctx, fieldInfo);
    return pageOfFinishedList(list as readonly T[] | null | undefined, args, tie);
  };
  // The field this page cuts: the module-owner inventory (scripts/modules/graphql-owners.ts) gives a page its list's module.
  return Object.assign(resolve, { [PAGE_OF]: fieldName });
}

/** The property naming the field a {@link pageOfField} resolver pages (#9342). */
export const PAGE_OF = 'pageOfField';

/** A list ordered by `createdAt` alone: rows of the same instant go in `key` order. */
export function createdAtThen<K extends string>(key: K): TieBreak<{ createdAt: Date } & Record<K, string>> {
  return { sameRun: (a, b) => sameInstant(a.createdAt, b.createdAt), tieKey: (row) => row[key] };
}

/** A list ordered by the column `run` alone (a name, a position): rows with the same value go in `key` order. */
export function sameValueThen<R extends string, K extends string>(run: R, key: K): TieBreak<Record<R, unknown> & Record<K, string>> {
  return { sameRun: (a, b) => a[run] === b[run], tieKey: (row) => row[key] };
}
