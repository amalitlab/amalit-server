/**
 * #8878 (#6382 W5; plan 4.4, QAFP = a, B3): a derived install has a real Worker row, licence or not, and the licence stays a read
 * filter. A Worker made for an imported Agent whose licence the importing App cannot use (`resolveAppInstallation`, the licensed read,
 * answers null) would show that other organization's Agent (its role, its id) to an ordinary member of this App through any Worker
 * door, a gate that assumed the outer query had already checked it (AGENTS.md, "relaxing a read gate"). This is the one predicate for
 * the Worker doors that exist today; the doors the later slices add apply it too (W6a, plan 4.4). Who manages the App sees such a
 * Worker only when Holger rules it (Q17); until then nobody does.
 *
 * A Worker is hidden when it carries an importer marker, and the pair is not licensed-installed, and it is nameless (the platform's own,
 * which names nothing but the other Agent, stranded or retired or not) or capacity of the install (not stranded, not retired). A stranded Worker is the App's
 * own team member left behind by an import's removal (QAGL = b); a retired named one is that member's history. Neither is shown or
 * hidden by this predicate.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { listAppInstallations, resolveAppInstallation } from './appInstallations.js';

type Db = Pick<PrismaClient, 'app' | 'appAgent' | 'agentImport' | 'organization' | 'agentOrgGrant' | 'worker'>;

type Candidate = { id: string; appId: string; agentId: string };

// A nameless Worker is the platform's own whatever its state (stranded, retired): it names nothing but the other Agent. A named one is
// hidden only while it is capacity of the install (not stranded, not retired).
const candidateWhere: Prisma.WorkerWhereInput = {
  viaImportOfAgentId: { not: null },
  OR: [{ name: null }, { strandedAt: null, retiredAt: null }],
};

/** {@link hiddenAmongWorkers} reads id, agentId, name, viaImportOfAgentId, strandedAt and retiredAt: a caller that selects its App's Workers anyway adds them (one query less). */

/** {@link candidateWhere} as a predicate on a row already read. */
function isCandidate(w: { name: string | null; viaImportOfAgentId: string | null; strandedAt: Date | null; retiredAt: Date | null }): boolean {
  return w.viaImportOfAgentId !== null && (w.name === null || (w.strandedAt === null && w.retiredAt === null));
}

/** The ids among Workers of one App the caller already read (with {@link licenceCandidateSelect}) that an ordinary reader must not see. */
export async function hiddenAmongWorkers(
  db: Db, appId: string,
  workers: ReadonlyArray<{ id: string; agentId: string; name: string | null; viaImportOfAgentId: string | null; strandedAt: Date | null; retiredAt: Date | null }>,
): Promise<Set<string>> {
  const candidates = workers.filter(isCandidate);
  if (candidates.length === 0) return new Set();
  const usable = new Set((await listAppInstallations(db, appId)).map((i) => i.agentId));
  return new Set(candidates.filter((w) => !usable.has(w.agentId)).map((w) => w.id));
}

/** The ids among an App's Workers that an ordinary reader must not see (see the file comment). */
export async function unlicensedDerivedWorkerIds(db: Db, appId: string): Promise<Set<string>> {
  const candidates: Candidate[] = await db.worker.findMany({ where: { appId, ...candidateWhere }, select: { id: true, appId: true, agentId: true } });
  if (candidates.length === 0) return new Set();
  const usable = new Set((await listAppInstallations(db, appId)).map((i) => i.agentId));
  return new Set(candidates.filter((w) => !usable.has(w.agentId)).map((w) => w.id));
}

/** Is this one Worker hidden from an ordinary reader? */
export async function isUnlicensedDerivedWorker(db: Db, workerId: string): Promise<boolean> {
  const row = await db.worker.findFirst({ where: { id: workerId, ...candidateWhere }, select: { appId: true, agentId: true } });
  if (!row) return false;
  return (await resolveAppInstallation(db, row.appId, row.agentId)) === null;
}
