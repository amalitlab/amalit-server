/**
 * hadron-internal#267: find, switch off and re-attach the triggers a Memory transfer left on the source organization.
 *
 *   pnpm tsx scripts/detach-transferred-triggers.ts list
 *   pnpm tsx scripts/detach-transferred-triggers.ts detach   --actor <who> [--apply]
 *   pnpm tsx scripts/detach-transferred-triggers.ts reattach --actor <who> (--all | --id <detachmentId> ...) [--allow-memory-elsewhere] [--apply]
 *
 * `list` reads and writes nothing. `detach` and `reattach` are a dry run (they print what they would do) until `--apply`.
 * It runs against the DATABASE_URL it is given: this file authorizes no production run. A production read and a production
 * write each need their own recorded grant (hadron-internal#267), and the detach is not run where `list` finds no rows.
 * Output names organizations, Apps and triggers of the source organizations: keep it inside the operator's own tooling.
 */
import '../src/composition/hooks.js';
import { parseArgs } from 'node:util';
import { db } from '../src/shared/integrations/db/client.js';
import { isEmailSenderConfigured } from '../src/modules/auth/auth/email.js';
import { tellOwnersByEmail } from '../src/modules/platform/lib/triggers/detachNotice.js';
import {
  detachLeftBehindTriggers, listLeftBehindTriggers, reattachDetachedTriggers,
} from '../src/modules/platform/lib/triggers/transferredTriggers.js';

// A strict parser: an option it does not know (`--ids`, `--id=x`, `--actr`), a value that looks like an option (`--actor --apply`)
// and a missing value are errors, never "no filter". Nothing is re-attached by default: name `--id` records, or say `--all`.
const parse = () => parseArgs({
  args: process.argv.slice(2), allowPositionals: true, strict: true,
  options: {
    actor: { type: 'string' }, apply: { type: 'boolean' }, all: { type: 'boolean' }, id: { type: 'string', multiple: true },
    'allow-memory-elsewhere': { type: 'boolean' },
  },
});

async function main(): Promise<void> {
  const { values: opts, positionals } = parse();
  const mode = positionals[0];
  const apply = opts.apply === true;
  if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals.slice(1).join(' ')}`);
  if (mode === 'list') {
    if (opts.actor || opts.apply || opts.all || opts.id || opts['allow-memory-elsewhere']) throw new Error('list takes no options');
    const rows = await listLeftBehindTriggers(db);
    console.log(JSON.stringify(rows, null, 2));
    console.error(`${rows.length} trigger(s) left on a source organization (${rows.filter((r) => r.detached).length} already detached)`);
    return;
  }
  if (mode !== 'detach' && mode !== 'reattach') throw new Error('usage: list | detach --actor <who> [--apply] | reattach --actor <who> (--all | --id <detachmentId> ...) [--allow-memory-elsewhere] [--apply]');
  const actor = opts.actor;
  if (!actor) throw new Error('--actor <who> is required: it is recorded with every change');
  if (mode === 'detach') {
    if (opts.id || opts.all || opts['allow-memory-elsewhere']) throw new Error('detach takes --actor and --apply only');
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
  const ids = opts.id ?? [];
  if (ids.length === 0 && !opts.all) throw new Error('reattach needs --id <detachmentId> (repeatable) or --all');
  if (ids.length > 0 && opts.all) throw new Error('--id and --all do not go together');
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
  const { results } = await reattachDetachedTriggers(db, { actor, detachmentIds: ids.length ? ids : undefined, allowMemoryElsewhere: opts['allow-memory-elsewhere'] === true });
  console.log(JSON.stringify(results, null, 2));
  console.error(`re-attached ${results.length}`);
}

main().then(() => db.$disconnect(), (e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; return db.$disconnect(); });
