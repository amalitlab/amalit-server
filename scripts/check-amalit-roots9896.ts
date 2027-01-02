/**
 * amalit-server#9896, #10052 — lists who already holds a root under the `amalit.` prefix, or with `.amalit.` inside it, on this server, read only: the pool's rows (principals of
 * any status, so a released name counts), the users' handles and the organizations' roots. A held name keeps working; this shows what the rule
 * that refuses new claims found already taken before it went live. It writes nothing and prints no e-mail address or token: the name, the
 * kind, the status and the owner's id.
 *
 * It is a script to run on a STACK (a development or disposable database). On a production server it needs its own register row: do not
 * run it there on the strength of this file.
 *
 *   pnpm tsx scripts/check-amalit-roots9896.ts
 *
 * Exit 0 when nothing holds such a root, 3 when something does (the lines say what).
 */
import '../src/composition/hooks.js'; // AGENTS.md: a stand-alone entry point that uses the shared client starts with it
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import { AMALIT_ROOT_LABEL, AMALIT_ROOT_PREFIX } from '../src/modules/auth/lib/principal/mintPrincipal.js';

/** A root with the word inside it, between two dots (#10052): the other half of the pattern, beside the prefix. */
const INSIDE = `.${AMALIT_ROOT_LABEL}.`;

export async function listAmalitRoots(
  db: Pick<PrismaClient, 'principal' | 'user' | 'organization'>,
  out: (line: string) => void = console.log,
): Promise<number> {
  const principals = await db.principal.findMany({ where: { OR: [{ name: { startsWith: AMALIT_ROOT_PREFIX, mode: 'insensitive' } }, { name: { contains: INSIDE, mode: 'insensitive' } }] }, orderBy: { name: 'asc' }, select: { name: true, kind: true, status: true } });
  const users = await db.user.findMany({ where: { OR: [{ handle: { startsWith: AMALIT_ROOT_PREFIX, mode: 'insensitive' } }, { handle: { contains: INSIDE, mode: 'insensitive' } }] }, orderBy: { handle: 'asc' }, select: { id: true, handle: true } });
  const orgs = await db.organization.findMany({ where: { OR: [{ urn: { startsWith: AMALIT_ROOT_PREFIX, mode: 'insensitive' } }, { urn: { contains: INSIDE, mode: 'insensitive' } }] }, orderBy: { urn: 'asc' }, select: { id: true, urn: true } });
  out(['source', 'root', 'kind_or_id', 'status'].join('\t'));
  for (const p of principals) out(['principal', p.name, p.kind, p.status].join('\t'));
  for (const u of users) out(['user', u.handle ?? '-', u.id, '-'].join('\t'));
  for (const o of orgs) out(['organization', o.urn, o.id, '-'].join('\t'));
  out(`prefix ${AMALIT_ROOT_PREFIX} or inside ${INSIDE} (any case): ${principals.length} principal rows (every status), ${users.length} user handles, ${orgs.length} organization roots; a held name appears once as a principal and once as its owner`);
  return principals.length + users.length + orgs.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db } = await import('../src/shared/integrations/db/client.js');
  let found = 0;
  try { found = await listAmalitRoots(db); } finally { await db.$disconnect(); }
  process.exit(found === 0 ? 0 : 3);
}
