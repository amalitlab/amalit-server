/**
 * amalit-server#8927 — lists the open and the stuck registry claims: id, kind, age, attempts, stuck. No name and no reservation token.
 * A stuck claim is resolved by hand (docs/engineering/registry-mode.md, "A stuck claim").
 *
 *   pnpm admin:registry-claims
 */
import '../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../src/generated/prisma/index.js';

export async function listRegistryClaims(db: Pick<PrismaClient, 'registryClaim'>, now = new Date(), out: (line: string) => void = console.log): Promise<number> {
  const rows = await db.registryClaim.findMany({ orderBy: { createdAt: 'asc' }, select: { id: true, kind: true, createdAt: true, attempts: true, stuckAt: true } });
  out(['id', 'kind', 'age_s', 'attempts', 'stuck'].join('\t'));
  for (const r of rows) {
    out([r.id, r.kind, Math.round((now.getTime() - r.createdAt.getTime()) / 1000), r.attempts, r.stuckAt ? r.stuckAt.toISOString() : '-'].join('\t'));
  }
  return rows.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db } = await import('../src/shared/integrations/db/client.js');
  await listRegistryClaims(db);
  await db.$disconnect();
}
