/**
 * #9543 (refs #9517, #9342): a count of lookups that does not depend on Prisma's batching. Test only.
 *
 * Prisma merges `findUnique` calls issued in the same tick into ONE statement, `SELECT ... FROM "public"."t" WHERE "public"."t"."id" IN
 * ($1,$2,...) OFFSET $n`, and runs them as separate `WHERE ("public"."t"."id" = $1 AND 1=1) LIMIT $2 OFFSET $3` statements when they land
 * in different ticks (CPU load decides). The statement count of the same code is then 51 or 52. A merged read of n ids is n lookups, so
 * the count below is the same whether the lookups merged or not, while a read per row (the N+1 shape) still adds a lookup per row.
 *
 * Only that exact shape is expanded: a by-id `IN` list that ends in the `OFFSET` the batching adds. A `findMany({ id: { in } })` has no
 * `OFFSET`, an `IN` on another column or inside a join or a count is another shape, and each is one statement, counted as one.
 */
import { normaliseStatement } from './statementDiff9517.js';

const BATCHED_BY_ID = /^SELECT .+ FROM "public"\."(\w+)" WHERE "public"\."\1"\."id" IN \((\$\d+(?:,\$\d+)*)\) OFFSET \$\d+$/;

/** The lookups one statement stands for: the ids of a batched by-id read, else one. */
export function lookupsOf(statement: string): number {
  const m = BATCHED_BY_ID.exec(normaliseStatement(statement));
  return m ? m[2]!.split(',').length : 1;
}

/** The lookups a run made: each statement's lookups, summed. */
export function countLookups(statements: readonly string[]): number {
  return statements.reduce((sum, s) => sum + lookupsOf(s), 0);
}
