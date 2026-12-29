import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #1709 — the database facts of host operations (prisma/host-operation-invariants.sql),
 * tested at the database rather than through a resolver: the closed set and its
 * typed arguments, the forward-only status, the same-App worker, and the kept
 * record of host-key use. Plus the shared writer shapes (types.ts).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { HOST_OPERATION_TYPES, isHostToken, validateHostOperation, HostOperationArgsError } from './types.js';

let app: { id: string };
let otherApp: { id: string };
let kit: { id: string };
let zed: { id: string };
let user: { id: string };

async function expectCheck(p: Promise<unknown>, re: RegExp = /chk_host_operations_shape|23514|check constraint/) {
  await expect(p).rejects.toThrow(re);
}

const op = (data: Record<string, unknown> = {}) =>
  db.hostOperation.create({
    data: {
      id: generateId(), appId: app.id, hostId: 'orca1', type: 'worktree.create', workerId: kit.id,
      args: { workerId: kit.id, repo: 'hadron-server', baseBranch: 'main', branchName: 'kit/x', label: 'kit-x' },
      issuedBy: 'user', issuedByUserId: user.id,
      ...data,
    } as any,
  });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Inv', urn: `hostinv-${n}.example` } });
  user = await db.user.create({ data: { githubId: 81_000_000 + n, githubUsername: `hi-${n}`, roles: ['READER'] }, select: { id: true } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'A', urn: `${org.urn}:a`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'T', urn: `${org.urn}:t` }, select: { id: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'O', urn: `${org.urn}:o` }, select: { id: true } });
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Kit', slug: 'kit' }, select: { id: true } });
  zed = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: otherApp.id, agentId: agent.id, name: 'Zed', slug: 'zed' }, select: { id: true } });
});

