/**
 * #8881 (#6382 W7; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, B4 and 4.2;
 * hrn:node:hadronmemory.com:specs:cor:agt:040:07) — the App-level boot-prompt pointer of an (App, Agent) pair lives on the pair's
 * Workers, each marked with its source (`workers.boot_prompt_source`):
 *
 *  - OWN: a person set it on that Worker (`setWorkerBootPrompt`, a Worker compile). An App-level write keeps it (QAFS = a).
 *  - APP: the App-level pointer. An App-level compile and `setAppAgentBootPrompt` write it to every non-retired Worker of the pair
 *    whose source is not OWN ({@link writeAppPointerToWorkers}), so every APP Worker of the pair holds the same pointer.
 *
 * One module, so the serve, the adoption of a new Worker, the worker-session refresh check (V53) and the casting licence check
 * cannot read "the App's pointer" differently.
 *
 * The pair lock (`lockInstallWorkers`) orders an App-level write against every act that makes, revives or moves a Worker of the
 * pair: both hold it, so a Worker made meanwhile either exists when the write runs (and is written) or adopts what it wrote.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';
import { readInstallBootPrompt } from '../appInstallations.js';
import type { StoredBootPromptPointer } from '../bootPromptPointer.js';

type Tx = Prisma.TransactionClient;

/**
 * Runs `write` with the transaction marked as the App-level writer (`hadron.boot_prompt_app_write`, transaction-local), so the
 * expand-safety trigger (prisma/worker-boot-prompt-source-invariants.sql) leaves an APP Worker's source APP when this writes it a
 * different pointer. Without the mark, a pointer change that leaves the source APP is the previous image writing a person's
 * pointer, and reads OWN. The mark is cleared again once `write` has succeeded, so nothing else in the transaction inherits it. When
 * `write` throws, the mark is left as it is: the error is the caller's and the transaction is aborted (a statement after it would fail
 * with 25P02 and replace it); the mark is transaction-local, so the rollback ends it.
 *
 * Until the Worker contract slice (W9) drops the trigger, one case stays open: during the expand window the previous image writing a
 * person's pointer for the very node the App already points to leaves the source APP (`IS DISTINCT FROM` is false for the same node),
 * and the next App-level change then replaces it. W9 ends it with the trigger. The trigger's own file is carried verbatim by the
 * 20261228160000 migration, which is why this note lives here (#9243).
 */
async function asAppPointerWrite<T>(tx: Tx, write: () => Promise<T>): Promise<T> {
  await tx.$queryRaw`SELECT set_config('hadron.boot_prompt_app_write', 'on', true)`;
  const result = await write();
  await tx.$queryRaw`SELECT set_config('hadron.boot_prompt_app_write', '', true)`;
  return result;
}

/**
 * The App's pointer as a serve with no Worker reads it (chat, run, Agent-only bind, cast preview): the pointer of the OLDEST
 * non-retired Worker of the pair whose source is APP, or null. Never a Worker's own (OWN) pointer, so one Worker's customisation is
 * never served to everyone; with every Worker customised there is none (Q19), and the serve falls to the Agent's pointer.
 */
export async function appPointerOnWorkers(
  db: Db,
  appId: string,
  agentId: string,
  exceptWorkerIds: readonly string[] = [],
): Promise<StoredBootPromptPointer | null> {
  const w = await db.worker.findFirst({
    where: {
      appId, agentId, retiredAt: null, bootPromptSource: 'APP', bootPromptNodeId: { not: null },
      ...(exceptWorkerIds.length ? { id: { notIn: [...exceptWorkerIds] } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { bootPromptNodeId: true, bootPromptUrn: true },
  });
  return w ?? null;
}

/**
 * The App's CURRENT pointer, for a Worker that is made, revived or moved into the pair (QAHI = A) and for the checks that ask what
 * the App serves: the Workers' ({@link appPointerOnWorkers}), else the installation's old home (`AppAgent` row, or the derived
 * install's customisation), which `setBootPromptPointer` still writes beside the Workers until the contract slice (W9) drops it.
 * The old home answers only where no Worker of the pair holds the App's pointer: a pair whose Workers are all customised (Q19),
 * or one whose Workers were made before this slice and not yet written. Null when neither holds one.
 */
export async function currentAppPointer(
  db: Db,
  appId: string,
  agentId: string,
  exceptWorkerIds: readonly string[] = [],
): Promise<StoredBootPromptPointer | null> {
  const onWorkers = await appPointerOnWorkers(db, appId, agentId, exceptWorkerIds);
  if (onWorkers) return onWorkers;
  const install = await readInstallBootPrompt(db as never, appId, agentId);
  return install?.bootPromptNodeId ? { bootPromptNodeId: install.bootPromptNodeId, bootPromptUrn: install.bootPromptUrn } : null;
}

/**
 * The App-level write's Worker half: every non-retired Worker of the pair whose source is not OWN takes `pointer` with source APP,
 * or, on a clear, none. The caller holds the pair lock and the pair's Worker rows (`lockPairWorkersForAppPointer`,
 * bootPromptPointer.ts). A Worker made, revived or moved into the pair takes the same pair lock, so none arrives between that
 * lock and this write. Returns the Workers written.
 */
export async function writeAppPointerToWorkers(
  tx: Tx,
  appId: string,
  agentId: string,
  pointer: StoredBootPromptPointer | null,
): Promise<number> {
  const set = pointer?.bootPromptNodeId
    ? { bootPromptNodeId: pointer.bootPromptNodeId, bootPromptUrn: pointer.bootPromptUrn, bootPromptSource: 'APP' as const }
    : { bootPromptNodeId: null, bootPromptUrn: null, bootPromptSource: null };
  const { count } = await asAppPointerWrite(tx, () => tx.worker.updateMany({
    where: { appId, agentId, retiredAt: null, OR: [{ bootPromptSource: null }, { bootPromptSource: 'APP' }] },
    data: set,
  }));
  return count;
}

/**
 * QAHI = A: Workers made, revived or moved into the pair take the App's current pointer ({@link currentAppPointer}, read without
 * them), source APP, or none when the App has none; a Worker whose source is OWN keeps its own (QAFS = a). The caller holds the
 * pair lock (`lockInstallWorkers`) and the Workers' rows.
 */
export async function adoptAppPointer(tx: Tx, appId: string, agentId: string, workerIds: readonly string[]): Promise<void> {
  if (!workerIds.length) return;
  const pointer = await currentAppPointer(tx as unknown as Db, appId, agentId, workerIds);
  const set = pointer
    ? { bootPromptNodeId: pointer.bootPromptNodeId, bootPromptUrn: pointer.bootPromptUrn, bootPromptSource: 'APP' as const }
    : { bootPromptNodeId: null, bootPromptUrn: null, bootPromptSource: null };
  await asAppPointerWrite(tx, () => tx.worker.updateMany({
    where: { id: { in: [...workerIds] }, appId, agentId, OR: [{ bootPromptSource: null }, { bootPromptSource: 'APP' }] },
    data: set,
  }));
}
