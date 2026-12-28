/**
 * hadron-internal#267: find, switch off and re-attach the triggers a Memory transfer left on the source organization.
 *
 *   pnpm tsx scripts/detach-transferred-triggers.ts list
 *   pnpm tsx scripts/detach-transferred-triggers.ts detach   --actor <who> [--apply]
 *   pnpm tsx scripts/detach-transferred-triggers.ts reattach --actor <who> [--apply] [--id <detachmentId> ...]
 *
 * `list` reads and writes nothing. `detach` and `reattach` are a dry run (they print what they would do) until `--apply`.
 * It runs against the DATABASE_URL it is given: this file authorizes no production run. A production read and a production
 * write each need their own recorded grant (hadron-internal#267), and the detach is not run where `list` finds no rows.
 * Output names organizations, Apps and triggers of the source organizations: keep it inside the operator's own tooling.
 */
import '../src/composition/hooks.js';
import { db } from '../src/shared/integrations/db/client.js';
import { isEmailSenderConfigured } from '../src/modules/auth/auth/email.js';
import { tellOwnersByEmail } from '../src/modules/platform/lib/triggers/detachNotice.js';
import {
  detachLeftBehindTriggers, listLeftBehindTriggers, reattachDetachedTriggers,
} from '../src/modules/platform/lib/triggers/transferredTriggers.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`); // `--actor --apply` is not the actor "--apply"
  return value;
}
/** Every value of a repeatable option; an option with no value (or one that starts with --) is an error, never "no filter". */
function all(name: string): string[] {
  const values: string[] = [];
  process.argv.forEach((a, i) => {
    if (a !== `--${name}`) return;
    const value = process.argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    values.push(value);
  });
  return values;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const apply = process.argv.includes('--apply');
  if (mode === 'list') {
    const rows = await listLeftBehindTriggers(db);
    console.log(JSON.stringify(rows, null, 2));
    console.error(`${rows.length} trigger(s) left on a source organization (${rows.filter((r) => r.detached).length} already detached)`);
    return;
  }
  if (mode !== 'detach' && mode !== 'reattach') throw new Error('usage: list | detach --actor <who> [--apply] | reattach --actor <who> [--apply] [--id <detachmentId>]');
  const actor = arg('actor');
  if (!actor) throw new Error('--actor <who> is required: it is recorded with every change');
  if (mode === 'detach') {
    if (apply && !isEmailSenderConfigured()) console.error('No mail sender is configured: the owners are told in the App log only.');
    const report = await detachLeftBehindTriggers(db, {
      actor, dryRun: !apply, notifyOwners: apply && isEmailSenderConfigured() ? tellOwnersByEmail(db) : undefined,
    });
    console.log(JSON.stringify(report, null, 2));
    console.error(`${apply ? 'detached' : 'would detach'} ${report.detached.length}, skipped ${report.skipped.length}`);
    if (report.noticeFailures.length > 0 || report.orgsWithoutOwners.length > 0) {
      console.error(`owners NOT told by mail for ${report.noticeFailures.length + report.orgsWithoutOwners.length} organization(s) (see the report); the App log entries stand`);
      process.exitCode = 2;
    }
    return;
  }
  const ids = all('id');
  if (ids.length > 0) {
    const open = new Set((await db.triggerDetachment.findMany({ where: { id: { in: ids }, reattachedAt: null }, select: { id: true } })).map((r) => r.id));
    const unknown = ids.filter((id) => !open.has(id));
    if (unknown.length > 0) throw new Error(`no open detachment record: ${unknown.join(', ')}`); // a mistyped id re-attaches nothing
  }
  if (!apply) {
    const open = await db.triggerDetachment.findMany({ where: { reattachedAt: null, ...(ids.length ? { id: { in: ids } } : {}) }, orderBy: { id: 'asc' } });
    // A re-attach puts the trigger back as it was, so it runs again against a Memory the organization may still not own.
    const memories = await db.memory.findMany({ where: { id: { in: open.map((r) => r.memoryId) } }, select: { id: true, organizationId: true } });
    const owner = new Map(memories.map((m) => [m.id, m.organizationId]));
    console.log(JSON.stringify(open.map((r) => ({ ...r, memoryStillElsewhere: owner.get(r.memoryId) !== r.organizationId })), null, 2));
    console.error(`would re-attach ${open.length}`);
    return;
  }
  const { results } = await reattachDetachedTriggers(db, { actor, detachmentIds: ids.length ? ids : undefined });
  console.log(JSON.stringify(results, null, 2));
  console.error(`re-attached ${results.length}`);
}

main().then(() => db.$disconnect(), (e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; return db.$disconnect(); });
