/**
 * #8876 (#6382 W3): the nameless PLATFORM Worker an install makes, for a fixture that installs by writing the `app_agents` row
 * directly. Since W3 an installed Agent's last Worker is retired only by an uninstall (WORKER_LAST_OF_INSTALL), so a test that
 * retires or deletes the one Worker it cast adds this one first, as `installAgentIntoApp` would have made it.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

export async function addInstallWorker(db: Pick<PrismaClient, 'worker'>, appId: string, agentId: string): Promise<{ id: string }> {
  const id = generateId();
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId, name: null, slug: id, runBy: 'PLATFORM' },
    select: { id: true },
  });
}
