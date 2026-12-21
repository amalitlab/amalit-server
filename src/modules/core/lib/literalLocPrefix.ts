import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';

import type { DbClient as Db } from '../../../shared/integrations/db/dbClient.js';

/**
 * Escape LIKE's three metacharacters before passing a loc to `startsWith`, preserving indexed
 * filtering, counts and pagination without first materializing an unbounded id list
 * (`findings:prisma-string-filters-are-unescaped-like`). The function itself lives in `shared`, so
 * a lower module (auth) can use it too.
 */
export { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';

/** The allocator/backfill high-water over canonical message node types. */
export async function maxMessageSeqAtLiteralLocPrefix(
  db: Db,
  memoryId: string,
  prefix: string,
): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ maxSeq: number | null }>>`
    SELECT MAX(seq) AS "maxSeq"
    FROM nodes
    WHERE memory_id = ${memoryId}
      AND starts_with(loc, ${prefix})
      AND node_type IN ('chat-message', 'record')
      AND seq IS NOT NULL
  `;
  return row?.maxSeq ?? 0;
}
