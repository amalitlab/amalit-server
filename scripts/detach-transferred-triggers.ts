/**
 * hadron-internal#267: find, switch off and re-attach the triggers a Memory transfer left on the source organization.
 *
 *   pnpm tsx scripts/detach-transferred-triggers.ts list
 *   pnpm tsx scripts/detach-transferred-triggers.ts detach   --actor <who> [--apply]
 *   pnpm tsx scripts/detach-transferred-triggers.ts reattach --actor <who> (--all | --id <detachmentId> ...) [--allow-memory-elsewhere] [--apply]
 *
 * `list` reads and writes nothing. `detach` and `reattach` are a dry run (they print what they would do) until `--apply`.
 * A re-attach refuses a trigger whose Memory is still with another organization unless `--allow-memory-elsewhere`.
 * It runs against the DATABASE_URL it is given: this file authorizes no production run. A production read and a production
 * write each need their own recorded grant (hadron-internal#267), and the detach is not run where `list` finds no rows.
 * Output names organizations, Apps and triggers of the source organizations: keep it inside the operator's own tooling.
 * The logic is in src/modules/platform/lib/triggers/detachCli.ts (tested in-process); this file wires the database and the mail.
 */
import '../src/composition/hooks.js';
import { db } from '../src/shared/integrations/db/client.js';
import { isEmailSenderConfigured } from '../src/modules/auth/auth/email.js';
import { runDetachCli } from '../src/modules/platform/lib/triggers/detachCli.js';
import { tellOwnersByEmail } from '../src/modules/platform/lib/triggers/detachNotice.js';

runDetachCli(process.argv.slice(2), db, { notifyOwners: isEmailSenderConfigured() ? tellOwnersByEmail(db) : undefined })
  .then((r) => {
    if (r.out) console.log(r.out);
    if (r.err) console.error(r.err);
    process.exitCode = r.code;
  })
  .catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; })
  .finally(() => db.$disconnect());
