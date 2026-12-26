import { checkoutPathExists, readCheckoutFile } from '../localFs/confinedCheckoutPath.js';
import { join, dirname } from 'path';
import { parse, stringify } from 'yaml';
import { slugRootLoc } from './rootPages.js';

// #6153: the frontmatter builders moved to `modules/core/lib/nodeFrontmatterBuilders.ts` (core's node export renders the
// same frontmatter). `buildNodeFrontmatter` is re-exported because pushMemoryToGit takes it from here, and
// pushMemoryToGit.restoreRemote2396.test.ts replaces it through this file's `vi.mock`.
export { buildNodeFrontmatter } from '../../../../modules/core/lib/nodeFrontmatterBuilders.js';

/** Git mirrors add the loc as an Obsidian alias; standalone node exports remain canonical. */
export function gitNodeFrontmatterYaml(frontmatter: Record<string, unknown>, loc: string): string {
  // Spec: hrn:node:hadronmemory.com:specs:cor:urn:020:01. Legacy root nodes retain their empty loc.
  // JSON strings are valid YAML double-quoted scalars, including escaped characters.
  return `${stringify(frontmatter, { lineWidth: 0 }).trim()}\naliases: [${JSON.stringify(loc)}]`;
}

/**
 * Split a loc into safe path segments. A loc maps directly onto filesystem
 * paths that feed `writeFileSync`, `mkdirSync`, and — critically —
 * `rmSync(recursive)`, so a malformed loc is a real hazard: an empty segment
 * (from `a::b` or a trailing `:`) collapses `'.' + last` to `'.'` and would
 * make the sidecar path resolve to a *parent* directory (a `:` loc resolves to
 * the repo root), turning cleanup into a catastrophic recursive delete; a `..`
 * segment or a segment containing a slash/backslash can escape `localPath` on write.
 *
 * Valid non-root locs never contain empty / `.` / `..` or slash/backslash-bearing segments, so this
 * is defense-in-depth: throw loudly rather than silently write or delete the
 * wrong path. Shared by `nodeFilePath` and `orphanedLegacyPaths` so both reject
 * the same inputs consistently.
 */
function locToSegments(loc: string): string[] {
  const parts = loc.split(':');
  for (const p of parts) {
    // #3264: a `.git` segment (any case) would address repository metadata. No valid loc atom
    // can start with a dot (validateLoc), so this only reaches corrupt or legacy stored data.
    if (p === '' || p === '.' || p === '..' || /[/\\]/.test(p) || p.toLowerCase() === '.git') {
      throw new Error(
        `Unsafe loc "${loc}": empty, '.', '..', '.git', or path-separator segments are not allowed`,
      );
    }
  }
  return parts;
}

/**
 * On-disk path for a node's markdown file. Parents and leaves use the
 * identical rule — a node with children is written as `<seg>.md` *beside* its
 * `<seg>/` folder (no `README.md`), so a node's path never changes when it
 * gains or loses children (no git-rename churn). Children land in the sibling
 * folder naturally because they write their own `<seg>/<childSeg>.md`. The
 * empty-loc root node maps to the repo-root `README.md`.
 *
 *   srv:msg:010:02     → <root>/srv/msg/010/02.md
 *   srv:msg:010:02:04  → <root>/srv/msg/010/02/04.md   (child lands in 02/)
 *   ''                 → <root>/README.md
 *
 * Throws on a malformed loc (empty / `.` / `..` or path-separator segment) — see `locToSegments`.
 */
export function nodeFilePath(localPath: string, loc: string, memoryUrn?: string): string {
  // Compound legacy memories can still export ordinary non-root nodes;
  // only a valid single slug identifies a root README (#1228).
  if (loc === '' || loc === slugRootLoc(memoryUrn)) {
    const amalitRoot = join(localPath, '.hadron', 'README.md');
    return checkoutPathExists(localPath, amalitRoot) ? amalitRoot : join(localPath, 'README.md');
  }
  return join(localPath, ...locToSegments(loc)) + '.md';
}

