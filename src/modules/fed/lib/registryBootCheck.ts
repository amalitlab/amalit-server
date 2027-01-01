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

/** True when the registry settings are not set but the database holds a receipt or an open claim: a joined server that lost its settings. */
export async function registryRowsWithoutSettings(
  db: Pick<PrismaClient, 'registryReceipt' | 'registryClaim'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return !activeRegistryConfig(env) && (await holdsRegistryRows(db));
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
  // A database that cannot be read cannot show that this server is an island, so the question is not answered "no": the error
  // propagates and production does not start (outside production too, as every other boot step that reads the database does).
  const holds = await holdsRegistryRows(db);
  if (!holds) return;
  const message =
    'This server has joined the registry (its database holds receipts or open claims) but REGISTRY_URL, REGISTRY_SERVER_ID and ' +
    'REGISTRY_SERVER_KEYRING are not set. Set them to run it; without them it would give out names the registry holds for others.';
  if (env.NODE_ENV === 'production') throw new Error(message);
  console.warn(`registry.settings_missing: ${message}`);
}
