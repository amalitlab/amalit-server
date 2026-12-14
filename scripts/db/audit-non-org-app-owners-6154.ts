/**
 * #6154 (Holger's QCS ruling 2026-12-04, cor:dmo:050:12): list every organization-owned App that has an
 * owner-role member with no live membership of that organization.
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/audit-non-org-app-owners-6154.ts
 *
 * READ-ONLY: one SELECT, no write, no flag that writes. What becomes of the owners it lists is NOT ruled; the
 * findings go back to Holger before anything changes. Output is ids, the role and the time the member was added:
 * no names, handles or emails.
 *
 * Soft-deleted Apps and organizations are listed too, each line saying which is deleted. "Live membership" is an
 * OrgMember row of the owning organization with `deleted_at` null, of any org role, while that organization is itself
 * live (the grant guard's rule, `LIVE_ORG_MEMBERSHIP`): every owner under a deleted organization is listed. User-owned Apps are not listed
 * (the rule is about an organization's App).
 *
 * NO production run, not even this one, is granted by this file: it needs its own authorizations-register row
 * (CLAUDE.md, "Production database").
 *
 * Exit codes: 0 nothing found; 1 owners found, or failed; 2 usage.
 */
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';

const TAG = 'db.non_org_app_owners_audit';

export interface AuditNonOrgOwnersIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

export async function main(argv: readonly string[], io: AuditNonOrgOwnersIo): Promise<number> {
  if (argv.length !== 0) {
    io.log(`${TAG}.usage: (no arguments; read-only)`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  let db: PrismaClient | undefined;
  try {
    db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
    const rows = await db.$queryRaw<Array<{ app_id: string; organization_id: string; user_id: string; role: string; added_at: Date; app_deleted: boolean; org_deleted: boolean }>>`
      SELECT am.app_id, a.organization_id, am.user_id, am.role, am.created_at AS added_at,
             a.deleted_at IS NOT NULL AS app_deleted, o.deleted_at IS NOT NULL AS org_deleted
      FROM app_members am
      JOIN apps a ON a.id = am.app_id
      JOIN organizations o ON o.id = a.organization_id
      WHERE am.role = 'owner'
        AND a.organization_id IS NOT NULL
        AND (o.deleted_at IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM org_members om
          WHERE om.organization_id = a.organization_id AND om.user_id = am.user_id AND om.deleted_at IS NULL))
      ORDER BY am.created_at, am.app_id, am.user_id`;
    for (const r of rows) {
      io.log(`${TAG}.owner app=${r.app_id} org=${r.organization_id} user=${r.user_id} role=${r.role} added=${r.added_at.toISOString()} app_deleted=${r.app_deleted} org_deleted=${r.org_deleted}`);
    }
    io.log(`${TAG} read_only found=${rows.length}`);
    return rows.length > 0 ? 1 : 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    io.log(`${TAG}.failed error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
    return 1;
  } finally {
    await db?.$disconnect().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.log(`${TAG}.failed error=unknown`); process.exitCode = 1; });
}
