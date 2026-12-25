import type { Prisma } from '../../../../generated/prisma/index.js';

/**
 * Serialize ticker creation, renames, cadence edits and settings changes per App,
 * so the live cap, the slug mint, the live-name rule and the cadence floor cannot
 * race. Taken BEFORE the ticker row everywhere (create and settings hold no ticker
 * row; subscribe takes the ticker row and never this), so there is no cycle.
 */
export async function lockAppTickers(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`tickers:${appId}`}, 0))`;
}