describe('the invariants file', () => {
  it('the migration carries a byte-identical copy, and post-push includes it after the file whose token function it uses', () => {
    const now8997 = readFileSync(new URL('../../../../../prisma/host-operation-invariants.sql', import.meta.url), 'utf8');
    // amalit-server#8997 (S6 of #1880) gave host_operation_args_ok a type, worker.relaunch. 20261228130000 carries the
    // function as it is now; every older copy is compared with the file as it was before (the two #8997 lines taken out).
    const L8997 = "    -- amalit-server#8997 (S6 of #1880): start an open host-launched session's agent again, on a single-use grant.\n    WHEN 'worker.relaunch' THEN required := ARRAY['workerId', 'sessionId'];\n";
    expect(now8997).toContain(L8997);
    const argsFnNow = now8997.slice(now8997.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok'), now8997.indexOf('$$;', now8997.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok')) + 3);
    const reissue8997 = readFileSync(new URL('../../../../../prisma/migrations/20261228130000_worker_session_credential_reissue/migration.sql', import.meta.url), 'utf8');
    expect(reissue8997).toContain(argsFnNow);
    // The same function now pins its own search path (newer than the #5096 loop); the older copies had the loop do it.
    const SET8997 = "-- amalit-server#8997: its search path pinned in its own CREATE, as a migration newer than the #5096 loop must (guardSearchPath5096).\nLANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$\n";
    expect(now8997).toContain(SET8997);
    const current4291 = now8997.replace(L8997, '').replace(SET8997, () => 'LANGUAGE plpgsql IMMUTABLE AS $$\n'); // a function: '$$' in a replacement string is one '$'
    // #4291 (S14) widened worker.start once more (an optional `tier`: high, mid or low). 20261116210000_run_settings
    // carries host_operation_args_ok as it is now; every older copy is compared with the file as it was before, so the
    // S14 lines are taken out first and the comparisons below are unchanged.
    const S14_KEYS = "    -- #4291 (S14): a start whose task names a generic tier carries the tier instead of a model.\n";
    const S14_CHECK = "    ELSIF op_type = 'worker.start' AND k = 'tier' THEN\n      IF (v #>> '{}') NOT IN ('high', 'mid', 'low') THEN RETURN false; END IF;\n";
    expect(current4291.includes(S14_KEYS) && current4291.includes(S14_CHECK) && current4291.includes("'lifecycle', 'tier']")).toBe(true);
    // #7057: the session-end request CHECK gained 'withdrawn'. 20261219030000_session_end_request_withdrawn carries the
    // block as it is now; every older copy is compared with the file as it was before (the #7057 lines taken back).
    const SESSION_END_BLOCK = (t: string) => t.slice(t.indexOf("-- cor:agt:050:10 — a request that a task's assignee end its session"), t.indexOf(');\n', t.indexOf('ADD CONSTRAINT chk_task_session_end_requests_shape')) + 3);
    const L7057_NOW = "-- (naming that operation), there was no live host, or (#7057) it was withdrawn\n-- because the short-lived worker was given a task. Its grace runs forward.\n";
    const L7057_BEFORE = "-- (naming that operation), or there was no live host. Its grace runs forward.\n";
    expect(current4291.includes(L7057_NOW) && current4291.includes(", 'no-live-host', 'withdrawn')")).toBe(true);
    const withdrawn = readFileSync(new URL('../../../../../prisma/migrations/20261219030000_session_end_request_withdrawn/migration.sql', import.meta.url), 'utf8');
    expect(withdrawn.endsWith(`\n${SESSION_END_BLOCK(current4291)}`)).toBe(true);
    // #7866: the shape CHECK and the lists' CHECK gained 'call'. 20261221230000_host_key_use_call carries both as they are now;
    // every older copy is compared with the file as it was before (the #7866 rule line and the action taken out).
    const L7866 = "  -- #7866: an answered root field no door recorded (the central recorder at the request settle) is never counted and never refused.\n  (action <> 'call' OR (count IS NULL AND refused_code IS NULL)) AND\n";
    const asBefore7866 = (t: string) => t.replace(L7866, '').replaceAll(", 'mcp', 'call'", ", 'mcp'");
    expect(current4291.includes(L7866) && current4291.includes("'mcp', 'call') AND") && current4291.includes("'mcp', 'call']::text[]")).toBe(true);
    const before7057 = asBefore7866(current4291).replace(L7057_NOW, L7057_BEFORE).replace(", 'no-live-host', 'withdrawn')", ", 'no-live-host')");
    // #6234: the shape CHECK steps aside for a row of several actions, and the lists' own CHECK follows it; every older copy
    // is compared with the file as it was before (the #6234 lines and block taken out). The block is checked below.
    const L6234_OPEN = "  -- #6234: a row of several actions (one GraphQL request, QEG-QEJ) is judged by chk_host_key_uses_actions instead.\n  COALESCE(cardinality(actions), 1) > 1 OR (\n";
    const ACTIONS_BLOCK_AT = '\n-- #6234 (cor:agt:070:07; Holger, 2026-12-08, QEG-QEJ, all A)';
    const APPEND_ONLY_AT = 'CREATE OR REPLACE FUNCTION host_key_use_append_only';
    // #7479 (item 12): a marker that is missing fails here, by name, instead of slicing the file at -1 and comparing garbage.
    const asBefore6234 = (t: string) => {
      const [actionsAt, appendOnlyAt] = [t.indexOf(ACTIONS_BLOCK_AT), t.indexOf(APPEND_ONLY_AT)];
      if (actionsAt < 0 || appendOnlyAt < actionsAt) throw new Error(`asBefore6234: the #6234 block marker is at ${actionsAt} and the append-only function at ${appendOnlyAt}`);
      return `${t.slice(0, actionsAt)}\n${t.slice(appendOnlyAt)}`.replace(L6234_OPEN, '').replace("END)\n));", "END)\n);");
    };
    expect(current4291.includes(L6234_OPEN) && current4291.includes(ACTIONS_BLOCK_AT)).toBe(true);
    const source = asBefore6234(before7057).replace(S14_KEYS, '').replace("'lifecycle', 'tier']", "'lifecycle']").replace(S14_CHECK, '');
    const argsFnOf = (t: string) => t.slice(t.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok'), t.indexOf('$$;', t.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok')) + 3);
    const runSettings = readFileSync(new URL('../../../../../prisma/migrations/20261116210000_run_settings/migration.sql', import.meta.url), 'utf8');
    expect(runSettings).toContain(argsFnOf(current4291));
    expect(argsFnOf(current4291)).not.toBe(argsFnOf(source));
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261029200000_worker_terminal/migration.sql', import.meta.url), 'utf8');
    // The new migration widens only the CHECK; all other canonical DDL still matches the old migration.
    // #4225: the terminal-shape CHECK is the file's last block and was widened by 20261115120000_worker_terminal_context, so
    // the old migration is compared with everything before that block, and the block with the new migration.
    const TASK_WRITE_LINES = "  -- #5810: a task write is recorded only when it is REFUSED (no host key is admitted at those doors), so it carries a code and no count.\n  (action <> 'task_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND\n";
    // #5815 / #5817 / #5814: three kinds were added after 'task_write', each with its own lines and its own migration: signing
    // (210000), app_write (220000) and mcp (230000). Every older copy is compared with the newer ones taken out.
    const SIGNING_LINES = "  -- #5815: a signing use (a request or withdrawal of a node, grant or selection signature), admitted or refused, is never counted.\n  (action <> 'signing' OR count IS NULL) AND\n";
    const APP_WRITE_LINES = "  -- #5817: an App write is recorded only when it is REFUSED too (updateApp admits no key), so it carries a code and no count.\n  (action <> 'app_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND\n";
    const MCP_LINES = "  -- #5814: an MCP tool call by an App key, answered or refused, is never counted (a tool's answer has no uniform row count).\n  (action <> 'mcp' OR count IS NULL) AND\n";
    const asBefore5814 = (t: string) => t.replace(MCP_LINES, '').replaceAll(", 'mcp'", '');
    const asBefore5817 = (t: string) => asBefore5814(t).replace(APP_WRITE_LINES, '').replaceAll(", 'app_write'", '');
    const asBefore5815 = (t: string) => asBefore5817(t).replace(SIGNING_LINES, '').replaceAll(", 'signing'", '');
    const asBefore5810 = (t: string) => asBefore5815(t).replace(TASK_WRITE_LINES, '').replaceAll(", 'task_write'", '');
    const block = "-- #2771 (proposed cor:agt:070:09) — a worker's stored terminal report";
    const head = source.slice(0, source.indexOf(block));
    expect(source.indexOf(block)).toBeGreaterThan(0);
    // #4225: the reset operation's args were widened in this file (taskId optional, a closed cause), and carried by
    // 20261115270000_context_cap, which also carries #4230/#4251's start keys; the original migration holds the function as it was.
    const withTheCapWideningUndone = (t: string) => t
      .replace("    -- #4225: the task is named only when there is one (a context-cap reset has none), and the cause is a closed set.\n", '')
      .replace("required := ARRAY['workerId', 'sessionId', 'resetId']; optional := ARRAY['taskId', 'cause'];", "required := ARRAY['workerId', 'sessionId', 'taskId', 'resetId'];")
      .replace("    ELSIF k = 'cause' THEN\n      IF NOT (v #>> '{}') IN ('task-end', 'context-cap') THEN RETURN false; END IF;\n", '');
    // #4230 (S1b) widened worker.start's optional keys in host_operation_args_ok; its migration carries the function as
    // it is now, so the old copy is compared with the function as it was (the S1b lines taken out).
    const S1B_KEYS = "    -- #4230 (S1b, decision G1): a start may carry its assignment's typed launcher profile and its Agent's lifecycle,\n    -- never a command.\n";
    const S1B_CHECK = "\n    ELSIF op_type = 'worker.start' AND k IN ('effort', 'accountProfile') THEN\n      IF NOT (v #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN RETURN false; END IF;" +
      "\n    -- The model: the one launcher-model grammar the assignment store uses too (host_launcher_model_ok, above)." +
      "\n    ELSIF op_type = 'worker.start' AND k = 'model' THEN\n      IF NOT host_launcher_model_ok(v #>> '{}') THEN RETURN false; END IF;" +
      "\n    ELSIF op_type = 'worker.start' AND k = 'lifecycle' THEN\n      IF (v #>> '{}') NOT IN ('LONG_LIVED', 'SHORT_LIVED') THEN RETURN false; END IF;";
    expect(head.includes(S1B_KEYS) && head.includes(S1B_CHECK)).toBe(true);
    // #4251: the one launcher-model grammar is its own block, before host_operation_args_ok.
    const S1B_MODEL_FN = head.slice(head.indexOf('-- #4230 (S1b; #4251 blind P2, Peter #108855)'), head.indexOf('-- cor:agt:070:03 — the closed set of typed operations'));
    expect(S1B_MODEL_FN).toContain('CREATE OR REPLACE FUNCTION host_launcher_model_ok');
    const pre4230 = head.replace(S1B_MODEL_FN, '').replace(S1B_KEYS, '').replace(", 'model', 'effort', 'accountProfile', 'lifecycle']", ']').replace(S1B_CHECK, '');
    expect(migration.endsWith(`\n${asBefore5810(withTheCapWideningUndone(pre4230 + migration.slice(migration.indexOf(block)))).replaceAll(", 'wake_ack'", '').replaceAll(", 'checkpoint', 'sweep'", '').replaceAll(", 'checkpoint'", '')}`)).toBe(true);
    const fnStart = source.indexOf('-- #4230 (S1b; #4251 blind P2, Peter #108855)');
    const fn = source.slice(fnStart, source.indexOf('$$;\n', source.indexOf('-- cor:agt:070:03 — the closed set of typed operations')) + 4);
    const s1b = readFileSync(new URL('../../../../../prisma/migrations/20261115230000_host_launcher_profiles/migration.sql', import.meta.url), 'utf8');
    // #4251's migration carries the function before the cap widening (this slice's migration carries it after).
    expect(s1b).toContain(`\n${withTheCapWideningUndone(fn)}`);
    const capFn = source.slice(source.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok'), source.indexOf('$$;', source.indexOf('CREATE OR REPLACE FUNCTION host_operation_args_ok')) + 3);
    const cap = readFileSync(new URL('../../../../../prisma/migrations/20261115270000_context_cap/migration.sql', import.meta.url), 'utf8');
    // The cap migration carries the function as main has it (the #4230 start keys and #4251's model grammar) with the cause.
    expect(cap).toContain(capFn);
    expect(capFn).toContain("host_launcher_model_ok(v #>> '{}')");
    expect(capFn).toContain("optional := ARRAY['taskId', 'cause']");
    // #4247: the CHECK was widened again by 20261115170000_worker_terminal_relaunch_repair. #4259 widened it once more, by
    // 20261115260000_relaunch_failure_codes, which carries the block as it then was; the #4247 copy is the block without the
    // #4259 lines (its comment line and the two new failure reasons).
    // #6402: the reason list widened again (draft_held); 20261221060000 carries the current block, and every older
    // copy is compared with the block as it was before.
    const widenedNow = source.slice(source.indexOf(block));
    // #6513: the list widened once more (plan_mode); 20261227120000 carries the current block, and the #6402 copy is compared
    // with the block as it was before.
    const L6513 = '-- #6513 (hadron-cli#3880) — the reason set gains plan_mode (a Claude session held in plan mode).\n-- Carried by migration 20261227120000_worker_terminal_plan_mode and by prisma/host-operation-invariants.sql.\n';
    expect(widenedNow).toContain(L6513);
    expect(widenedNow).toContain(", 'plan_mode'");
    const planMode = readFileSync(new URL('../../../../../prisma/migrations/20261227120000_worker_terminal_plan_mode/migration.sql', import.meta.url), 'utf8');
    // #9208: the list widened again (four named dialogs); 20261228140000 carries the current block.
    const L9208 = '-- #9208 — the reason set gains the four named dialogs.\n-- Carried by migration 20261228140000_worker_terminal_locked and by prisma/host-operation-invariants.sql.\n';
    const NAMES9208 = ", 'account_mismatch', 'login_required', 'permission_prompt', 'trust_folder'";
    expect(widenedNow).toContain(L9208);
    const locked = readFileSync(new URL('../../../../../prisma/migrations/20261228140000_worker_terminal_locked/migration.sql', import.meta.url), 'utf8');
    expect(locked.endsWith(`\n${widenedNow}`)).toBe(true);
    const before9208 = widenedNow.replace(L9208, '').split(NAMES9208).join('');
    expect(planMode.endsWith(`\n${before9208}`)).toBe(true);
    // The rollback note gives the statement that clears plan_mode, and says the widened CHECK stays.
    expect(planMode).toContain("UPDATE workers SET terminal = NULL WHERE terminal ->> 'reason' = 'plan_mode';");
    expect(planMode).toContain('There is no down migration: the widened CHECK stays');
    // Every plan_mode in the block goes, not only the first.
    const widened = before9208.replace(L6513, '').split(", 'plan_mode'").join('');
    const L6402 = '-- #6402 (hadron-cli#3782) — the reason set gains draft_held (a chat delivery held because the prompt holds a draft).\n-- Carried by migration 20261221060000_worker_terminal_draft_held and by prisma/host-operation-invariants.sql.\n';
    expect(widened).toContain(L6402);
    expect(widened).toContain(", 'draft_held'");
    const draftHeld = readFileSync(new URL('../../../../../prisma/migrations/20261221060000_worker_terminal_draft_held/migration.sql', import.meta.url), 'utf8');
    expect(draftHeld.endsWith(`\n${widened}`)).toBe(true);
    // #7647: the rollback note gives the statement that clears draft_held, and says the widened CHECK stays.
    expect(draftHeld).toContain("UPDATE workers SET terminal = NULL WHERE terminal ->> 'reason' = 'draft_held';");
    expect(draftHeld).toContain('There is no down migration: the widened CHECK stays');
    // Every draft_held in the block goes, not only the first.
    const current = widened.replace(L6402, '').split(", 'draft_held'").join('');
    const L4259 = "-- #4259 — the failure set gains SETUP_FAILED and VERIFY_FAILED.\n";
    expect(current.includes(L4259) && current.includes(", 'SETUP_FAILED', 'VERIFY_FAILED'")).toBe(true);
    const L4558 = '-- #4558 (hadron-cli#2677) — the reason set gains no_screen (Orca gives no rendered screen for the\n-- terminal) and multiple_terminals (more than one agent terminal bound to the worker). Both ride locked, as\n-- unrecognized does: the stored status is unchanged and no terminal-status event follows (that event is not\n-- built, cor:agt:050:11 slice S1c). Mirrors migration 20261120200000_worker_terminal_new_reasons.\n';
    const asBefore4558 = (t: string) => t.replace(L4558, '').replace(", 'no_screen', 'multiple_terminals'", '');
    expect(current.includes(L4558) && current.includes(", 'no_screen', 'multiple_terminals'")).toBe(true);
    const relaunch = readFileSync(new URL('../../../../../prisma/migrations/20261115170000_worker_terminal_relaunch_repair/migration.sql', import.meta.url), 'utf8');
    expect(relaunch.endsWith(`\n${asBefore4558(current.replace(L4259, '').replace(", 'SETUP_FAILED', 'VERIFY_FAILED'", ''))}`)).toBe(true);
    // #4558 (hadron-cli#2677): the reason list widened once more (no_screen, multiple_terminals, both riding locked).
    // 20261120200000_worker_terminal_new_reasons carries the block as #4558 left it; the #4259 copy is compared with the block
    // as it was before, exactly as the older copies above are compared with their later widenings taken out.
    const codes = readFileSync(new URL('../../../../../prisma/migrations/20261115260000_relaunch_failure_codes/migration.sql', import.meta.url), 'utf8');
    expect(codes.endsWith(`\n${asBefore4558(current)}`)).toBe(true);
    const newReasons = readFileSync(new URL('../../../../../prisma/migrations/20261120200000_worker_terminal_new_reasons/migration.sql', import.meta.url), 'utf8');
    expect(newReasons.endsWith(`\n${current}`)).toBe(true);
    const checkpoint = readFileSync(new URL('../../../../../prisma/migrations/20261103014500_host_checkpoint_use_action/migration.sql', import.meta.url),'utf8');
    const check = source.slice(source.indexOf('ALTER TABLE host_key_uses DROP CONSTRAINT'),source.indexOf('CREATE OR REPLACE FUNCTION host_key_use_append_only')).trim();
    // #6234: 20261220120000_host_key_use_actions carries the shape CHECK and the lists' CHECK as the file has them now.
    const checkNow = current4291.slice(current4291.indexOf('ALTER TABLE host_key_uses DROP CONSTRAINT'), current4291.indexOf('CREATE OR REPLACE FUNCTION host_key_use_append_only')).trim();
    expect(checkNow.includes('ADD CONSTRAINT chk_host_key_uses_actions CHECK') && asBefore6234(asBefore7866(checkNow) + '\n\nCREATE OR REPLACE FUNCTION host_key_use_append_only').startsWith(check)).toBe(true);
    const actionsMigration = readFileSync(new URL('../../../../../prisma/migrations/20261220120000_host_key_use_actions/migration.sql', import.meta.url), 'utf8');
    expect(actionsMigration).toContain('ALTER TABLE "host_key_uses" ADD COLUMN "actions" TEXT[];');
    expect(actionsMigration).toContain('ALTER TABLE "host_key_uses" ADD COLUMN "operation_ids" TEXT[];');
    // #7479 (item 1): 20261222100000_host_key_use_multi_checks adds the two per-action rules to the lists' CHECK, NOT VALID;
    // the migrations before it carry the CHECK without them.
    const L7479_START = '      -- #7479 (item 1): the per-action rules a row of several must keep.';
    const L7479_END = "operation_id IS NOT NULL)\n";
    const asBefore7479 = (t: string) => {
      const [at, end] = [t.indexOf(L7479_START), t.indexOf(L7479_END, t.indexOf(L7479_START)) + L7479_END.length];
      if (at < 0 || end < at) throw new Error('asBefore7479: the #7479 lines are not in the CHECK');
      return `${t.slice(0, at).replace(/\) AND\n$/, ')\n')}${t.slice(end)}`;
    };
    expect(asBefore7479(checkNow)).not.toBe(checkNow);
    expect(actionsMigration.trim().endsWith(asBefore7866(asBefore7479(checkNow)))).toBe(true);
    const multiChecks = readFileSync(new URL('../../../../../prisma/migrations/20261222100000_host_key_use_multi_checks/migration.sql', import.meta.url), 'utf8');
    const actionsCheckNow = checkNow.slice(checkNow.indexOf('ALTER TABLE host_key_uses DROP CONSTRAINT IF EXISTS chk_host_key_uses_actions;'));
    expect(multiChecks.trim().endsWith(`${actionsCheckNow.replace(/\);$/, ') NOT VALID;')}`)).toBe(true);
    const multiValidate = readFileSync(new URL('../../../../../prisma/migrations/20261222100100_host_key_use_multi_checks_validate/migration.sql', import.meta.url), 'utf8');
    expect(multiValidate).toContain('ALTER TABLE "host_key_uses" VALIDATE CONSTRAINT "chk_host_key_uses_actions";');
    expect(multiValidate).toContain("ERRCODE = 'HDPRF'");
    const callMigration = readFileSync(new URL('../../../../../prisma/migrations/20261221230000_host_key_use_call/migration.sql', import.meta.url), 'utf8');
    expect(callMigration.trim().endsWith(asBefore7479(checkNow))).toBe(true);
    // #4233: the checkpoint migration's copy predates 'sweep'; the sweep migration carries the current CHECK.
    // #5799: the wake_ack migration carries the current CHECK; the older copies are compared with it as it was.
    const beforeWakeAck = asBefore5810(check).replaceAll(", 'sweep', 'wake_ack'", ", 'sweep'");
    expect(checkpoint.trim().endsWith(beforeWakeAck.replaceAll(", 'checkpoint', 'sweep'", ", 'checkpoint'"))).toBe(true);
    const sweep = readFileSync(new URL('../../../../../prisma/migrations/20261115190000_host_sweep_runs/migration.sql', import.meta.url), 'utf8');
    expect(sweep.trim().endsWith(beforeWakeAck)).toBe(true);
    const wakeAck = readFileSync(new URL('../../../../../prisma/migrations/20261201160000_host_key_use_wake_ack/migration.sql', import.meta.url), 'utf8');
    expect(wakeAck.trim().endsWith(asBefore5810(check))).toBe(true);
    // #5810: the task_write migration carries the CHECK as it was before #5815 and #5817.
    const taskWrite = readFileSync(new URL('../../../../../prisma/migrations/20261202140000_host_key_use_task_write/migration.sql', import.meta.url), 'utf8');
    expect([SIGNING_LINES, APP_WRITE_LINES, MCP_LINES].every((l) => check.includes(l))).toBe(true);
    // #6149: and the CHECK's action list itself admits the three kinds, not only their rule lines.
    expect(check).toMatch(/action IN \([^)]*'signing'[^)]*'app_write'[^)]*'mcp'[^)]*\) AND/);
    expect(taskWrite.trim().endsWith(asBefore5815(check))).toBe(true);
    // #5815: the signing migration carries the CHECK as it was before app_write and mcp.
    const signing = readFileSync(new URL('../../../../../prisma/migrations/20261203210000_host_key_use_signing_action/migration.sql', import.meta.url), 'utf8');
    expect(signing.trim().endsWith(asBefore5817(check))).toBe(true);
    // #5817: the app_write migration carries the CHECK as it was before mcp.
    const appWrite = readFileSync(new URL('../../../../../prisma/migrations/20261203220000_host_key_use_app_write/migration.sql', import.meta.url), 'utf8');
    expect(appWrite.trim().endsWith(asBefore5814(check))).toBe(true);
    // #5814: the mcp migration carries the current CHECK.
    const mcp = readFileSync(new URL('../../../../../prisma/migrations/20261203230000_host_key_use_mcp/migration.sql', import.meta.url), 'utf8');
    expect(mcp.trim().endsWith(check)).toBe(true);
    const post = readFileSync(new URL('../../../../../prisma/post-push.sql', import.meta.url), 'utf8');
    const at = post.indexOf('\\ir host-operation-invariants.sql');
    expect(at).toBeGreaterThan(post.indexOf('\\ir agent-task-matching-invariants.sql'));
    expect(post.indexOf('\\ir agent-task-matching-invariants.sql')).toBeGreaterThan(-1);
  });
});

