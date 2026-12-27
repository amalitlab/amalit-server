/**
 * #8736 (ruling QAFI = b; hrn:node:hadronmemory.com:specs:cor:dmo:010:05): remove the Agent-memory links that already dangle, because their
 * memory was soft-deleted, or belongs to a soft-deleted organization, before the delete doors removed their links in their own transaction.
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/backfill-dangling-agent-memory-links-8736.ts            # dry run (the default): counts, writes nothing
 *   DATABASE_URL=<url> pnpm tsx scripts/db/backfill-dangling-agent-memory-links-8736.ts --apply    # hard-delete them, in bounded batches
 *
 * SCOPE: exactly the `agent_memory_items` rows whose memory has `deleted_at` set, or whose memory's organization has `deleted_at` set
 * (`DANGLING_AGENT_LINK`, the predicate the delete doors' cascade and the tests share). A pure link is truly removed, not tombstoned
 * (cor:dmo:010:04), and the rows removed include link rows already soft-deleted. Never a link to a live memory in a live organization.
 * Restoring a memory later does not bring a removed link back.
 *
 * VEHICLE: this script, not a migration. The dry run is the READ-ONLY COUNT the gate requires before any apply: it reads counts only.
 * Safe to repeat and beside live writers: each batch deletes its ids only while they still dangle (a memory restored meanwhile
 * keeps its link, #8847), a batch whose rows were all restored meanwhile is passed over, and a second apply finds nothing. Batches are `BATCH_SIZE`
 * rows.
 *
 * BEFORE `--apply`, TAKE A BACKUP (#8847 item 5). The apply HARD-deletes: the rows are gone, not tombstoned, and nothing in the
 * database keeps them. The script logs counts only, never which links it removed, so the backup is the only record to restore
 * from.
 *
 * NO production run, not even the dry run, is granted by this file: each needs its own register grant (AGENTS.md, "Production database").
 * Output is counts, never an id, a name or a role.
 *
 * Exit codes: 0 done (dry run: reported); 1 failed; 2 usage.
 */
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { countDanglingAgentLinks, removeDanglingAgentLinks } from '../../src/modules/platform/lib/agentMemoryLinkCascade.js';

const TAG = 'db.backfill_dangling_agent_memory_links_8736';
export const BATCH_SIZE = 500;

export interface BackfillIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

export async function main(argv: readonly string[], io: BackfillIo): Promise<number> {
  const apply = argv.length === 1 && argv[0] === '--apply';
  const dryRun = argv.length === 0 || (argv.length === 1 && argv[0] === '--dry-run');
  if (!apply && !dryRun) {
    io.log(`${TAG}.usage: [--dry-run | --apply]`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  let db: PrismaClient | undefined;
  let removed = 0;
  try {
    db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
    const { total, live } = await countDanglingAgentLinks(db);
    io.log(`${TAG} ${apply ? 'before' : 'dry_run'} dangling=${total} live=${live} soft_deleted=${total - live}`);
    if (!apply) return 0;
    removed = await removeDanglingAgentLinks(db, BATCH_SIZE, (n) => { removed = n; });
    io.log(`${TAG} applied removed=${removed}`);
    return 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    io.log(`${TAG}.failed removed_so_far=${removed} error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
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
