/**
 * hadron-internal#267: the operator script refuses an option with no value instead of reading it as "no filter" or as the
 * next option, so `reattach --apply --id` (a trailing --id) can never re-attach every open record, and `--actor --apply` never
 * records the actor "--apply". An unknown id re-attaches nothing. Each refusal comes before any write.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/shared/integrations/db/client.js';
import { cleanDb } from '../src/shared/test/helpers.js';
import { generateId } from '../src/shared/lib/id.js';

const root = join(__dirname, '..');

function run(args: string[]) {
  const r = spawnSync(join(root, 'node_modules/.bin/tsx'), ['scripts/detach-transferred-triggers.ts', ...args], {
    cwd: root, env: process.env, encoding: 'utf8', timeout: 120_000,
  });
  return { code: r.status, err: r.stderr ?? '' };
}

describe('detach-transferred-triggers: option guards', { timeout: 120_000 }, () => {
  let recordId: string;
  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Guard Org', urn: 'guard-org' } });
    recordId = (await db.triggerDetachment.create({ data: {
      id: generateId(), kind: 'schedule', triggerId: generateId(), organizationId: org.id, appId: 'a', memoryId: 'm', entryNodeUrn: 'x',
      priorState: { enabled: true }, transferredAt: new Date(), detachedAt: new Date(), detachedBy: 'op' } })).id;
  });
  const stillOpen = async () => (await db.triggerDetachment.findUniqueOrThrow({ where: { id: recordId } })).reattachedAt === null;

  it.each([
    [['reattach', '--actor', 'x', '--apply', '--id'], 'argument missing'],
    [['reattach', '--actor', 'x', '--apply', '--id', '--apply'], 'ambiguous'],
    [['detach', '--actor', '--apply'], 'ambiguous'],
    [['reattach', '--actor', 'x', '--apply', '--ids', 'whatever'], "Unknown option '--ids'"], // a mistyped filter is not "no filter"
    [['reattach', '--actor', 'x', '--apply', '--id=whatever'], 'no open detachment record: whatever'],
    [['reattach', '--actor', 'x', '--apply', '--actr', 'x'], "Unknown option '--actr'"],
    [['reattach', '--actor', 'x', '--apply'], 'needs --id <detachmentId> (repeatable) or --all'], // nothing is re-attached by default
    [['reattach', '--actor', 'x', '--apply', '--all', '--id', 'a'], 'do not go together'],
    [['reattach', '--actor', 'x', '--apply', '--id', 'no-such-record'], 'no open detachment record: no-such-record'],
    [['detach', '--actor', 'x', '--apply', '--id', 'a'], 'detach takes --actor and --apply only'],
    [['list', '--apply'], 'list takes no options'],
    [['reattach', '--apply', '--all'], '--actor <who> is required'],
  ])('%j is refused (%s) and re-attaches nothing', (args, message) => {
    const r = run(args);
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
  });

  it('after every refusal the open record is still open (CONTROL: the same command with a valid id closes it)', async () => {
    // The record's Memory is not with the record's organization, so a re-attach WITHOUT --allow-memory-elsewhere would refuse it
    // anyway; the flag makes the open record reachable, so only the option guards keep it open.
    for (const args of [['--id'], ['--ids', 'x'], ['--id=nope'], []]) run(['reattach', '--actor', 'x', '--apply', '--allow-memory-elsewhere', ...args]);
    expect(await stillOpen()).toBe(true);
    const ok = run(['reattach', '--actor', 'x', '--apply', '--allow-memory-elsewhere', '--id', recordId]);
    expect(ok.code).toBe(0);
    expect(await stillOpen()).toBe(false);
  });
});
