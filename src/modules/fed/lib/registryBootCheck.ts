/**
 * amalit-server#8924 — a server that has joined the registry and lost its settings must not run. With no registry settings (an
 * island) but a receipt or an open claim in the database, it would hand out names the registry holds for others, and leave its open
 * claims unreported. One exported function, so the host script of S3c (`scripts/admin-mint-token.ts`) asks the same question.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';

/** True when this server holds a registry receipt or an open claim. */
export async function holdsRegistryRows(db: Pick<PrismaClient, 'registryReceipt' | 'registryClaim'>): Promise<boolean> {
  const [receipt, claim] = await Promise.all([db.registryReceipt.findFirst({ select: { principalId: true } }), db.registryClaim.findFirst({ select: { id: true } })]);
  return receipt !== null || claim !== null;
}

/**
 * Refuses (throws) in production when the registry settings are unset and the database holds receipts or open claims; outside production
 * it logs the same line and goes on, as the half-set check does. The message names the three settings and no value.
 */
export async function assertNoRegistryRowsWithoutSettings(
  db: Pick<PrismaClient, 'registryReceipt' | 'registryClaim'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (activeRegistryConfig(env)) return;
  let holds: boolean;
  try {
    holds = await holdsRegistryRows(db);
  } catch {
    // A database that cannot be read at boot is the readiness probe's and the first query's to report, as for every other
    // boot step; this check answers only from rows it can read.
    console.warn('registry.boot_check_skipped: the database could not be read.');
    return;
  }
  if (!holds) return;
  const message =
    'This server has joined the registry (its database holds receipts or open claims) but REGISTRY_URL, REGISTRY_SERVER_ID and ' +
    'REGISTRY_SERVER_KEYRING are not set. Set them to run it; without them it would give out names the registry holds for others.';
  if (env.NODE_ENV === 'production') throw new Error(message);
  console.warn(`registry.settings_missing: ${message}`);
}
