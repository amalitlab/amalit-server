/**
 * resolveWorkerRef — convert an entity-reference string to a definite Worker ID
 * (#991). A Worker is addressable two ways:
 *   - a bare Worker id (the `Worker.id` column — a cuid), or
 *   - a grammar-v2 URN `hrn:worker:<root>:<app-slug>:<worker-slug>`.
 *
 * Worker has NO `urn` column (like AppRun / Secret / AiServiceConfig) — the URN
 * is COMPUTED from the App's URN plus the worker's stored `slug`. The URN path
 * parses the flat v2 shape, reconstructs the owning App's URN from
 * `<root>:<app-slug>`, resolves it to an App id, and looks the worker up by
 * `(appId, slug)` — the `workers_app_slug_uniq` pair.
 *
 * The leaf atom is the stored slug, never the display name: cor:agt:020:02
 * leaves names unconstrained and PR #979 allows two names to slugify to one
 * token, so a name-keyed URN would not resolve to exactly one worker.
 *
 * RETIRED workers resolve. Retirement keeps the slug and the URN (a retired
 * worker's name is free again since #8884; cor:agt:020:02), and history — PR trailers, chat archives — must keep
 * resolving; callers that care about liveness check `retiredAt` themselves, as
 * the session-binding path does.
 *
 * This helper answers IDENTITY only, never authorization: every caller applies
 * its own gate afterwards (the App-membership gate, for the session and
 * mutation paths). A malformed URN and an absent worker are deliberately
 * indistinguishable — no existence oracle.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { isId as isIdFunc } from '../../../../shared/lib/entityRef/shape.js';
import { parseUrnV2, composeUrnV2 } from '../../../../shared/lib/urn.js';
import { AppNotFoundError, WorkerNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { resolveAppRef } from './appRef.js';

export async function resolveWorkerRef(
  db: Pick<PrismaClient, 'worker' | 'app' | 'urnAlias'>,
  ref: string,
  options?: { scope?: Prisma.WorkerWhereInput; appScope?: Prisma.AppWhereInput },
): Promise<{ id: string }> {
  const trimmed = (ref ?? '').trim();

  if (isIdFunc(trimmed)) {
    const worker = options?.scope
      ? await db.worker.findFirst({ where: { AND: [{ id: trimmed }, options.scope] }, select: { id: true } })
      : await db.worker.findUnique({ where: { id: trimmed }, select: { id: true } });
    if (!worker) throw new WorkerNotFoundError(ref);
    return { id: worker.id };
  }

  const { appUrn, slug: workerSlug } = parseWorkerUrn(ref);
  const appId = await resolveWorkerUrnApp(db, ref, appUrn, options?.appScope);

  const worker = await db.worker.findFirst({
    where: options?.scope ? { AND: [{ appId, slug: workerSlug }, options.scope] } : { appId, slug: workerSlug },
    select: { id: true },
  });
  if (!worker) throw new WorkerNotFoundError(ref);
  return { id: worker.id };
}

/** `hrn:worker:<root>:<app-slug>:<worker-slug>` as its App's URN and the slug (greenfield v2-only shape). */
function parseWorkerUrn(ref: string): { appUrn: string; slug: string } {
  try {
    const p = parseUrnV2(ref.trim());
    if (p.type !== 'worker') throw new WorkerNotFoundError(ref);
    const [appSlug, slug] = p.segments as [string, string];
    return { appUrn: composeUrnV2('app', p.root, appSlug), slug };
  } catch (err) {
    if (err instanceof WorkerNotFoundError) throw err;
    throw new WorkerNotFoundError(ref);
  }
}

/** The App a worker URN names. An App that is not there is a worker that is not there. */
async function resolveWorkerUrnApp(
  db: Pick<PrismaClient, 'app' | 'urnAlias'>,
  ref: string,
  appUrn: string,
  scope?: Prisma.AppWhereInput,
): Promise<string> {
  try {
    return (await resolveAppRef(db, appUrn, { scope })).id;
  } catch (err) {
    if (err instanceof AppNotFoundError) throw new WorkerNotFoundError(ref);
    throw err;
  }
}

/**
 * #7063 — {@link resolveWorkerRef} for many references at once, answering for ONE App: each id or URN that names a worker
 * of `appId`, by its reference. One that names nothing, or another App's worker, is left out, so the two read alike. The
 * workers are read in one query; each distinct App named by a URN is resolved once (a host names its own).
 */
export async function resolveWorkerRefsInApp(
  db: Pick<PrismaClient, 'worker' | 'app' | 'urnAlias'>,
  appId: string,
  refs: readonly string[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const slugs = new Map<string, string>();
  const ours = new Map<string, boolean>();
  for (const ref of refs) {
    if (isIdFunc(ref.trim())) {
      ids.set(ref, ref.trim());
      continue;
    }
    try {
      const { appUrn, slug } = parseWorkerUrn(ref);
      let own = ours.get(appUrn);
      if (own === undefined) {
        own = false; // also when the App is not there: the next reference to it asks nothing again
        ours.set(appUrn, own);
        own = (await resolveWorkerUrnApp(db, ref, appUrn)) === appId;
        ours.set(appUrn, own);
      }
      if (own) slugs.set(ref, slug);
    } catch (err) {
      if (!(err instanceof WorkerNotFoundError)) throw err;
    }
  }
  const out = new Map<string, string>();
  if (ids.size === 0 && slugs.size === 0) return out;
  const workers = await db.worker.findMany({
    where: { appId, OR: [{ id: { in: [...new Set(ids.values())] } }, { slug: { in: [...new Set(slugs.values())] } }] },
    select: { id: true, slug: true },
  });
  const known = new Set(workers.map((w) => w.id));
  const bySlug = new Map(workers.map((w) => [w.slug, w.id]));
  for (const [ref, id] of ids) if (known.has(id)) out.set(ref, id);
  for (const [ref, slug] of slugs) {
    const id = bySlug.get(slug);
    if (id !== undefined) out.set(ref, id);
  }
  return out;
}