/**
 * The legacy on-disk locations a node may still occupy from the old export
 * format, to be removed when re-exporting in the new layout:
 *   - the old parent file `<...loc>/README.md`
 *   - the old edge sidecar dir `<parent>/.<lastSeg>/`
 *
 * Removing the sidecar is mandatory, not cosmetic: the importer gives a
 * sidecar `edges.yaml` *precedence* over frontmatter `nodes:`
 * (`loadNodeFromFs`), so a leftover sidecar would mask freshly-exported
 * edges. Callers pass only non-empty locs (the empty-loc root is handled
 * separately and must never be treated as orphaned).
 *
 * Throws on a malformed loc — `locToSegments` guards the sidecar path, which would
 * otherwise collapse onto a parent dir. Callers clean `sidecar` only through
 * `removeLegacySidecar` (#3264), never recursively.
 */
export function orphanedLegacyPaths(
  localPath: string,
  loc: string,
): { readme: string; sidecar: string } {
  const parts = locToSegments(loc);
  const last = parts[parts.length - 1];
  return {
    readme: join(localPath, ...parts, 'README.md'),
    sidecar: join(localPath, ...parts.slice(0, -1), '.' + last),
  };
}

/**
 * The node id recorded in an on-disk file's frontmatter, or null when the file
 * is absent, carries no frontmatter, or carries no `id`.
 *
 * This is the mirror's answer to "whose file is this?" — the question that has
 * to be asked before DELETING a path (#1095). A move mirror runs after its
 * transaction commits, so by the time it removes the loc a node vacated, some
 * other node may already have been created there and mirrored its own file to
 * that exact path. Removing it blind would erase a live node from the repo and
 * let the next repo-wins sync act on the absence. A null answer is deliberately
 * NOT treated as a match: an id-less file was written by a human or another
 * tool, and is not the mirror's to delete either. A file that cannot be read is an I/O error and is raised: the caller
 * must not treat it as "not ours" and report the removal done.
 */
export function readNodeFileId(mdPath: string, checkoutRoot = dirname(mdPath)): string | null {
  const existing = readMetadataFile(mdPath, checkoutRoot);
  if (existing === null) return null;
  try {
    // Tolerate CRLF (Windows / git core.autocrlf) as well as LF.
    const fmMatch = existing.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return null;
    const meta = parse(fmMatch[1]);
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const id = (meta as Record<string, unknown>).id;
      return typeof id === 'string' ? id : null;
    }
  } catch {
    // Malformed frontmatter — we cannot claim the file, so we don't.
  }
  return null;
}

/**
 * The text of a metadata file in the checkout, or null when there is none. A read that fails is an I/O error and is
 * raised, whatever its code (a refused path included): only the content, once read, may be malformed. A file that is
 * gone by the read is absent, as when it was never there.
 */
function readMetadataFile(mdPath: string, checkoutRoot: string): string | null {
  if (!checkoutPathExists(checkoutRoot, mdPath)) return null;
  try {
    return readCheckoutFile(checkoutRoot, mdPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Carry over frontmatter keys the exporter doesn't manage (`urn`, `author`)
 * from an existing on-disk file, so rewriting a node doesn't drop fields a
 * human or another tool added. No-op when the file doesn't exist yet.
 */
export function preserveUnmanagedFrontmatter(
  frontmatter: Record<string, unknown>,
  mdPath: string,
  checkoutRoot = dirname(mdPath),
): void {
  const existing = readMetadataFile(mdPath, checkoutRoot);
  if (existing === null) return;
  try {
    // Tolerate CRLF (Windows / git core.autocrlf) as well as LF.
    const fmMatch = existing.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return;
    // parse() yields null for empty frontmatter and a scalar/array for
    // malformed YAML; only a plain object is safe to index.
    const existingMeta = parse(fmMatch[1]);
    if (existingMeta && typeof existingMeta === 'object') {
      for (const key of ['urn', 'author']) {
        const val = (existingMeta as Record<string, unknown>)[key];
        if (val != null && frontmatter[key] == null) {
          frontmatter[key] = val;
        }
      }
    }
  } catch {
    // Malformed existing frontmatter — nothing to preserve.
  }
}
