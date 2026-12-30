/**
 * #1677 / DAP: compare worker names without rewriting their permanent spelling.
 * NFKC, then UTS #39's Unicode 16 skeleton (rev 28 §4):
 * NFD, remove default ignorables, map prototypes, NFD. This is the traditional
 * code-point skeleton, not a bidi-display profile or a charset restriction.
 * https://www.unicode.org/reports/tr39/tr39-28.html#Confusable_Detection
 * Tables are pinned; upgrades require review of naming-equivalence changes.
 */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';
import { CASE_FOLD, CONFUSABLES } from './unicode/workerNameData.js';

export function workerNameSkeleton(name: string): string {
  const decomposed = name.trim().normalize('NFKC').normalize('NFD')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  return Array.from(decomposed, (c) => CONFUSABLES.get(c.codePointAt(0)!) ?? c)
    .join('').normalize('NFD');
}

function caseFold(name: string): string {
  return Array.from(name.trim().normalize('NFKC'), (c) => CASE_FOLD.get(c.codePointAt(0)!) ?? c).join('');
}

// Keep the original-case skeleton as well as the caseless one: folding first
// alone loses real uppercase confusables (Greek Μ → Latin M, but μ ≠ m).
// The third key folds the skeleton's prototype, so a cross-script lookalike of
// a case variant collides: `Μira` → `Mira` → `mira` meets a stored `mira`.
//
// Confusable scope (Holger's ruling on #1685): names collide when their
// skeletons match as spelled, case-folded, or folded after mapping. A pair
// that only collides after RE-CASING one side into a lookalike (`ai` stored
// vs `Al`, since `AI` → `Al`; `ivy` vs `lvy`) is deliberately accepted.
// Closing it would make i ≡ l in every name and refuse common pairs such as
// Ali/All, Nil/Nii and Bill/Biii. A capital I already spelled is still
// caught (`Iris` blocks `lris`, `AI` blocks `Al`). Casters are trusted App staff, so false refusals
// cost more than this residual spoofing gap.
export function workerNameComparisonKeys(name: string): readonly string[] {
  const skeleton = workerNameSkeleton(name);
  return [...new Set([skeleton, workerNameSkeleton(caseFold(name)), workerNameSkeleton(caseFold(skeleton))])];
}

export function findConfusableWorker<T extends { name: string }>(name: string, workers: readonly T[]): T | undefined {
  const keys = new Set(workerNameComparisonKeys(name));
  return workers.find((worker) => workerNameComparisonKeys(worker.name).some((key) => keys.has(key)));
}

/** Serialize naming with insertion; call inside the SAME transaction as the cast/apply. */
export async function lockWorkerNames(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  // NO KEY UPDATE permits the cast's own App FK checks, and shares the normal
  // App-first ordering with team apply. No new persistent identity is minted.
  await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR NO KEY UPDATE`;
}

/**
 * Caller must authorize staffing (or the rename) before revealing collision details. #8884 (#6382 W10; QAFO = a,
 * D-2026-12-11-005): only the CURRENT names of LIVE workers count, the names that are taken; a retired worker's name and
 * a name given up in a rename are free, so they confuse nothing. `exceptWorkerId` is the worker being renamed: its own
 * name never collides with it.
 */
export async function assertWorkerNameNotConfusable(
  db: Pick<Prisma.TransactionClient, 'worker'>, appId: string, name: string, exceptWorkerId?: string,
): Promise<void> {
  const held = (await db.worker.findMany({
    where: { appId, retiredAt: null, name: { not: null }, ...(exceptWorkerId ? { id: { not: exceptWorkerId } } : {}) },
    orderBy: [{ id: 'asc' }], select: { id: true, name: true },
  })).map((w) => ({ workerId: w.id, name: w.name! }));
  const collision = findConfusableWorker(name, held);
  if (collision) {
    throw new GraphQLError(`Worker name ${JSON.stringify(name)} is confusable with ${JSON.stringify(collision.name)} in this App. Pick a distinct name.`, {
      extensions: { code: 'WORKER_NAME_CONFUSABLE', appId, name, collidingName: collision.name, workerId: collision.workerId },
    });
  }
}

/**
 * #1620 (QHU B, cor:agt:020:02): the cast preview's warning. A name is kept exactly as typed; it warns when it has at
 * least one cased letter and all of its cased letters are lower case, or all are upper case. Digits, punctuation and
 * uncased scripts are ignored; a one-letter name counts. Wording is Tunable.
 */
export function castNameCaseWarning(name: string): string | null {
  const cased = Array.from(name).filter((c) => c.toLowerCase() !== c.toUpperCase());
  if (cased.length === 0) return null;
  if (cased.every((c) => c === c.toLowerCase())) return `This name is all lower case; it is stored exactly as typed ("${name}") and is permanent.`;
  if (cased.every((c) => c === c.toUpperCase())) return `This name is all upper case; it is stored exactly as typed ("${name}") and is permanent.`;
  return null;
}