describe('cor:agt:070:03 — the closed set, with exactly its typed arguments', () => {
  it('each of the six types with its own arguments is accepted', async () => {
    await expect(op()).resolves.toBeTruthy();
    // #1883: a start records the hold that authorized it (prisma/host-launch-invariants.sql).
    await expect(op({ type: 'worker.start', args: { workerId: kit.id, worktree: 'hadron-server/kit', family: 'claude', taskId: 't1' }, holdUserId: user.id })).resolves.toBeTruthy();
    await db.session.create({ data: { id: 's1', workerId: kit.id, appId: app.id, userId: user.id } });
    await expect(op({ type: 'worker.deliver', args: { workerId: kit.id, sessionId: 's1', eventId: 'e1' } })).resolves.toBeTruthy();
    await expect(op({ type: 'worker.end', args: { workerId: kit.id, sessionId: 's1' } })).resolves.toBeTruthy();
    await expect(op({ type: 'worktree.remove', args: { workerId: kit.id, worktree: 'hadron-server/kit' } })).resolves.toBeTruthy();
    // #2162 (cor:agt:050:27): the reset, with exactly its ids.
    await expect(op({ type: 'worker.reset-context', args: { workerId: kit.id, sessionId: 's1', taskId: 't1', resetId: 'r1' } })).resolves.toBeTruthy();
    await expectCheck(op({ type: 'worker.reset-context', args: { workerId: kit.id, sessionId: 's1', taskId: 't1' } }));
    await expectCheck(op({ type: 'worker.reset-context', args: { workerId: kit.id, sessionId: 's1', taskId: 't1', resetId: 'r1', command: 'kill' } }));
    // amalit-server#8997: the relaunch, with exactly its ids.
    await expect(op({ type: 'worker.relaunch', args: { workerId: kit.id, sessionId: 's1' } })).resolves.toBeTruthy();
    await expectCheck(op({ type: 'worker.relaunch', args: { workerId: kit.id } }));
    await expectCheck(op({ type: 'worker.relaunch', args: { workerId: kit.id, sessionId: 's1', grant: 'x' } }));
    expect(HOST_OPERATION_TYPES).toHaveLength(7);
  });

  it('a shell type, an extra or missing argument, a non-string, a bad token or another worker\'s id is refused', async () => {
    await expectCheck(op({ type: 'shell', args: { workerId: kit.id, command: 'id' } }));
    await expectCheck(op({ args: { workerId: kit.id, repo: 'r', baseBranch: 'main', branchName: 'b', label: 'l', command: 'id' } }));
    await expectCheck(op({ args: { workerId: kit.id, repo: 'r', baseBranch: 'main', branchName: 'b' } }));
    await expectCheck(op({ args: { workerId: kit.id, repo: 1, baseBranch: 'main', branchName: 'b', label: 'l' } }));
    for (const bad of ['-rf', '../x', 'a/../b', 'a//b', 'a/', 'x;id', '$(id)', 'a b', '']) {
      await expectCheck(op({ args: { workerId: kit.id, repo: bad, baseBranch: 'main', branchName: 'b', label: 'l' } }));
    }
    await expectCheck(op({ args: { workerId: zed.id, repo: 'r', baseBranch: 'main', branchName: 'b', label: 'l' } }));
    await expectCheck(op({ type: 'worker.start', args: { workerId: kit.id, worktree: 'w', family: 'Claude' }, holdUserId: user.id }));
    await expectCheck(op({ args: ['not', 'an', 'object'] }));
    expect(await db.hostOperation.count()).toBe(0);
  });

  it('the writer refuses the same shapes before the database sees them', () => {
    const t = (type: string, args: unknown) => {
      try { validateHostOperation(type, args); return 'ok'; } catch (e) { return (e as HostOperationArgsError).code; }
    };
    expect(t('shell', { command: 'id' })).toBe('HOST_OPERATION_TYPE_UNKNOWN');
    expect(t('worktree.create', { workerId: 'w1', repo: 'r', baseBranch: 'main', branchName: 'b', label: 'l' })).toBe('ok');
    expect(t('worktree.create', { workerId: 'w1', repo: '-r', baseBranch: 'main', branchName: 'b', label: 'l' })).toBe('BAD_HOST_OPERATION_ARGS');
    expect(t('worktree.remove', { workerId: 'w1', worktree: 'w', extra: 'x' })).toBe('BAD_HOST_OPERATION_ARGS');
    expect(t('worker.end', { workerId: 'w1' })).toBe('BAD_HOST_OPERATION_ARGS');
    for (const ok of ['main', 'kit/1709-x', 'hadron-server/kit', 'v1.2.3', 'a@b+c']) expect(isHostToken(ok)).toBe(true);
    for (const bad of ['-x', '.x', '/x', 'a/', 'a..b', 'a//b', 'a b', 'a;b', 'a$b', 'a`b', '', 'x'.repeat(257)]) expect(isHostToken(bad)).toBe(false);
  });

  it('an operation is for a worker of its own App', async () => {
    await expect(op({ appId: otherApp.id })).rejects.toThrow(/not in the operation's App|chk_host_operations_same_app/);
  });
});

describe('cor:agt:070:02 — the status runs forward only, and what was issued never changes', () => {
  it('issued → collected → succeeded, each stage stamping its time; never back, never skipped', async () => {
    const o = await op();
    // #1881: settling before collection is allowed, but never with a collected_at.
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { status: 'succeeded', collectedAt: new Date(), finishedAt: new Date() } }), /no collected_at/);
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { status: 'collected' } }));
    await db.hostOperation.update({ where: { id: o.id }, data: { status: 'collected', collectedAt: new Date() } });
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { status: 'failed', finishedAt: new Date() } }));
    await db.hostOperation.update({ where: { id: o.id }, data: { status: 'succeeded', finishedAt: new Date(), result: { worktree: 'w' } } });
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { status: 'failed', failureReason: 'x', result: undefined } }), /moves only/);
  });

  it('#1881 (070:02): an operation never collected may be settled, failed with a reason or succeeded, keeping no collected_at', async () => {
    const f = await op();
    await expectCheck(db.hostOperation.update({ where: { id: f.id }, data: { status: 'failed', finishedAt: new Date() } }));
    await db.hostOperation.update({ where: { id: f.id }, data: { status: 'failed', finishedAt: new Date(), failureReason: 'host lost' } });
    const s = await op();
    await db.hostOperation.update({ where: { id: s.id }, data: { status: 'succeeded', finishedAt: new Date() } });
    // Settled is final, as reported is.
    await expectCheck(db.hostOperation.update({ where: { id: f.id }, data: { status: 'collected', collectedAt: new Date(), finishedAt: null, failureReason: null } }), /moves only/);
  });

  it('type, arguments, host, worker and issuer are fixed; an operation is kept, not deleted', async () => {
    const o = await op();
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { hostId: 'orca2' } }), /never change/);
    await expectCheck(db.hostOperation.update({ where: { id: o.id }, data: { args: { workerId: kit.id, repo: 'x', baseBranch: 'main', branchName: 'b', label: 'l' } } }), /never change/);
    await expectCheck(db.hostOperation.delete({ where: { id: o.id } }), /kept as the record/);
  });

  it('an issuer names exactly the ids its kind has', async () => {
    await expectCheck(op({ issuedBy: 'platform', issuedByUserId: user.id }));
    await expectCheck(op({ issuedBy: 'user', issuedByUserId: null }));
    await expectCheck(op({ issuedBy: 'host', issuedByUserId: null }));
    await expect(op({ issuedBy: 'platform', issuedByUserId: null })).resolves.toBeTruthy();
  });
});

