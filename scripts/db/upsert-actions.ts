/**
 * #3668 (S1a): the deploy-time write of the platform's actions, run by scripts/docker-start.sh after `migrate deploy`, as the OWNER
 * role (the serve role holds no write on `actions`). Never deletes. Since #9262 (QAAI = A, cor:acl:140:02) it inserts new names only
 * and REFUSES a definition whose meaning differs from the stored row of the same name: it writes nothing and the boot stops.
 *
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/upsert-actions.ts
 *
 * Exit codes: 0 ok, 1 failed, 2 no database URL, 3 refused (a changed meaning). It prints counts and fixed lines only, never a URL or
 * an error body. A refusal is also written, one `<action> <field>` per line, to the private file ACTIONS_REFUSED_FILE names (when set),
 * which docker-start.sh prints after checking each name's shape: its own output goes to a log the boot never shows.
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { ActionMeaningChangedError, PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from '../../src/modules/platform/lib/grants/actions.js';

export async function main(env: NodeJS.ProcessEnv, log: (line: string) => void, list: readonly ActionDefinition[] = PLATFORM_ACTIONS): Promise<number> {
  const url = env.DATABASE_URL;
  if (!url) { log('db.actions_upsert.database_url_missing'); return 2; }
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    const r = await upsertPlatformActions(client, list);
    log(`db.actions_upsert inserted=${r.inserted} unchanged=${r.unchanged}`);
    return 0;
  } catch (e) {
    if (e instanceof ActionMeaningChangedError) {
      for (const c of e.changes) log(`db.actions_upsert.refused action=${c.action} field=${c.field}`);
      try {
        if (env.ACTIONS_REFUSED_FILE) writeFileSync(env.ACTIONS_REFUSED_FILE, e.changes.map((c) => `${c.action} ${c.field}\n`).join(''), { mode: 0o600 });
      } catch {
        log('db.actions_upsert.refused_file_failed'); // still a refusal: the lines above name each action and field
      }
      return 3;
    }
    log('db.actions_upsert_failed');
    return 1;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.env, (line) => console.error(line));
}
