/**
 * The operator script's logic (scripts/detach-transferred-triggers.ts, hadron-internal#267), as a function of its arguments and
 * a database, so every path is tested in-process. The script only wires the real database, the mail sender and the process.
 *
 * Strict options: an option it does not know (`--ids`, `--actr`), a value that looks like an option (`--actor --apply`) and a
 * missing value are errors, never "no filter". Nothing is re-attached by default: name `--id` records, or say `--all`.
 */
import { parseArgs } from 'node:util';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import {
  detachLeftBehindTriggers, listLeftBehindTriggers, previewReattach, reattachDetachedTriggers, type DetachNotice,
} from './transferredTriggers.js';

export interface CliResult { code: number; out: string; err: string }
export interface CliEnv {
  /** Tells an organization's owners by mail; absent when no sender is configured. */
  notifyOwners?: (notice: DetachNotice) => Promise<void>;
}

export const CLI_USAGE = 'usage: list | detach --actor <who> [--apply] | reattach --actor <who> (--all | --id <detachmentId> ...) [--allow-memory-elsewhere] [--apply]';

export async function runDetachCli(argv: string[], db: PrismaClient, env: CliEnv = {}): Promise<CliResult> {
  const err: string[] = [];
  const result = (code: number, out = ''): CliResult => ({ code, out, err: err.join('\n') });
  try {
    const { values: opts, positionals } = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        actor: { type: 'string' }, apply: { type: 'boolean' }, all: { type: 'boolean' }, id: { type: 'string', multiple: true },
        'allow-memory-elsewhere': { type: 'boolean' },
      },
    });
    const mode = positionals[0];
    const apply = opts.apply === true;
    if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals.slice(1).join(' ')}`);
    if (mode === 'list') {
      if (opts.actor || opts.apply || opts.all || opts.id || opts['allow-memory-elsewhere']) throw new Error('list takes no options');
      const rows = await listLeftBehindTriggers(db);
      err.push(`${rows.length} trigger(s) left on a source organization (${rows.filter((r) => r.detached).length} already detached)`);
      return result(0, JSON.stringify(rows, null, 2));
    }
    if (mode !== 'detach' && mode !== 'reattach') throw new Error(CLI_USAGE);
    const actor = opts.actor?.trim();
    if (!actor) throw new Error('--actor <who> is required: it is recorded with every change');

    if (mode === 'detach') {
      if (opts.id || opts.all || opts['allow-memory-elsewhere']) throw new Error('detach takes --actor and --apply only');
      if (apply && !env.notifyOwners) err.push('No mail sender is configured: the owners are told in the App log only.');
      const report = await detachLeftBehindTriggers(db, { actor, dryRun: !apply, notifyOwners: apply ? env.notifyOwners : undefined });
      err.push(`${apply ? 'detached' : 'would detach'} ${report.detached.length}, skipped ${report.skipped.length}`);
      const unsent = report.noticeFailures.length + report.orgsWithoutOwners.length;
      if (unsent > 0 || report.skipped.some((s) => s.reason.startsWith('error'))) {
        err.push(`owners NOT told by mail for ${unsent} organization(s), or a row failed (see the report); the App log entries stand`);
        return result(2, JSON.stringify(report, null, 2));
      }
      return result(0, JSON.stringify(report, null, 2));
    }

    const ids = opts.id ?? [];
    if (ids.length === 0 && !opts.all) throw new Error('reattach needs --id <detachmentId> (repeatable) or --all');
    if (ids.length > 0 && opts.all) throw new Error('--id and --all do not go together');
    if (ids.length > 0) {
      const open = new Set((await db.triggerDetachment.findMany({ where: { id: { in: ids }, reattachedAt: null }, select: { id: true } })).map((r) => r.id));
      const unknown = ids.filter((id) => !open.has(id));
      if (unknown.length > 0) throw new Error(`no open detachment record: ${unknown.join(', ')}`); // a mistyped id re-attaches nothing
    }
    const options = { detachmentIds: ids.length ? ids : undefined, allowMemoryElsewhere: opts['allow-memory-elsewhere'] === true };
    if (!apply) {
      const preview = await previewReattach(db, options);
      const refused = preview.filter((p) => !p.wouldRestore).length;
      err.push(`would re-attach ${preview.length - refused}` + (refused ? `, would refuse ${refused} (the Memory is still with another organization; --allow-memory-elsewhere to put them back anyway)` : ''));
      return result(0, JSON.stringify(preview, null, 2));
    }
    const { results } = await reattachDetachedTriggers(db, { actor, ...options });
    const restored = results.filter((r) => r.note === 'restored').length;
    const refused = results.filter((r) => r.note === 'memory-still-elsewhere').length;
    const failed = results.filter((r) => r.note === 'failed').length;
    err.push(`re-attached ${restored} of ${results.length}` + (refused ? `, refused ${refused} (the Memory is still with another organization)` : '') + (failed ? `, ${failed} failed (see the report)` : ''));
    return result(refused > 0 || failed > 0 ? 2 : 0, JSON.stringify(results, null, 2));
  } catch (e) {
    err.push(e instanceof Error ? e.message : String(e));
    return result(1);
  }
}
