/**
 * #7067 — which node owns the root README.md.
 *
 * Two locs map to that one file: the empty loc (a legacy root from before #1228) and the memory's slug loc. A memory can
 * hold a live node at each. The legacy root owns the file (hrn:node:hadronmemory.com:specs:cor:int:010:01, "How a node's
 * address is derived"; Holger, 2026-10-16, on #1228): the other node is moved, or deleted if it is redundant, by an
 * operator. Until then the full push refuses, and no mirror path writes the slug node.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { InvalidRootMemoryError, rootLocForMemory } from '../localFs/loadNodeFromFs.js';

/** Typed code of the full push's refusal. */
export const GIT_TWO_ROOT_PAGES = 'GIT_TWO_ROOT_PAGES' as const;

export function twoRootPagesMessage(legacyRootId: string, slugNode: { id: string; loc: string }): string {
  return `This memory has two root pages, and both belong in the repository's README.md: node ${legacyRootId} at the empty loc, ` +
    `which owns that file, and node ${slugNode.id} at the loc "${slugNode.loc}". Nothing was written or pushed. ` +
    `Move node ${slugNode.id} to another loc, or delete it if it is redundant, then push again.`;
}

/**
 * A mirror write refused because the legacy root owns README.md. The attempt fails, so the file stays owed.
 *
 * #7075 item 2: the refusal is recorded like a fault, as `FAILED` / `TREE_WRITE` (the tree phase did not write the file),
 * and on purpose. `error_class` is a closed set checked in the database (`chk_git_mirror_obligation_shape`,
 * prisma/git-mirror-obligation-invariants.sql), so a class or state of its own needs a migration, and nothing outside the
 * server shows either value (#4371). What the platform owes holds as it is
 * (hrn:node:hadronmemory.com:specs:cor:int:010:01, the written-node rule): the row is never dropped, and at the retry cap it
 * is `EXHAUSTED`, still owed, re-armed by the node's next write or when the legacy root leaves; and memory validation reports it as a
 * `GIT_MIRROR_FAILED` problem, never a declaration, because an operator must move or delete one of the two pages
 * (hrn:node:hadronmemory.com:specs:cor:api:280:01). When the legacy root is deleted or moved, an EXHAUSTED row
 * is re-armed by a trigger (#7320, hadron_git_mirror_rearm_slug_write), so the retry sweep lands the file.
 */
export class LegacyRootOwnsReadmeError extends Error {
  constructor(nodeId: string) {
    super(`Node ${nodeId} is at the slug loc of a memory whose legacy root owns README.md`);
    this.name = 'LegacyRootOwnsReadmeError';
  }
}

/** The loc whose file is the root README.md, or undefined for a compound slug, which has none (#1228). */
export function slugRootLoc(memoryUrn: string | undefined): string | undefined {
  if (!memoryUrn) return undefined;
  try { return rootLocForMemory(memoryUrn); } catch (err) {
    if (!(err instanceof InvalidRootMemoryError)) throw err;
    return undefined;
  }
}

/**
 * The id of the live legacy root that owns README.md ahead of a node at `loc`, or null: `loc` is not the slug loc, or the
 * memory has no live node at the empty loc. Mirror callers ask under the checkout lock.
 */
export async function legacyRootAheadOf(
  db: Pick<PrismaClient, 'node'>, memoryId: string, memoryUrn: string | undefined, loc: string,
): Promise<string | null> {
  if (loc === '' || loc !== slugRootLoc(memoryUrn)) return null;
  const root = await db.node.findFirst({ where: { memoryId, loc: '', deletedAt: null }, select: { id: true } });
  return root?.id ?? null;
}
