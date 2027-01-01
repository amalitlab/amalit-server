/**
 * #603 (cor:api:120:02 Sorting): how `assets` and `memoryAssets` sort. One definition, so the two lists order alike.
 *
 * The fields are the columns every reader of an asset sees; none is withheld from any caller who can list the asset.
 * `scanStatus` is a database enum and orders by its declared order (PENDING, CLEAN, BLOCKED), not by its spelling.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { normalizeSort, prismaSortOrder, type SortInput } from '../../../../shared/lib/listSort.js';

export const ASSET_SORT_COLUMNS = {
  filename: { column: 'filename', nullable: false },
  mimeType: { column: 'mimeType', nullable: false },
  sizeBytes: { column: 'sizeBytes', nullable: false },
  scanStatus: { column: 'scanStatus', nullable: false },
  uploadedAt: { column: 'uploadedAt', nullable: false },
} as const;
export type AssetSortField = keyof typeof ASSET_SORT_COLUMNS;
export type AssetSortInput = SortInput<AssetSortField>;

/** The `orderBy` of an asset list: the caller's keys (id last), or `fallback`, the order the list has today. */
export function assetOrderBy(
  sort: readonly AssetSortInput[] | null | undefined,
  fallback: Prisma.AssetOrderByWithRelationInput | Prisma.AssetOrderByWithRelationInput[],
): Prisma.AssetOrderByWithRelationInput | Prisma.AssetOrderByWithRelationInput[] {
  const keys = normalizeSort(sort, Object.keys(ASSET_SORT_COLUMNS) as AssetSortField[]);
  return keys ? (prismaSortOrder(keys, ASSET_SORT_COLUMNS) as Prisma.AssetOrderByWithRelationInput[]) : fallback;
}
