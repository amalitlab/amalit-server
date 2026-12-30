/**
 * #9340 (S4b of #2213; cor:api:120:04): one page of an MCP list tool, as `amalit_list_nodes` (#8602) holds it. `limit` is an
 * integer clamped to 1-200 (default 20), `offset` is floored at 0 and refused past the GraphQL Int bound; a listing that is cut
 * ends with `[cut] Showing entries A-B of TOTAL (limit L); send offset: B for the next page.`, the last page of a walk with
 * `[end] ...`, and a page past the end says how many entries there are. The total is taken from the list the caller may read
 * (every row already gated), never from the table.
 */
import { z } from 'zod';
import { MAX_NODES_OFFSET, normalizeFindNodesPaging, offsetPastBoundRefusal } from './findNodesPaging.js';

/** The two arguments a paged MCP list tool takes. */
export const MCP_LIST_PAGE_SHAPE = {
  limit: z.number().int().optional().describe('#9340 (cor:api:120:04): the most entries one call shows, an integer clamped to 1-200 (default 20). A list that is cut ends with a [cut] line naming the next offset.'),
  offset: z.number().optional().describe(`#9340 (cor:api:120:04): skip this many entries: the page to read. Truncated to an integer and floored at 0; at most ${MAX_NODES_OFFSET}.`),
};

export interface McpListPage<T> {
  /** The rows of this page, in the list's order. */
  rows: T[];
  total: number;
  limit: number;
  offset: number;
  /** The 1-based number of the first and the last entry shown. */
  first: number;
  last: number;
  /** A non-empty list whose `offset` is past its end. */
  pastEnd: boolean;
}

/** The refusal text for an `offset` past the Int bound, or null: the answer before any read. */
export const listOffsetRefusal = offsetPastBoundRefusal;

/** The page of `all` (already gated and ordered) that `limit` and `offset` ask for. */
export function pageOfList<T>(all: readonly T[], limit?: number | null, offset?: number | null): McpListPage<T> {
  const paging = normalizeFindNodesPaging(limit, offset);
  const rows = all.slice(paging.offset, paging.offset + paging.limit);
  return {
    rows, total: all.length, limit: paging.limit, offset: paging.offset,
    first: paging.offset + 1, last: paging.offset + rows.length,
    pastEnd: all.length > 0 && rows.length === 0,
  };
}

/** What a page past the end says. #9395: a total of 1 says `singular` (default "entry"), never the plural noun ("1 apps"). */
export function pastEndLine(page: McpListPage<unknown>, noun = 'entries', singular = 'entry'): string {
  const what = page.total === 1 ? singular : noun;
  return `offset ${page.offset} is past the end of this list (${page.total} ${what}); send an offset below ${page.total}.`;
}

/**
 * The line that ends a cut page (`[cut]`) or the last page of a walk (`[end]`); the empty string when the whole list fit on
 * the first page, so a list that fits prints as it always did.
 */
export function cutLineOf(page: McpListPage<unknown>): string {
  if (page.last < page.total) {
    return `[cut] Showing entries ${page.first}-${page.last} of ${page.total} (limit ${page.limit}); send offset: ${page.last} for the next page.`;
  }
  return page.offset > 0 ? `[end] Showing entries ${page.first}-${page.last} of ${page.total} (limit ${page.limit}); no more entries.` : '';
}
