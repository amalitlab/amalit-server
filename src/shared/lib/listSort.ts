/**
 * #603 / cor:api:120:02 "Sorting": the one reading of a list's `sort` argument, shared by every list that offers it.
 *
 * `sort` is a list of `{ field, direction }` pairs, first key first. Each list names its own fixed set of sortable
 * fields in the schema (an enum `<Entity>SortField`), so a field name is never free text; a field a list withholds from
 * some callers is never in that set (an order reveals values). The rules every list shares, so no list drifts:
 *
 * - left out, `null` or `[]` keeps the order the list has today (`normalizeSort` answers `null`);
 * - the same field twice is `BAD_USER_INPUT`;
 * - `direction` is `asc` when left out;
 * - a missing value sorts last in BOTH directions (`NULLS LAST`);
 * - the row's id always comes last, so the order stays total and offset paging never drops or repeats a row.
 *
 * `sort` changes no read gate, filter or total: a caller reads the same rows in another order.
 */
import { GraphQLError } from 'graphql';
import { Prisma } from '../../generated/prisma/index.js';

export type SortDirection = 'asc' | 'desc';
export interface SortInput<F extends string = string> { field: F; direction?: SortDirection | null }
export interface SortKey<F extends string = string> { field: F; direction: SortDirection }

const badSort = (message: string) => new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

/**
 * The keys a call asks for, or `null` when it asks for none (the list keeps its own order).
 *
 * `allowed` is the list's sortable set. The schema enum already refuses anything else, so this is the second line for a
 * caller that does not come through the schema (a resolver called directly): the same refusal, before any read.
 */
export function normalizeSort<F extends string>(
  sort: readonly SortInput<F>[] | null | undefined,
  allowed: readonly F[],
): SortKey<F>[] | null {
  if (sort == null || sort.length === 0) return null;
  const seen = new Set<F>();
  const keys: SortKey<F>[] = [];
  for (const entry of sort) {
    if (!allowed.includes(entry.field)) throw badSort('sort names a field this list cannot be sorted by.');
    if (seen.has(entry.field)) throw badSort(`sort names ${entry.field} more than once.`);
    seen.add(entry.field);
    keys.push({ field: entry.field, direction: entry.direction === 'desc' ? 'desc' : 'asc' });
  }
  return keys;
}

/**
 * A Prisma `orderBy` for the keys, the row's `id` last. `nullable` names the columns that can hold NULL: those carry
 * `nulls: 'last'`, so a missing value is last in both directions; a NOT NULL column takes the plain direction.
 */
export function prismaSortOrder<F extends string>(
  keys: readonly SortKey<F>[],
  columns: Readonly<Record<F, { column: string; nullable: boolean }>>,
): Array<Record<string, unknown>> {
  return [
    ...keys.map((k) => {
      const { column, nullable } = columns[k.field];
      return { [column]: nullable ? { sort: k.direction, nulls: 'last' } : k.direction };
    }),
    { id: 'asc' },
  ];
}

/**
 * The same order as an SQL `ORDER BY` list, for a list read in raw SQL. `expressions` gives each field's SQL value
 * (already a trusted fragment, never caller text): a missing value is `NULL`, last in both directions. The row's id
 * comes last, ascending, as `prismaSortOrder` does.
 */
export function sqlSortOrder<F extends string>(
  keys: readonly SortKey<F>[],
  expressions: Readonly<Record<F, Prisma.Sql>>,
  idColumn: Prisma.Sql,
): Prisma.Sql {
  const parts = keys.map((k) => Prisma.sql`${expressions[k.field]} ${k.direction === 'desc' ? Prisma.raw('DESC') : Prisma.raw('ASC')} NULLS LAST`);
  parts.push(Prisma.sql`${idColumn} ASC`);
  return Prisma.join(parts, ', ');
}
