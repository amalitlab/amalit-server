// #7753: is a ticker name taken among the App's LIVE tickers, ignoring case (cor:agt:080, the `tickers_app_name_live_uniq` index on
// `(app_id, lower(name))`). Prisma's `{ equals, mode: 'insensitive' }` is an ILIKE, in which `_` and `%` in the name are wildcards:
// `Daily_run` then clashed with the live `Daily-run` and `Daily run`. This compares `lower(name)` exactly, as the index does.
import { Prisma } from '../../../../generated/prisma/index.js';

export async function liveTickerNameTaken(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>, appId: string, name: string, exceptId?: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM tickers
    WHERE app_id = ${appId} AND deleted_at IS NULL AND lower(name) = lower(${name})
      ${exceptId ? Prisma.sql`AND id <> ${exceptId}` : Prisma.empty}
    LIMIT 1`;
  return rows.length > 0;
}
