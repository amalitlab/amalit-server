/**
 * amalit-server#7947 — the Slack usage text names the command the user typed, and only one of two literals.
 *
 * The Slack App's command moves from `/hadron` to `/amalit` (QTD, Holger 2026-12-21: switch, no transition;
 * amatool-slack#10 carries the manifest). Until that manifest is live Slack offers only `/hadron`, so the
 * server answers in the name it was called by. Only the two literals, matched exactly, are echoed: the reply
 * is Slack mrkdwn, so any other `command` value answers `/amalit` and never appears in the text.
 *
 * What this file pins:
 *   - `/amalit` → the usage text names `/amalit` for every line, never `/hadron`.
 *   - `/hadron` → the usage text names `/hadron` (deploy order only), never `/amalit `.
 *   - no `command` → `/amalit`.
 *   - any other value (a near-miss, a case variant, padded, mrkdwn and mention characters) → `/amalit`,
 *     and the value is not in the reply.
 *   - the log line's fallback for a missing command is `/amalit`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { runSlackOperation } from '../lib/slackClient.js';
import { dispatchSlackEvent, type InboundSlackEvent } from './slackEvents.js';

vi.mock('../lib/slackClient.js', () => ({
  runSlackOperation: vi.fn().mockResolvedValue({ ok: true }),
}));

const SUBCOMMANDS = ['find <query>', 'task <query>', 'link <token>', 'help'];

function commandEvent(overrides: Partial<InboundSlackEvent> = {}): InboundSlackEvent {
  return {
    event: 'slack.command',
    connectionId: 'tool-conn-7947',
    envelopeId: `env-${generateId()}`,
    teamId: 'T7947',
    channelId: 'C7947',
    slackUserId: 'U0HUMAN',
    command: '/amalit',
    text: 'help',
    responseUrl: 'https://hooks.slack.test/r/7947',
    triggerId: 'trig-7947',
    ...overrides,
  };
}

async function seedConnection(): Promise<void> {
  const org = await db.organization.create({ data: { id: generateId(), name: 'slk7947-org', urn: 'slk7947-org' } });
  const app = await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'slk7947-app', urn: 'slk7947-org::slk7947-app' },
  });
  await db.slackConnection.create({
    data: {
      organizationId: org.id,
      defaultAppId: app.id,
      toolConnectionId: 'tool-conn-7947',
      teamId: 'T7947',
      teamName: 'Acme',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
    },
  });
}

/** Dispatch one command and return the usage text the respond op was sent. */
async function usageFor(overrides: Partial<InboundSlackEvent>): Promise<string> {
  vi.mocked(runSlackOperation).mockClear();
  await dispatchSlackEvent(commandEvent(overrides));
  expect(runSlackOperation).toHaveBeenCalledTimes(1);
  const [, operation, input] = vi.mocked(runSlackOperation).mock.calls[0]!;
  expect(operation).toBe('respond');
  return String((input as { text?: unknown }).text);
}

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(runSlackOperation).mockClear();
  vi.mocked(runSlackOperation).mockResolvedValue({ ok: true });
  await seedConnection();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#7947 the Slack usage text names the command typed', () => {
  it('/amalit: every line names /amalit, none /hadron', async () => {
    const text = await usageFor({ command: '/amalit' });
    for (const sub of SUBCOMMANDS) expect(text).toContain(`\`/amalit ${sub}\``);
    expect(text).not.toContain('/hadron');
  });

  it('/hadron (deploy order only): every line names /hadron, none /amalit', async () => {
    const text = await usageFor({ command: '/hadron' });
    for (const sub of SUBCOMMANDS) expect(text).toContain(`\`/hadron ${sub}\``);
    expect(text).not.toContain('/amalit');
  });

  it('no command: /amalit', async () => {
    const text = await usageFor({ command: undefined });
    for (const sub of SUBCOMMANDS) expect(text).toContain(`\`/amalit ${sub}\``);
    expect(text).not.toContain('/hadron');
  });

  it.each([
    ['a near miss', '/hadronx'],
    ['a case variant', '/AMALIT'],
    ['a padded literal', ' /hadron'],
    ['mrkdwn and a mention', '/x *bold* <!channel> `code`'],
    ['the empty string', ''],
  ])('any other value (%s) answers /amalit and is not echoed', async (_label, command) => {
    const text = await usageFor({ command });
    for (const sub of SUBCOMMANDS) expect(text).toContain(`\`/amalit ${sub}\``);
    expect(text).not.toContain('/hadron');
    if (command.trim() !== '') expect(text).not.toContain(command);
  });

  it('the log line names /amalit when no command was sent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await dispatchSlackEvent(commandEvent({ command: undefined }));
    const line = log.mock.calls.map(c => String(c[0])).find(l => l.startsWith('[slack-events] /'));
    expect(line).toMatch(/^\[slack-events\] \/amalit "help" from U0HUMAN/);
  });
});
