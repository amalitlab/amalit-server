/**
 * #7067 — which node owns the root README.md.
 *
 * Two locs map to that one file: the empty loc (a legacy root from before #1228) and the memory's slug loc. A memory can
 * hold a live node at each. The legacy root owns the file (hrn:node:hadronmemory.com:specs:cor:int:010:01, "How a node's
 * address is derived"; Holger, 2026-10-16, on #1228): the other node is moved, or deleted if it is redundant, by an
 * operator. Until then the full push refuses, and no mirror path writes the slug node.
 */
import { existsSync, readFileSync } from 'fs';
import { stringify } from 'yaml';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { InvalidRootMemoryError, rootLocForMemory } from '../localFs/loadNodeFromFs.js';
import { nodeFilePath, readNodeFileId } from './nodeFrontmatter.js';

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
 * (hrn:node:hadronmemory.com:specs:cor:api:280:01). When the legacy root is soft-deleted, hard-deleted or moved, a trigger
 * re-arms an EXHAUSTED row (#7320, hadron_git_mirror_rearm_slug_write), but the retried write of an API-made slug node lands
 * the file only after a soft delete. After a hard delete or a move, while the root's README.md is still there, it reads as the
 * repository's own page ({@link rootReadmeBelongsToRepository}, #7069): {@link RepositoryOwnsReadmeError}, FAILED /
 * TREE_WRITE, still owed.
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

/** Typed code of the full push's refusal when the repository's own README.md stands where an API-made slug node would go (#7069). */
export const GIT_ROOT_README_OWNED_BY_REPOSITORY = 'GIT_ROOT_README_OWNED_BY_REPOSITORY' as const;

export function rootReadmeOwnedByRepositoryMessage(slugNodeId: string, path: string): string {
  return `The repository's own ${path} is the root page, and node ${slugNodeId} at the memory's slug loc was not made from it: ` +
    `its front matter does not carry that node's id, and the node did not come from this repository. Nothing was written or pushed. ` +
    `To keep the node's text as the front page, give ${path} front matter with a name and id: ${slugNodeId}, then sync the memory ` +
    `and push again; to keep the repository's page, move node ${slugNodeId} to another loc, or delete it if it is redundant.`;
}

/** A mirror write refused because the repository's own README.md is the root page. The attempt fails, so the file stays owed. */
export class RepositoryOwnsReadmeError extends Error {
  constructor(nodeId: string) {
    super(`Node ${nodeId} is at the slug loc of a memory whose repository's own README.md is the root page`);
    this.name = 'RepositoryOwnsReadmeError';
  }
}

/** The memory fields the manifest README.md is rendered from. */
export type ManifestMemory = { urn: string; name: string; shortDescription: string | null; description: string | null; tags: string[] };

/**
 * The README.md the full push writes when the memory has no root page: front matter with the memory's `urn` and no `id`.
 * One renderer for the writer and for {@link rootReadmeBelongsToRepository}, so "unedited" means exactly "what the push writes".
 */
export function renderRootManifest(memory: ManifestMemory): string {
  const rootFm = stringify({
    urn: memory.urn,
    name: memory.name,
    description: memory.shortDescription ?? memory.description ?? '',
    tags: memory.tags,
  }, { lineWidth: 0 }).trim();
  return `---\n${rootFm}\n---\n\n# ${memory.name}\n\n${memory.description ?? ''}\n`;
}

/** `owner/repo` of a git source URL (SSH or https), or the URL itself when it names neither; the sync's own reading. */
export function ownerRepoOfSource(gitUrl: string): string {
  const sshMatch = gitUrl.match(/:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];
  const httpsMatch = gitUrl.match(/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
  if (httpsMatch) return httpsMatch[1];
  return gitUrl;
}

/**
 * #7069 (hrn:node:hadronmemory.com:specs:cor:int:010:01, "How a node's address is derived"; Holger, 2026-10-16): the
 * repository's root page wins the slug over a node made through the API. True when the root README.md (or
 * `.hadron/README.md`) exists, its front matter does not carry `node`'s id, `node` did not come from this repository, and the
 * file does not name a page of this memory that has since been soft-deleted (its own mirror), and is not the unedited
 * manifest the push wrote itself. The sync's refusal ("Git root README slug is occupied by an API
 * node") asks the same question in the other direction, so the two cannot disagree. An unedited manifest is Amalit's own
 * file and may be replaced; one edited in the repository is the repository's page. Known limit: a manifest whose memory
 * name, description or tags changed since the push no longer equals what the push would write, so it reads as edited.
 */
export async function rootReadmeBelongsToRepository(
  db: Pick<PrismaClient, 'node'>, localPath: string, memoryId: string, memory: ManifestMemory & { source: string },
  node: { id: string; ownerRepo: string | null },
): Promise<{ path: string } | null> {
  const path = nodeFilePath(localPath, slugRootLoc(memory.urn) ?? '', memory.urn);
  if (!existsSync(path)) return null;
  const fileNodeId = readNodeFileId(path, localPath);
  if (fileNodeId === node.id) return null;
  // A file that names a page of this memory since soft-deleted is that page's mirror, not the repository's: deleting the
  // legacy root is one of the two repairs #7067 asks for, and the slug node then takes README.md (twoRootPages7067).
  if (fileNodeId !== null && await db.node.findFirst({ where: { id: fileNodeId, memoryId, deletedAt: { not: null } }, select: { id: true } })) return null;
  if (node.ownerRepo !== null && node.ownerRepo === ownerRepoOfSource(memory.source)) return null;
  if (readFileSync(path, 'utf-8') === renderRootManifest(memory)) return null;
  return { path: path.slice(localPath.length + 1) };
}

/**
 * Whether a mirror write of node `nodeId` at `loc` must leave README.md alone because the repository's own page is the root
 * page (#7069). Mirror callers ask under the checkout lock, like {@link legacyRootAheadOf}.
 */
export async function repositoryReadmeAheadOf(
  db: Pick<PrismaClient, 'node' | 'memory'>, localPath: string, memoryId: string, memoryUrn: string | undefined, loc: string, nodeId: string,
): Promise<boolean> {
  if (loc === '' || loc !== slugRootLoc(memoryUrn)) return false;
  const [node, memory] = await Promise.all([
    db.node.findFirst({ where: { id: nodeId, memoryId, loc, deletedAt: null }, select: { id: true, ownerRepo: true } }),
    db.memory.findUnique({ where: { id: memoryId }, select: { urn: true, name: true, shortDescription: true, description: true, tags: true, source: true } }),
  ]);
  if (!node || !memory?.source) return false;
  return await rootReadmeBelongsToRepository(db, localPath, memoryId, { ...memory, source: memory.source, tags: memory.tags as string[] }, node) !== null;
}
