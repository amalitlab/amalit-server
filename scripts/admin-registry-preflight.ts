/**
 * amalit-server#8930 (S6) — which local names the registry would refuse, before the backfill claims anything. Read-only on both sides: it asks the registry
 * only `names/check`, paced to 20 calls a minute. It prints names to this terminal (that is its purpose) and writes them to no log.
 *
 *   pnpm admin:registry-preflight [--json]      exit 0 clean, 1 when a name would be refused, 2 on an island or when the registry cannot be asked
 *
 * It runs only after Amalit has approved this server (`names/check` is a signed route for a joined server). Fix each refused name with
 * `pnpm admin:registry-rename-root` before the backfill claims anything. See docs/engineering/registry-mode.md, "Joining with existing accounts".
 */
import '../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import { activeRegistryConfig } from '../src/shared/lib/registryConfig.js';
import { runRegistryPreflight, type PreflightDeps } from '../src/modules/fed/lib/registryPreflight.js';

export async function preflightCli(db: PrismaClient, argv: string[], out: (line: string) => void = console.log, deps: PreflightDeps = {}): Promise<number> {
  if (!activeRegistryConfig()) {
    out('This server has not joined a registry (REGISTRY_URL, REGISTRY_SERVER_ID and REGISTRY_SERVER_KEYRING are not all set): nothing to check.');
    return 2;
  }
  let report;
  try {
    report = await runRegistryPreflight(db, deps);
  } catch (err) {
    out(`The registry could not be asked (${(err as Error)?.name ?? 'error'}). Nothing was changed.`);
    return 2;
  }
  if (argv.includes('--json')) {
    out(JSON.stringify(report));
  } else {
    const c = report.counts;
    out(`active principals: ${c.activePrincipalsUser} users, ${c.activePrincipalsOrg} organizations`);
    out(`live users without a principal row: ${c.usersWithoutPrincipal}; live organizations without one: ${c.orgsWithoutPrincipal}`);
    out(`already with a receipt: ${c.withReceipt}; still to claim: ${c.toClaim}; the claim limit to ask Amalit for: ${c.claimLimit}`);
    out(`users whose stored handle is not URN-legal (they get a generated handle): ${report.illegalHandles.length}`);
    out(`names the registry would refuse: ${report.refused.length}`);
    for (const r of report.refused) out(['refused', r.reason, r.kind, r.of === 'principal' ? `principal ${r.principalId}` : `${r.kind} ${r.ownerId} (no principal row)`, r.name].join('\t'));
  }
  return report.refused.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db } = await import('../src/shared/integrations/db/client.js');
  const code = await preflightCli(db, process.argv.slice(2));
  await db.$disconnect();
  process.exit(code);
}
