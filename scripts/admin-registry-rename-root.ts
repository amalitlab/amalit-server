/**
 * amalit-server#8930 (S6, QAMM) — the operator renames the root of an account whose name the registry refuses, LOCALLY ONLY (it reserves, confirms and reports
 * nothing), and the person is told their new handle by email. It changes only a name the preflight lists, checked again here.
 *
 *   pnpm admin:registry-rename-root --principal <id> [--to <name>]
 *   pnpm admin:registry-rename-root --user <id> | --org <id> [--to <name>]     (an account the preflight lists with no principal row)
 *
 * Exit 0 renamed, 1 refused (the reason is printed), 2 usage. Refused once the principal has a receipt (then it is a normal rename, S4).
 */
import '../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import { RegistryRenameRefused, renameRefusedRoot, type RenameTarget } from '../src/modules/fed/lib/registryRename.js';
import type { PreflightDeps } from '../src/modules/fed/lib/registryPreflight.js';

const valueOf = (argv: string[], flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};

export async function renameRootCli(db: PrismaClient, argv: string[], out: (line: string) => void = console.log, deps: PreflightDeps = {}): Promise<number> {
  const principalId = valueOf(argv, '--principal');
  const userId = valueOf(argv, '--user');
  const orgId = valueOf(argv, '--org');
  const given = [principalId, userId, orgId].filter((v) => v !== undefined);
  if (given.length !== 1 || !given[0]) {
    out('Usage: pnpm admin:registry-rename-root (--principal <id> | --user <id> | --org <id>) [--to <name>]');
    return 2;
  }
  const target: RenameTarget = principalId ? { principalId } : userId ? { userId } : { orgId: orgId! };
  const to = valueOf(argv, '--to');
  try {
    const r = await renameRefusedRoot(db, target, { ...deps, ...(to !== undefined ? { to } : {}) });
    out(`renamed (${r.kind}): ${r.oldName} -> ${r.newName}. Nothing was claimed at the registry. A notice goes to the account's address where there is one (a send that fails is logged, not retried).`);
    return 0;
  } catch (err) {
    if (err instanceof RegistryRenameRefused) {
      out(err.message);
      return 1;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db } = await import('../src/shared/integrations/db/client.js');
  const code = await renameRootCli(db, process.argv.slice(2));
  await db.$disconnect();
  process.exit(code);
}