describe('cor:agt:070:07 — every use of a host key is kept', () => {
  it('a use is never changed or removed while its key exists', async () => {
    const k = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: generateId(), keyPreview: 'abcd' } });
    const u = await db.hostKeyUse.create({ data: { id: generateId(), appKeyId: k.id, appId: app.id, hostId: 'orca1', action: 'collect', count: 0 } });
    await expect(db.hostKeyUse.update({ where: { id: u.id }, data: { count: 5 } })).rejects.toThrow(/append-only/);
    await expect(db.hostKeyUse.delete({ where: { id: u.id } })).rejects.toThrow(/append-only/);
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: k.id, appId: app.id, hostId: 'orca1', action: 'shell' } })).rejects.toThrow(/chk_host_key_uses_shape/);
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: k.id, appId: app.id, hostId: 'orca1', action: 'report' } })).rejects.toThrow(/chk_host_key_uses_shape/);
    // Removed with its key (the cascade).
    await db.appKey.delete({ where: { id: k.id } });
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});

describe('the shapes #1709 adds to existing tables', () => {
  it('a registered worker\'s worktrees are name tokens, at most 32', async () => {
    const r = await db.hostRegistration.create({ data: { appId: app.id, hostId: 'orca1', label: 'o', pollIntervalSeconds: 60, refreshedAt: new Date() } });
    await expect(db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: kit.id, family: 'claude', worktrees: ['-rf'] } })).rejects.toThrow(/chk_host_registration_workers_worktrees/);
    await expect(db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: kit.id, family: 'claude', worktrees: Array.from({ length: 33 }, (_, i) => `w${i}`) } }))
      .rejects.toThrow(/chk_host_registration_workers_worktrees/);
    await expect(db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: kit.id, family: 'claude', worktrees: ['hadron-server/kit'] } })).resolves.toBeTruthy();
  });

  it('a host\'s availability mark names its host and is only out of tokens or host down', async () => {
    const mark = (data: Record<string, unknown>) =>
      db.workerAvailability.create({ data: { workerId: kit.id, state: 'unavailable', reason: 'host-down', setAt: new Date(), setBy: 'host', ...data } as any });
    await expect(mark({})).rejects.toThrow(/chk_worker_availability_shape/);
    await expect(mark({ setByHostId: 'orca1', reason: 'stalled' })).rejects.toThrow(/chk_worker_availability_shape/);
    await expect(mark({ setBy: 'holder', setByHostId: 'orca1', reason: 'other' })).rejects.toThrow(/chk_worker_availability_shape/);
    await expect(mark({ setByHostId: 'orca1' })).resolves.toBeTruthy();
  });
});
