/**
 * #2163 part 2: the UserPromptSubmit reminder hook. Source build only: every path here is a synthetic config root and
 * state dir under a temp directory; no real worker, setting, hook or transcript is read or written.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ESCALATION_TOKENS, FLOOR_TOKENS, HYSTERESIS_TOKENS, LOCK_STALE_MS, REMINDER_TEXT, STATE_MAX_FILES, LOOKBACK_BUDGET_MS, LOOKBACK_MAX_BYTES, STOP_REMINDER_TEXT, TAIL_BYTES, THRESHOLDS,
  COMMAND_MAX, cliFinishVerbs, decide, escalationFor, modelFamily, observe, run, scanTail, stripQuotes, thresholdFor, vetTranscript, withLock,
} from './worker-shed-reminder.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, 'worker-shed-reminder.mjs');
const SID = '3651d53a-2d26-4571-991c-e270bfd3ca7a';
const NOW = Date.parse('2026-10-21T12:00:00.000Z');
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const SECRET = 'SECRET-PLANTED-9f3a7c';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

interface Box { root: string; home: string; config: string; projects: string; stateDir: string; env: Record<string, string>; transcript: string }
function box(over: { configEnv?: boolean } = {}): Box {
  const root = mkdtempSync(join(tmpdir(), 'shed-reminder-'));
  dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const config = join(root, 'config'); const projects = join(config, 'projects', 'proj'); mkdirSync(projects, { recursive: true });
  const stateDir = join(root, 'state');
  const env: Record<string, string> = { HOME: home, AMALIT_SHED_REMINDER_STATE_DIR: stateDir, PATH: process.env.PATH ?? '' };
  if (over.configEnv !== false) env.CLAUDE_CONFIG_DIR = config;
  return { root, home, config, projects, stateDir, env, transcript: join(projects, `${SID}.jsonl`) };
}

const iso = (ms: number) => new Date(ms).toISOString();
const asst = (tokens: number, o: { model?: string; ts?: number; input?: unknown; read?: unknown; create?: unknown; text?: string } = {}) => JSON.stringify({
  type: 'assistant', timestamp: iso(o.ts ?? NOW - 5_000),
  message: { model: 'model' in o ? o.model : OPUS, content: [{ type: 'text', text: o.text ?? 'hello' }],
    usage: { input_tokens: o.input ?? 2, cache_read_input_tokens: o.read ?? tokens - 2, cache_creation_input_tokens: o.create ?? 0, output_tokens: 5 } },
});
const boundary = (uuid: string, post: number, ts = NOW - 2_000) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', uuid, timestamp: iso(ts), compactMetadata: { trigger: 'manual', preTokens: 300_000, postTokens: post, durationMs: 900 },
});
const write = (b: Box, lines: string[]) => writeFileSync(b.transcript, lines.join('\n') + '\n');
const hook = (over: Record<string, unknown> = {}) => JSON.stringify({
  session_id: SID, hook_event_name: 'UserPromptSubmit', cwd: '/work/demo-wt', ...over,
});
const call = (b: Box, over: Record<string, unknown> = {}, now = NOW) =>
  run(hook({ transcript_path: b.transcript, ...over }), b.env, { now });
/** Occupied tokens that give exactly `reclaimable` after the floor. */
const occ = (reclaimable: number) => reclaimable + FLOOR_TOKENS;
const stateOf = (b: Box) => JSON.parse(readFileSync(join(b.stateDir, 'reminder', `${SID}.json`), 'utf8'));
const logOf = (b: Box) => (existsSync(join(b.stateDir, 'reminder.log')) ? readFileSync(join(b.stateDir, 'reminder.log'), 'utf8') : '');

describe('thresholds and the floor', () => {
  it.each([
    [OPUS, 150_000], [SONNET, 100_000], ['glm-5', 50_000],
  ])('%s: silent just below, fires at and above %i reclaimable', (model, threshold) => {
    const b = box();
    write(b, [asst(occ(threshold - 1), { model })]);
    expect(call(b)).toBeNull();
    rmSync(b.stateDir, { recursive: true, force: true });
    write(b, [asst(occ(threshold), { model })]);
    expect(call(b)).not.toBeNull();
  });

  it('applies the fixed floor: the occupied count minus 67k is what the policy sees', () => {
    expect(FLOOR_TOKENS).toBe(67_000);
    const b = box();
    write(b, [asst(150_000 + FLOOR_TOKENS - 1)]);
    expect(call(b)).toBeNull();
    write(b, [asst(150_000 + FLOOR_TOKENS)]);
    expect(call(b)).not.toBeNull();
  });

  // #9476 moved claude-haiku and claude-fable out of this list: they now have thresholds of their own.
  it.each(['claude-mythos-5-2', 'gpt-6', 'gpt-5.3-codex', 'kimi-k3.1', '', null, 7])('an unlisted model (%s) is silent however large', (model) => {
    const b = box();
    write(b, [asst(900_000, { model: model as string })]);
    expect(call(b)).toBeNull();
    expect(thresholdFor(model)).toBeNull();
  });

  it('a count smaller than the floor reclaims nothing and never underflows', () => {
    const d = decide(null, { occupied: 10_000, model: OPUS, boundaryId: null }, NOW);
    expect(d.reclaimable).toBe(0);
    expect(d.fire).toBe(false);
  });
});

describe('the state directory is read under both names (#7692, as renamedEnv does)', () => {
  const fire = (b: Box) => { write(b, [asst(occ(150_000))]); expect(call(b)).not.toBeNull(); };
  it('the new name wins over the former one', () => {
    const b = box();
    const former = join(b.root, 'former');
    b.env.HADRON_SHED_REMINDER_STATE_DIR = former;
    fire(b);
    expect(existsSync(join(b.stateDir, 'reminder'))).toBe(true);
    expect(existsSync(former)).toBe(false);
  });
  it.each(['', '   ', '\t\n'])('a blank new name (%j) does not hide the former one', (blank) => {
    const b = box();
    const former = join(b.root, 'former');
    b.env.AMALIT_SHED_REMINDER_STATE_DIR = blank;
    b.env.HADRON_SHED_REMINDER_STATE_DIR = former;
    fire(b);
    expect(existsSync(join(former, 'reminder', `${SID}.json`))).toBe(true);
    expect(existsSync(b.stateDir)).toBe(false);
  });
  it('the former name alone is read', () => {
    const b = box();
    const former = join(b.root, 'former');
    delete b.env.AMALIT_SHED_REMINDER_STATE_DIR;
    b.env.HADRON_SHED_REMINDER_STATE_DIR = former;
    fire(b);
    expect(existsSync(join(former, 'reminder', `${SID}.json`))).toBe(true);
  });
});

describe('exact output', () => {
  it('prints exactly one fixed hookSpecificOutput JSON object and exits 0 (CLI)', () => {
    const b = box();
    write(b, [asst(occ(160_000), { ts: Date.now() - 5_000 })]);
    const r = spawnSync('node', [SCRIPT], { input: hook({ transcript_path: b.transcript }), env: b.env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(r.stdout);
    expect(parsed).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: REMINDER_TEXT(160, 150) } });
    expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
    expect(parsed.hookSpecificOutput.additionalContext).toContain('shed procedure');
    expect(parsed.hookSpecificOutput.additionalContext).toContain('reminder');
  });

  it('prints nothing at all when it does not fire (CLI)', () => {
    const b = box();
    write(b, [asst(occ(10_000))]);
    const r = spawnSync('node', [SCRIPT], { input: hook({ transcript_path: b.transcript }), env: b.env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  it('garbage, empty and oversize stdin, and other events, are silent exit 0 (CLI)', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    for (const input of ['', 'not json', '{"a":', '[]', 'null', hook({ transcript_path: b.transcript, hook_event_name: 'PreCompact' }),
      hook({ transcript_path: b.transcript, hook_event_name: 'PostToolUse' }), 'x'.repeat(200_000)]) {
      const r = spawnSync('node', [SCRIPT], { input, env: b.env, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
  });
});

describe('malformed, future and unknown data stay silent', () => {
  const cases: Array<[string, (b: Box) => void]> = [
    ['no assistant line', (b) => write(b, [JSON.stringify({ type: 'user', message: { content: 'hi' } })])],
    ['no usage object', (b) => write(b, [JSON.stringify({ type: 'assistant', timestamp: iso(NOW), message: { model: OPUS } })])],
    ['non-numeric counts', (b) => write(b, [asst(0, { input: '5', read: 'many', create: null })])],
    ['negative counts', (b) => write(b, [asst(0, { input: 2, read: -300_000, create: 0 })])],
    ['fractional counts', (b) => write(b, [asst(0, { input: 2.5, read: 300_000, create: 0 })])],
    ['non-finite counts', (b) => write(b, [JSON.stringify({ type: 'assistant', timestamp: iso(NOW), message: { model: OPUS, usage: { input_tokens: 1e999, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } } })])],
    ['future timestamp', (b) => write(b, [asst(occ(200_000), { ts: NOW + 5 * 60_000 })])],
    ['missing timestamp', (b) => write(b, [JSON.stringify({ type: 'assistant', message: { model: OPUS, usage: { input_tokens: 1, cache_read_input_tokens: occ(200_000), cache_creation_input_tokens: 0 } } })])],
    ['unparseable timestamp', (b) => write(b, [asst(occ(200_000)).replace(/"timestamp":"[^"]+"/, '"timestamp":"not-a-date"')])],
    ['empty file', (b) => writeFileSync(b.transcript, '')],
    ['binary junk', (b) => writeFileSync(b.transcript, Buffer.from([0, 255, 254, 10, 123, 34]))],
  ];
  it.each(cases)('%s', (_n, setup) => {
    const b = box();
    setup(b);
    expect(call(b)).toBeNull();
    // A skip creates no arm.
    expect(existsSync(join(b.stateDir, 'reminder', `${SID}.json`))).toBe(false);
  });

  it('the LATEST usage counts, however old it is: an older high line does not outvote a newer low one', () => {
    const b = box();
    write(b, [asst(occ(200_000), { ts: NOW - 3 * 3_600_000 }), asst(occ(5_000), { ts: NOW - 60_000 })]);
    expect(call(b)).toBeNull();
  });

  it('an idle gap does not silence the reminder: a last usage hours old still fires (Cedric, 2026-11-13)', () => {
    const b = box();
    write(b, [asst(occ(200_000), { ts: NOW - 6 * 3_600_000 })]);
    expect(call(b)).not.toBeNull();
  });

  it('the Stop text claims neither a task boundary nor that nothing is stopped (Stop runs at every end of turn and continues it once)', () => {
    const text = STOP_REMINDER_TEXT(160, 150);
    expect(text).not.toMatch(/you are at a task boundary/i);
    expect(text).not.toMatch(/nothing is stopped/i);
    expect(text).toMatch(/If you are at a completed-task boundary/);
    expect(text).toMatch(/mid-task or waiting for an answer, end your turn again/);
  });

  it('#5535: both messages name the live shed procedure (task reset-my-context, skill hadron-reset-context), never the deleted task', () => {
    for (const text of [REMINDER_TEXT(160, 150), STOP_REMINDER_TEXT(160, 150)]) {
      expect(text).toContain('(task base-agent-system:tasks:reset-my-context, skill hadron-reset-context)');
      expect(text).not.toContain(['trim-context', 'clear-and-recover'].join('-')); // split so `git grep` of the dead name stays empty (#5535)
    }
  });

  it('Stop at end of turn blocks once with the reminder, never when stop_hook_active, and shares the arm', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    expect(call(b, { hook_event_name: 'Stop', stop_hook_active: true })).toBeNull();
    const stop = JSON.parse(call(b, { hook_event_name: 'Stop' })!);
    expect(stop.decision).toBe('block');
    expect(stop.reason).toContain('run the shed procedure now');
    expect(stop.hookSpecificOutput).toBeUndefined();
    // The arm was consumed by the Stop fire: the next prompt is silent.
    expect(call(b)).toBeNull();
  });

  it('Stop below the threshold is silent', () => {
    const b = box();
    write(b, [asst(occ(5_000))]);
    expect(call(b, { hook_event_name: 'Stop' })).toBeNull();
  });

  it('a boundary with bad data is silent and does not fall back to an older assistant usage', () => {
    const b = box();
    for (const bad of [boundary('b1', -5), boundary('b1', 1.5), boundary('', occ(200_000)),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: iso(NOW - 2_000), compactMetadata: { postTokens: occ(200_000) } }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: iso(NOW) }),
      boundary('b1', 200_000, NOW + 600_000)]) {
      rmSync(b.stateDir, { recursive: true, force: true });
      write(b, [asst(occ(300_000)), bad]);
      expect(call(b)).toBeNull();
    }
  });
});

describe('bounded and partial transcripts', () => {
  it('reads only the tail of a huge file, drops its cut first line, and still finds the last usage', () => {
    const b = box();
    const filler = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(900) } });
    const lines: string[] = [];
    for (let i = 0; i < Math.ceil((TAIL_BYTES * 2) / filler.length); i++) lines.push(filler);
    lines.push(asst(occ(170_000)));
    write(b, lines);
    expect(statSync(b.transcript).size).toBeGreaterThan(TAIL_BYTES * 2);
    expect(call(b)).not.toBeNull();
  });

  it('a truncated final line is ignored and the previous complete usage is used', () => {
    const b = box();
    writeFileSync(b.transcript, asst(occ(170_000)) + '\n' + asst(occ(10_000)).slice(0, 40));
    expect(call(b)).not.toBeNull();
  });

  const filler = (n: number) => {
    const line = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(900) } });
    return Array.from({ length: Math.ceil(n / (line.length + 1)) }, () => line);
  };

  it('a usage line 300 KiB before the end is found by reading further back, and fires at the threshold', () => {
    const b = box();
    write(b, [asst(occ(300_000)), ...filler(300 * 1024)]);
    expect(statSync(b.transcript).size).toBeGreaterThan(TAIL_BYTES);
    expect(call(b)).not.toBeNull();
  });

  it('a fresh transcript logs no-usage:fresh and stays silent', () => {
    const b = box();
    write(b, [JSON.stringify({ type: 'user', message: { content: 'hello' } })]);
    expect(call(b)).toBeNull();
    expect(logOf(b)).toContain('skip: no-usage:fresh');
    expect(logOf(b)).not.toContain('no-usage:tail');
  });

  it('no-usage:fresh also holds when the start was reached only after reading further back', () => {
    const b = box();
    write(b, filler(TAIL_BYTES * 2));
    expect(call(b)).toBeNull();
    expect(logOf(b)).toContain('skip: no-usage:fresh');
  });

  it('past the cap it is silent and logs no-usage:tail', () => {
    const b = box();
    write(b, [asst(occ(300_000)), ...filler(LOOKBACK_MAX_BYTES + TAIL_BYTES)]);
    expect(call(b)).toBeNull();
    expect(logOf(b)).toContain('skip: no-usage:tail');
  });

  it('a usage line just inside the cap is found', () => {
    const b = box();
    write(b, [asst(occ(300_000)), ...filler(LOOKBACK_MAX_BYTES - 2 * TAIL_BYTES)]);
    expect(call(b)).not.toBeNull();
  });

  it('the elapsed time is checked before each earlier window: out of budget stops with no-usage:tail', () => {
    const b = box();
    write(b, [asst(occ(300_000)), ...filler(TAIL_BYTES * 3)]);
    let clock = 0;
    const out = run(hook({ transcript_path: b.transcript }), b.env, { now: NOW, nowMs: () => (clock += LOOKBACK_BUDGET_MS) });
    expect(out).toBeNull();
    expect(logOf(b)).toContain('skip: no-usage:tail');
    // the same file with a clock that stands still is read to the usage line
    rmSync(b.stateDir, { recursive: true, force: true });
    expect(run(hook({ transcript_path: b.transcript }), b.env, { now: NOW, nowMs: () => 0 })).not.toBeNull();
  });

  it('a usage line that crosses a window edge is found', () => {
    const b = box();
    const usage = asst(occ(300_000), { text: 'y'.repeat(2_000) });
    // the file is the usage line, then filler sized so the first window starts half way into the usage line
    const after = filler(TAIL_BYTES - Math.floor(usage.length / 2)).join('\n');
    writeFileSync(b.transcript, usage + '\n' + after + '\n');
    const cutAt = statSync(b.transcript).size - TAIL_BYTES;
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt).toBeLessThan(usage.length);
    expect(call(b)).not.toBeNull();
  });

  it('a single usage line longer than a window is found whole', () => {
    const b = box();
    write(b, [asst(occ(300_000), { text: 'z'.repeat(TAIL_BYTES + 5_000) }), JSON.stringify({ type: 'user', message: { content: 'next' } })]);
    expect(call(b)).not.toBeNull();
  });

  it('a compact boundary in the last window with the usage line before it decides for that line\'s model', () => {
    const b = box();
    write(b, [asst(occ(300_000)), ...filler(300 * 1024), boundary('b-1', occ(160_000))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b).lastBoundary).toBe('b-1');
  });

  it('a boundary alone does not end the read as unknown-model while earlier windows may hold the usage line', () => {
    const b = box();
    write(b, [asst(occ(10_000), { model: SONNET }), ...filler(300 * 1024), boundary('b-2', occ(100_000))]);
    expect(call(b)).not.toBeNull();
    expect(logOf(b)).not.toContain('unknown-model');
  });

  it('nothing from the transcript reaches the output, the log or the state (canary) when reading further back', () => {
    const b = box();
    write(b, [asst(occ(300_000), { text: SECRET }), ...filler(300 * 1024)]);
    const out = call(b);
    expect(out).not.toBeNull();
    const seen = [out, logOf(b), readFileSync(join(b.stateDir, 'reminder', `${SID}.json`), 'utf8')].join('\n');
    expect(seen).not.toContain(SECRET);
  });

  it('scanTail keeps file order and ignores unparseable lines', () => {
    const s = scanTail(['junk', asst(1000), '{"x"', boundary('b1', 500), asst(2000)].join('\n'), true);
    expect(s.assistant?.idx).toBe(4);
    expect(s.boundary?.idx).toBe(3);
  });
});

describe('one arm: threshold fire, one escalation, never a third', () => {
  // Incident 2026-11-19: GLM auto-compacts at ~167k occupied (92 measured compactions: min 165k, median 167k). The reminder
  // must fire, and escalate, BEFORE that point or the compaction sheds the worker mid-task and the reminder is moot.
  // A MEASUREMENT, not a source constant (the minimum of the 92 compactions): if the GLM window or Claude Code's buffer
  // changes, re-measure and update it here and in the README.
  const GLM_AUTO_COMPACT_OCCUPIED = 165_000;
  it('GLM fires with runway before the auto-compact point, escalates once after 20k more, still before it', () => {
    const b = box();
    write(b, [asst(occ(49_999), { model: 'glm-5.3' })]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(50_000), { model: 'glm-5.3' })]);
    expect(call(b)).not.toBeNull();
    expect(occ(50_000)).toBeLessThan(GLM_AUTO_COMPACT_OCCUPIED - 40_000);
    expect(escalationFor('glm-5.3')).toBe(20_000);
    write(b, [asst(occ(50_000 + 20_000 - 1), { model: 'glm-5.3' })]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(50_000 + 20_000), { model: 'glm-5.3' })]);
    expect(call(b)).not.toBeNull();
    expect(occ(50_000 + 20_000)).toBeLessThan(GLM_AUTO_COMPACT_OCCUPIED);
    expect(stateOf(b)).toMatchObject({ fires: 2 });
    write(b, [asst(occ(50_000 + 100_000), { model: 'glm-5.3' })]);
    expect(call(b)).toBeNull();
  });

  it('a fresh GLM recovery context (about 84k occupied, 17k reclaimable) stays silent; Claude models keep the default step', () => {
    const b = box();
    write(b, [asst(84_000, { model: 'glm-5.3' })]);
    expect(call(b)).toBeNull();
    expect(escalationFor(OPUS)).toBe(ESCALATION_TOKENS);
    expect(escalationFor(SONNET)).toBe(ESCALATION_TOKENS);
    expect(escalationFor(undefined)).toBe(ESCALATION_TOKENS);
  });

  it('from the source constants: GLM fire and escalation both land below the measured compaction point', () => {
    const fire = thresholdFor('glm-5.3');
    expect(fire).not.toBeNull();
    expect(FLOOR_TOKENS + (fire as number)).toBeLessThan(GLM_AUTO_COMPACT_OCCUPIED);
    expect(FLOOR_TOKENS + (fire as number) + escalationFor('glm-5.3')).toBeLessThan(GLM_AUTO_COMPACT_OCCUPIED);
  });

  it('every per-model escalation step in THRESHOLDS is a positive integer (escalationFor never silently falls back)', () => {
    for (const entry of THRESHOLDS) {
      if (entry.length < 3) continue;
      const step = (entry as readonly [string, number, number])[2];
      expect(Number.isInteger(step) && step > 0).toBe(true);
      expect(escalationFor(`${entry[0]}-x`)).toBe(step);
    }
  });

  // #4518 acceptance 3: the GLM change leaves every other family exactly as it was. Literal numbers on purpose: a pin written
  // against the exported constants would follow a change to them instead of catching it.
  // #9660 item 6: the whole table is pinned, so an added or changed entry fails here (a filter on three names let an unrelated
  // entry through). Opus, Sonnet and GLM keep their literal values from #2163 and #4518; Fable and Haiku are #9476's.
  it('the THRESHOLDS table is pinned entry by entry: Opus 150k, Sonnet 100k, GLM 50k with its 20k step, Fable and Haiku 100k', () => {
    expect(THRESHOLDS).toEqual([
      ['claude-opus', 150_000], ['claude-sonnet', 100_000], ['glm', 50_000, 20_000], ['claude-fable', 100_000], ['claude-haiku', 100_000],
    ]);
    expect(ESCALATION_TOKENS).toBe(50_000);
    expect(FLOOR_TOKENS).toBe(67_000);
    for (const model of [OPUS, SONNET]) expect(escalationFor(model)).toBe(50_000);
  });

  it('Sonnet escalates at exactly +50k after its 100k fire, the step it had before the GLM change', () => {
    const b = box();
    write(b, [asst(occ(100_000), { model: SONNET })]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(149_999), { model: SONNET })]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(150_000), { model: SONNET })]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 2, atReclaimable: 150_000 });
  });

  it('fires once at the threshold, is silent on repeated prompts, escalates once at +50k, then never again', () => {
    const b = box();
    write(b, [asst(occ(150_000))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 1, atReclaimable: 150_000, firedThreshold: 150_000 });
    for (let i = 0; i < 3; i++) expect(call(b)).toBeNull();
    write(b, [asst(occ(150_000 + ESCALATION_TOKENS - 1))]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(150_000 + ESCALATION_TOKENS))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 2 });
    write(b, [asst(occ(150_000 + 4 * ESCALATION_TOKENS))]);
    expect(call(b)).toBeNull();
    expect(call(b)).toBeNull();
    expect(stateOf(b).fires).toBe(2);
  });

  it('a new session_id arms again (a /clear or a shed relaunch)', () => {
    const b = box();
    write(b, [asst(occ(160_000))]);
    expect(call(b)).not.toBeNull();
    const sid2 = '0c1784fa-3702-4644-9fc6-e8993beff1b1';
    const t2 = join(b.projects, `${sid2}.jsonl`);
    writeFileSync(t2, asst(occ(160_000)) + '\n');
    expect(call(b, { session_id: sid2, transcript_path: t2 })).not.toBeNull();
    expect(call(b)).toBeNull();
  });

  it('hysteresis: inside the band nothing resets; a drop of 30k below the threshold re-arms; regrowth fires again', () => {
    const b = box();
    write(b, [asst(occ(155_000))]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(150_000 - HYSTERESIS_TOKENS + 1_000))]);
    expect(call(b)).toBeNull();
    expect(stateOf(b).fires).toBe(1);
    write(b, [asst(occ(155_000))]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(150_000 - HYSTERESIS_TOKENS - 1_000))]);
    expect(call(b)).toBeNull();
    expect(stateOf(b).fires).toBe(0);
    write(b, [asst(occ(152_000))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b).fires).toBe(1);
  });

  it('a model change does not erase the arm: the drop is judged against the threshold the arm fired under', () => {
    const b = box();
    write(b, [asst(occ(105_000), { model: SONNET })]);
    expect(call(b)).not.toBeNull();
    // Same reclaimable under opus (threshold 150k) is far below 150k - 30k, but the arm fired under sonnet's 100k.
    write(b, [asst(occ(105_000), { model: OPUS })]);
    expect(call(b)).toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 1, firedThreshold: 100_000 });
    write(b, [asst(occ(105_000 + ESCALATION_TOKENS), { model: OPUS })]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b).fires).toBe(2);
  });
});

describe('compaction boundaries (A0: same id and file, a compact_boundary line appended)', () => {
  it('a newer boundary replaces an older, higher assistant usage: the old usage is never used after it', () => {
    const b = box();
    write(b, [asst(occ(400_000)), boundary('B1', occ(20_000))]);
    expect(call(b)).toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 0, lastBoundary: 'B1', lastReclaimable: 20_000 });
  });

  it('the boundary estimate is OCCUPIED context: the floor is applied before the policy comparison', () => {
    const b = box();
    write(b, [asst(occ(10_000)), boundary('B1', 150_000)]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(10_000)), boundary('B2', 150_000 + FLOOR_TOKENS)]);
    expect(call(b)).not.toBeNull();
  });

  it('a boundary resets the arm ONCE: repeated prompts against the same unchanged boundary cannot defeat the max-two rule', () => {
    const b = box();
    write(b, [asst(occ(180_000))]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(180_000)), boundary('B1', occ(180_000))]);
    expect(call(b)).not.toBeNull(); // the boundary reset the arm; the new arm fires once
    for (let i = 0; i < 5; i++) expect(call(b)).toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 1, lastBoundary: 'B1' });
    // A genuinely later boundary starts a new arm.
    write(b, [asst(occ(180_000)), boundary('B1', occ(180_000)), boundary('B2', occ(190_000))]);
    expect(call(b)).not.toBeNull();
    for (let i = 0; i < 3; i++) expect(call(b)).toBeNull();
  });

  it('once an assistant reply follows the boundary, ordinary usage is judged again with the consumed boundary kept', () => {
    const b = box();
    write(b, [asst(occ(10_000)), boundary('B1', occ(20_000)), asst(occ(30_000))]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(10_000)), boundary('B1', occ(20_000)), asst(occ(155_000))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 1 });
  });

  it('no assistant line in the tail with a fresh boundary: the model is unknown, so silent', () => {
    const b = box();
    write(b, [boundary('B1', occ(300_000))]);
    expect(call(b)).toBeNull();
  });

  it('two concurrent callbacks observing one boundary reset and fire exactly once (CLI)', async () => {
    const b = box();
    write(b, [asst(occ(10_000)), boundary('B1', occ(180_000), Date.now() - 1_000)]);
    // The CLI uses the real clock, so build timestamps from it.
    write(b, [asst(occ(10_000), { ts: Date.now() - 3_000 }), boundary('B1', occ(180_000), Date.now() - 1_000)]);
    const outs = await Promise.all(Array.from({ length: 6 }, () => spawnHook(b)));
    expect(outs.filter((o) => o !== '')).toHaveLength(1);
    expect(stateOf(b)).toMatchObject({ fires: 1, lastBoundary: 'B1' });
  });
});

function spawnHook(b: Box, over: Record<string, unknown> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('node', [SCRIPT], { env: b.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', (code) => { code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)); });
    p.stdin.end(hook({ transcript_path: b.transcript, ...over }));
  });
}

describe('concurrent callbacks (CLI, real processes)', () => {
  it('N simultaneous initial callbacks at the threshold emit exactly once', async () => {
    const b = box();
    write(b, [asst(occ(170_000), { ts: Date.now() - 2_000 })]);
    const outs = await Promise.all(Array.from({ length: 8 }, () => spawnHook(b)));
    expect(outs.filter((o) => o !== '')).toHaveLength(1);
    expect(stateOf(b).fires).toBe(1);
  });

  it('N simultaneous callbacks at the escalation crossing emit exactly once, and never a third', async () => {
    const b = box();
    write(b, [asst(occ(170_000), { ts: Date.now() - 2_000 })]);
    expect((await spawnHook(b)) !== '').toBe(true);
    write(b, [asst(occ(170_000 + ESCALATION_TOKENS), { ts: Date.now() - 2_000 })]);
    const outs = await Promise.all(Array.from({ length: 8 }, () => spawnHook(b)));
    expect(outs.filter((o) => o !== '')).toHaveLength(1);
    expect(stateOf(b).fires).toBe(2);
    write(b, [asst(occ(170_000 + 3 * ESCALATION_TOKENS), { ts: Date.now() - 2_000 })]);
    expect((await Promise.all(Array.from({ length: 4 }, () => spawnHook(b)))).filter((o) => o !== '')).toHaveLength(0);
  });
});

describe('untrusted input', () => {
  it.each(['../etc/passwd', 'a/b', 'short', 'x'.repeat(65), 'has space.json', '', '..', 'a'.repeat(8) + '/..', 'id\u0000nul-byte-xx'])(
    'session_id %j is refused before any path is built', (bad) => {
      const b = box();
      write(b, [asst(occ(200_000))]);
      expect(call(b, { session_id: bad })).toBeNull();
      expect(existsSync(b.stateDir) ? readdirSync(b.stateDir).filter((n) => n !== 'reminder.log') : []).toEqual([]);
    });

  it('a session_id that is not a string is refused', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    for (const bad of [123, null, ['x'], { a: 1 }]) expect(call(b, { session_id: bad })).toBeNull();
  });

  it('refuses a transcript outside <config>/projects, however it is spelled', () => {
    const b = box();
    const outside = join(b.root, 'elsewhere.jsonl');
    writeFileSync(outside, asst(occ(200_000)) + '\n');
    const link = join(b.projects, 'link.jsonl');
    symlinkSync(outside, link);
    const dirLink = join(b.projects, 'dirlink');
    symlinkSync(b.root, dirLink);
    for (const p of [outside, link, join(b.projects, '..', '..', '..', 'elsewhere.jsonl'), join(dirLink, 'elsewhere.jsonl'), '/etc/passwd',
      join(b.config, 'projects.jsonl'), '', 'relative.jsonl', 'x\u0000y']) {
      expect(call(b, { transcript_path: p })).toBeNull();
    }
    expect(call(b, { transcript_path: 123 })).toBeNull();
  });

  it('uses CLAUDE_CONFIG_DIR when set (this host) and HOME/.claude otherwise', () => {
    const viaEnv = box();
    write(viaEnv, [asst(occ(200_000))]);
    expect(call(viaEnv)).not.toBeNull();
    // With the env var pointing elsewhere, a transcript under HOME/.claude is refused.
    const b = box();
    const homeProjects = join(b.home, '.claude', 'projects', 'p'); mkdirSync(homeProjects, { recursive: true });
    const t = join(homeProjects, `${SID}.jsonl`);
    writeFileSync(t, asst(occ(200_000)) + '\n');
    expect(call(b, { transcript_path: t })).toBeNull();
    // Without the env var, the default root applies.
    const d = box({ configEnv: false });
    const dp = join(d.home, '.claude', 'projects', 'p'); mkdirSync(dp, { recursive: true });
    const dt = join(dp, `${SID}.jsonl`);
    writeFileSync(dt, asst(occ(200_000)) + '\n');
    expect(call(d, { transcript_path: dt })).not.toBeNull();
  });

  it('refuses a file owned by another user, and a directory', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    expect(run(hook({ transcript_path: b.transcript }), b.env, { now: NOW, uid: (process.getuid?.() ?? 1000) + 1 })).toBeNull();
    const dirPath = join(b.projects, 'adir.jsonl'); mkdirSync(dirPath);
    expect(call(b, { transcript_path: dirPath })).toBeNull();
  });
});

describe('failure silence', () => {
  it('a state dir that cannot be created is silent, and the hook still exits 0 (CLI)', () => {
    const b = box();
    write(b, [asst(occ(200_000), { ts: Date.now() - 1_000 })]);
    writeFileSync(b.stateDir, 'a file where the directory should be');
    expect(call(b)).toBeNull();
    const r = spawnSync('node', [SCRIPT], { input: hook({ transcript_path: b.transcript }), env: b.env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('an unwritable state dir is silent: no output when the arm cannot be recorded', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    mkdirSync(join(b.stateDir, 'reminder'), { recursive: true });
    chmodSync(join(b.stateDir, 'reminder'), 0o500);
    try {
      if (process.getuid?.() === 0) return; // root ignores modes
      expect(call(b)).toBeNull();
    } finally { chmodSync(join(b.stateDir, 'reminder'), 0o700); }
  });

  it('a held fresh lock makes the hook silent instead of blocking it; a stale lock is taken over', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    const lock = join(b.stateDir, 'reminder', `${SID}.lock`);
    mkdirSync(lock, { recursive: true });
    let clock = Date.now();
    const out = run(hook({ transcript_path: b.transcript }), b.env, { now: NOW, nowMs: () => (clock += 700) });
    expect(out).toBeNull();
    expect(logOf(b)).toContain('skip: lock-timeout');
    const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
    utimesSync(lock, old, old);
    expect(call(b)).not.toBeNull();
    expect(existsSync(lock)).toBe(false);
  });

  it('a corrupt state file is replaced, not trusted and not fatal', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    mkdirSync(join(b.stateDir, 'reminder'), { recursive: true });
    for (const junk of ['{"fires":99}', 'nope', '{"fires":"x"}', '[]']) {
      writeFileSync(join(b.stateDir, 'reminder', `${SID}.json`), junk);
      rmSync(join(b.stateDir, 'reminder.log'), { force: true });
      expect(call(b)).not.toBeNull();
    }
  });

  it('an unwritable log is silent', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    mkdirSync(b.stateDir, { recursive: true });
    mkdirSync(join(b.stateDir, 'reminder.log'));
    expect(call(b)).not.toBeNull();
  });
});

describe('no leaks, no side effects, bounded state', () => {
  it('never copies transcript text, tool output or usage objects into the output, the log or the state', () => {
    const b = box();
    write(b, [JSON.stringify({ type: 'user', message: { content: `token ${SECRET}` } }),
      JSON.stringify({ type: 'tool_result', content: `output ${SECRET}` }),
      asst(occ(200_000), { text: `reply ${SECRET}` })]);
    const out = call(b);
    expect(out).not.toBeNull();
    const everything = [out!, logOf(b), ...readdirSync(join(b.stateDir, 'reminder')).map((n) => readFileSync(join(b.stateDir, 'reminder', n), 'utf8'))].join('\n');
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain('cache_read_input_tokens');
    expect(everything).not.toContain(b.transcript);
    // The log names the worktree (cwd basename) and a reason code or a count, nothing else.
    expect(logOf(b)).toMatch(/Z demo-wt fire 1 reclaimable=\d+k\n$/);
  });

  it('writes only inside the state dir: the config root and HOME are left byte-identical', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    const snap = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).map((e) => `${e.parentPath}/${e.name}:${e.isFile() ? statSync(join(e.parentPath, e.name)).size : 'd'}`).sort();
    const before = [snap(b.config), snap(b.home)];
    expect(call(b)).not.toBeNull();
    expect([snap(b.config), snap(b.home)]).toEqual(before);
  });

  it('the cwd basename in the log is sanitised', () => {
    const b = box();
    write(b, [JSON.stringify({ type: 'user', message: { content: 'no usage here' } })]);
    call(b, { cwd: '/x/ev il\nname;rm -rf' });
    expect(logOf(b)).not.toMatch(/[;\n].*rm/);
    expect(logOf(b)).toContain('evilnamerm-rf');
  });

  it('prunes state older than seven days and caps the number of state files', () => {
    const b = box();
    const dir = join(b.stateDir, 'reminder');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < STATE_MAX_FILES + 25; i++) writeFileSync(join(dir, `old-session-${String(i).padStart(4, '0')}.json`), '{"fires":1}');
    const ancient = new Date(NOW - 8 * 24 * 3_600_000);
    utimesSync(join(dir, 'old-session-0000.json'), ancient, ancient);
    write(b, [asst(occ(200_000))]);
    expect(call(b)).not.toBeNull();
    const left = readdirSync(dir).filter((n) => n.endsWith('.json'));
    expect(left.length).toBeLessThanOrEqual(STATE_MAX_FILES);
    expect(left).not.toContain('old-session-0000.json');
    expect(left).toContain(`${SID}.json`);
  });

  it('caps the log: rotates it once it is over the size limit', () => {
    const b = box();
    mkdirSync(b.stateDir, { recursive: true });
    writeFileSync(join(b.stateDir, 'reminder.log'), 'x'.repeat(300 * 1024));
    write(b, [JSON.stringify({ type: 'user', message: { content: 'no usage here' } })]);
    call(b);
    expect(existsSync(join(b.stateDir, 'reminder.log.1'))).toBe(true);
    expect(statSync(join(b.stateDir, 'reminder.log')).size).toBeLessThan(1024);
  });
});

describe('Juliet, Bindi, Rook (#2231 review): stdin, pruning, write failure, takeover, modes', () => {
  it('stdin that never reaches EOF cannot hold the hook past its watchdog (CLI)', async () => {
    const b = box();
    write(b, [asst(occ(200_000), { ts: Date.now() - 1_000 })]);
    const started = Date.now();
    const p = spawn('node', [SCRIPT], { env: b.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stdin.write('{"session_id":"' + SID + '"'); // a partial document, and the pipe stays open
    const code = await new Promise<number | null>((resolve) => { p.on('close', resolve); setTimeout(() => { p.kill('SIGKILL'); }, 6_000); });
    const elapsed = Date.now() - started;
    expect(code).toBe(0);
    expect(out).toBe('');
    expect(elapsed).toBeLessThan(3_300);
  }, 10_000);

  it('a large file with no usage line is read back to the cap and the CLI still exits inside the watchdog', async () => {
    const b = box();
    const line = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(900) } });
    writeFileSync(b.transcript, Array.from({ length: Math.ceil((LOOKBACK_MAX_BYTES * 2) / line.length) }, () => line).join('\n') + '\n');
    const started = Date.now();
    const p = spawn('node', [SCRIPT], { env: b.env, stdio: ['pipe', 'pipe', 'pipe'] });
    p.stdin.end(hook({ transcript_path: b.transcript }));
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const code = await new Promise<number | null>((resolve) => { p.on('close', resolve); setTimeout(() => { p.kill('SIGKILL'); }, 6_000); });
    expect(code).toBe(0);
    expect(out).toBe('');
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(logOf(b)).toContain('skip: no-usage:tail');
  }, 10_000);

  it('state for many below-threshold sessions stays bounded: the directory is pruned when a session first writes', () => {
    const b = box();
    const dir = join(b.stateDir, 'reminder');
    for (let i = 0; i < STATE_MAX_FILES + 5; i++) {
      const sid = `sess-${String(i).padStart(4, '0')}-aaaa`;
      const t = join(b.projects, `${sid}.jsonl`);
      writeFileSync(t, asst(occ(10_000)) + '\n');
      expect(call(b, { session_id: sid, transcript_path: t })).toBeNull();
      const m = new Date(NOW + i * 1000);
      utimesSync(join(dir, `${sid}.json`), m, m);
    }
    expect(readdirSync(dir).filter((n) => n.endsWith('.json')).length).toBeLessThanOrEqual(STATE_MAX_FILES);
  });

  it('removes leftover temp and dead-lock files from a crashed write or takeover', () => {
    const b = box();
    const dir = join(b.stateDir, 'reminder');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `${SID}.json.4242.tmp`);
    const dead = join(dir, `${SID}.lock.dead.4242.abc123`);
    writeFileSync(tmp, 'x'); mkdirSync(dead);
    const old = new Date(NOW - 2 * 3_600_000);
    utimesSync(tmp, old, old); utimesSync(dead, old, old);
    write(b, [asst(occ(10_000))]);
    call(b);
    expect(existsSync(tmp)).toBe(false);
    expect(existsSync(dead)).toBe(false);
  });

  it('a state write that fails AFTER the directory is writable prints nothing (write-before-output is pinned)', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    const target = join(b.stateDir, 'reminder', `${SID}.json`);
    mkdirSync(join(target, 'blocker'), { recursive: true }); // a non-empty directory where the state file goes: rename fails
    expect(call(b)).toBeNull();
    expect(logOf(b)).toMatch(/ skip: error event=UserPromptSubmit$/m);
  });

  it('a stale lock is taken over by rename; a live lock that replaced it meanwhile is put back and the body never runs', () => {
    const b = box();
    const dir = join(b.stateDir, 'reminder'); mkdirSync(dir, { recursive: true });
    const lock = join(dir, `${SID}.lock`);
    mkdirSync(lock);
    const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
    utimesSync(lock, old, old);
    let ran = 0;
    let clock = Date.now();
    const out = withLock(dir, SID, () => { ran++; return 'ran'; }, () => (clock += 400), {
      // Between our look and our takeover, another process replaces the dead lock with a live one.
      beforeTakeover: (l) => { rmSync(l, { recursive: true }); mkdirSync(l); },
    });
    expect(out).toBeUndefined();
    expect(ran).toBe(0);
    expect(existsSync(lock)).toBe(true); // the live lock is still where its holder put it
    expect(readdirSync(dir).filter((n) => n.includes('.dead.'))).toEqual([]);
    // With nothing in the way, a stale lock is taken over and the body runs once.
    rmSync(lock, { recursive: true }); mkdirSync(lock); utimesSync(lock, old, old);
    expect(withLock(dir, SID, () => { ran++; return 'ran'; })).toBe('ran');
    expect(ran).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('creates the state directory private (0700) and the state file 0600', () => {
    const b = box();
    write(b, [asst(occ(10_000))]);
    call(b);
    expect(statSync(join(b.stateDir, 'reminder')).mode & 0o777).toBe(0o700);
    expect(statSync(join(b.stateDir, 'reminder', `${SID}.json`)).mode & 0o777).toBe(0o600);
  });
});

describe('scope: a reminder and nothing else', () => {
  it('the source performs no process control, terminal input, network, settings write or hadron call', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    for (const banned of ['child_process', 'process.kill', 'spawn(', 'exec(', 'execSync', 'fetch(', 'node:http', 'node:net', 'settings.json',
      'settings.local.json', 'hadron ', 'PostToolUse', 'PreCompact']) {
      // The words may appear in prose comments; none may appear as code. The header names PreCompact and PostToolUse
      // only as things this hook does NOT do.
      const code = src.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
      expect(code, banned).not.toContain(banned);
    }
  });
});

describe('observe and decide stay pure', () => {
  it('observe: a newer boundary beats an older assistant line; an older boundary does not', () => {
    const newer = observe(scanTail([asst(occ(300_000)), boundary('B1', occ(20_000))].join('\n'), true), NOW);
    expect(newer).toMatchObject({ occupied: occ(20_000), boundaryId: 'B1' });
    const older = observe(scanTail([boundary('B1', occ(20_000)), asst(occ(300_000))].join('\n'), true), NOW);
    expect(older).toMatchObject({ occupied: occ(300_000), boundaryId: null });
  });
});

describe('#9478: a reminder at every task finish above the threshold (Stop only; QAPH (a): outside the arm)', () => {
  const TASK_ID = '01a2c4ae430b74ef9118bbb500b3730f';
  const FINISHED = `✓ finished task AT0.1.1 ${TASK_ID} (succeeded)`;
  const CANCELLED = `✓ cancelled task AT0.1.1 ${TASK_ID} (CANCELLED)`;
  /** The CLI's retired binary name, still run on hosts; split so #7469's scan of scripts/ sees no quoted old name. */
  const FORMER_CLI = 'had' + 'ron';
  const prompt = (text = 'go on') => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const use = (id: string, name: string, input: Record<string, unknown>, tokens: number) => JSON.stringify({
    type: 'assistant', timestamp: iso(NOW - 6_000),
    message: { model: OPUS, content: [{ type: 'tool_use', id, name, input }],
      usage: { input_tokens: 2, cache_read_input_tokens: tokens - 2, cache_creation_input_tokens: 0, output_tokens: 5 } },
  });
  const result = (id: string, content: unknown, isError = false) => JSON.stringify({
    type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  });
  interface Call { id?: string; name?: string; command?: string; out?: unknown; isError?: boolean }
  /** One tool call and its result, as Claude Code writes them: an assistant tool_use line, then a user tool_result line. */
  const callLines = (c: Call, tokens: number) => {
    const id = c.id ?? 'toolu_01FinishA';
    const name = c.name ?? 'Bash';
    const input = name === 'Bash' ? { command: c.command ?? `amalit team task finish AT0.1.1 --outcome succeeded` } : { taskId: 'AT0.1.1', outcome: 'succeeded' };
    return [use(id, name, input, tokens), result(id, c.out ?? (name === 'Bash' ? FINISHED : 'Finished'), c.isError ?? false)];
  };
  /** A turn: the prompt, the calls, and a closing assistant reply that carries the measured context. */
  const turn = (calls: Call[], reclaimable = 200_000) =>
    [prompt(), ...calls.flatMap((c) => callLines(c, occ(reclaimable))), asst(occ(reclaimable), { text: 'done' })];
  const stop = (b: Box, over: Record<string, unknown> = {}) => call(b, { hook_event_name: 'Stop', ...over });
  /** Whether a Stop gave the finish reminder (another Stop may still give the ordinary one: the arm was left as it was). */
  const finishFired = (out: string | null) => out !== null && JSON.parse(out).reason.includes('You just finished a task.');
  const hash16 = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);
  const FINISH_TEXT_200_150 = 'Context reclaimable is about 200k (approximate; policy 150k for your model). You just finished a task. ' +
    'If you have no other task in progress, run the shed procedure now (task base-agent-system:tasks:reset-my-context, skill hadron-reset-context), ' +
    'which ends with `amalit team session reset-context`; if an irreversible operation is still open, finish or record it first. ' +
    'If the reset refuses, follow its reason; if it cannot reset this terminal, ask the lifecycle manager.';

  it.each<[string, Call]>([
    ['amalit team task finish (Bash, receipt)', {}],
    ['the former binary name\'s team task cancel by path, after cd and an env assignment (Bash, receipt)',
      { command: `cd /w && AMALIT_APP=x ~/.local/bin/${FORMER_CLI} team task cancel AT0.1.1`, out: CANCELLED }],
    ['a successful finish piped to head -1 still prints its receipt', { command: `amalit team task finish AT0.1.1 --outcome succeeded | head -1` }],
    ['the MCP finish tool', { name: 'mcp__hadron__amalit_task_finish' }],
    ['the MCP cancel tool under its former hadron-prefixed name', { name: 'mcp__amalit__hadron_task_cancel' }],
  ])('a Stop after a successful finish at or above the threshold fires once with the finish text: %s', (_n, c) => {
    const b = box();
    write(b, turn([c]));
    const out = JSON.parse(stop(b)!);
    expect(out.reason).toContain('You just finished a task.');
    expect(out).toEqual({ decision: 'block', reason: FINISH_TEXT_200_150 });
    expect(finishFired(stop(b))).toBe(false);
  });

  it('the finish text names the procedure before the command, keeps the irreversible-operation line and asserts no boundary', () => {
    const t = FINISH_TEXT_200_150;
    expect(t.indexOf('reset-my-context')).toBeLessThan(t.indexOf('amalit team session reset-context'));
    expect(t).toContain('If you have no other task in progress');
    expect(t).toContain('if an irreversible operation is still open, finish or record it first');
    expect(t).not.toMatch(/you are at a (completed-)?task boundary/i);
  });

  it('the same finish below the threshold is silent; its hash is still kept, so that finish can never fire later', () => {
    const b = box();
    write(b, turn([{}], 149_999));
    expect(stop(b)).toBeNull();
    expect(stateOf(b).lastFinish).toBe(hash16('toolu_01FinishA'));
  });

  it.each<[string, Call[]]>([
    ['a Bash finish whose result is an error', [{ isError: true }]],
    ['a refused finish in a pipeline: not an error, but no receipt', [{ command: 'amalit team task finish AT0.1.1 | head -1', out: 'amalit: --outcome is required — one word, e.g. succeeded or failed' }]],
    ['a quoted command in a chat message, even next to receipt text', [{ command: `amalit team chat post "done; amalit team task finish AT0.1.1 && amalit team task cancel AT0.1.2"`, out: `posted #1\n${FINISHED}` }]],
    ['a command that only echoes the words', [{ command: 'echo amalit team task finish AT0.1.1', out: FINISHED }]],
    ['a cancel command answered with a finish receipt (the verb must match)', [{ command: 'amalit team task cancel AT0.1.1', out: FINISHED }]],
    ['an MCP finish whose result is an error', [{ name: 'mcp__hadron__amalit_task_finish', out: 'TASK_NOT_STARTED', isError: true }]],
    ['an MCP tool that is not a finish or cancel', [{ name: 'mcp__hadron__amalit_task_progress' }]],
    ['a turn with no finish', [{ command: 'git status', out: 'nothing to commit' }]],
  ])('%s keeps today\'s behaviour exactly: the arm-shared Stop reminder, then silence', (_n, calls) => {
    const b = box();
    write(b, turn(calls));
    expect(JSON.parse(stop(b)!)).toEqual({ decision: 'block', reason: STOP_REMINDER_TEXT(200, 150) });
    expect(stateOf(b).fires).toBe(1);
    expect(stop(b)).toBeNull();
  });

  it.each<[string, string]>([
    ['a receipt line that does not start the line', `note: ${FINISHED}`],
    ['a receipt without the check mark', FINISHED.slice(2)],
    ['a receipt whose task id is not 32 hex', `✓ finished task AT0.1.1 ${TASK_ID.slice(0, 31)} (succeeded)`],
    ['a receipt with no task id', '✓ finished task AT0.1.1 (succeeded)'],
  ])('only the CLI\'s exact receipt line counts: %s keeps today\'s behaviour (#9532 LOCAL F1, QA F2)', (_n, out) => {
    const b = box();
    write(b, turn([{ out }]));
    expect(JSON.parse(stop(b)!).reason).toBe(STOP_REMINDER_TEXT(200, 150));
  });

  // Crafted commands at the cap: each was super-linear in the quote strip or CLI_FINISH before b5eaea5d / this fix.
  const crafted = (n: number) => [';'.repeat(n), ';a=;'.repeat(n / 4), '"\\'.repeat(n / 2), `"${'\\"'.repeat(n / 2 - 1)}`, `${'x/;'.repeat(n / 3 - 20)}amalit team task finish AT0.1.1`,
    '\n'.repeat(n), ';a=b\n'.repeat(n / 5), `;${'a=b\n'.repeat(n / 4 - 1)}`, `${'\n \t'.repeat(n / 3 - 20)}amalit team task finish AT0.1.1`];

  it('the command scans are linear: crafted commands at the cap are judged in well under the watchdog (#9532 BLIND F1, SECURITY F1)', () => {
    for (const command of crafted(COMMAND_MAX)) {
      const t = performance.now();
      for (let k = 0; k < 20; k++) cliFinishVerbs(command);
      // Linear: about 3 ms for all 20; the quadratic shapes took 0.5-2.6 s EACH. The bound leaves room for a loaded runner.
      expect(performance.now() - t, JSON.stringify(command.slice(0, 12))).toBeLessThan(1_500);
    }
    expect([...cliFinishVerbs(`${'x/;'.repeat(5_000)}amalit team task finish AT0.1.1`)]).toEqual(['finish']);
    expect([...cliFinishVerbs(`cd /w\n  X=1\tamalit team task finish AT0.1.1`)]).toEqual(['finish']);
    expect(cliFinishVerbs(`amalit team task finish AT0.1.1 ${'x'.repeat(COMMAND_MAX)}`).size).toBe(0);
  });

  it('a whole tail of crafted Bash calls is scanned in well under the watchdog (#9532 SECURITY F1)', () => {
    const lines: string[] = [prompt()];
    let k = 0;
    while (lines.join('\n').length < TAIL_BYTES) for (const command of crafted(COMMAND_MAX)) lines.push(use(`toolu_${k++}`, 'Bash', { command }, occ(200_000)));
    const t = performance.now();
    scanTail(lines.join('\n'), true);
    expect(performance.now() - t).toBeLessThan(1_500);
  });

  it('stripQuotes removes each quoted run, keeps escapes inside double quotes, and drops the rest after an unterminated quote', () => {
    expect(stripQuotes(`a 'b;c' "d\\"e;f" g`)).toBe(`a '' '' g`);
    expect(stripQuotes(`x; "unterminated; amalit team task finish A`)).toBe('x; ');
    expect([...cliFinishVerbs(`echo "a\\"; amalit team task finish A"`)]).toEqual([]);
  });

  it('a finish in an earlier turn (before the last prompt line) is not this turn\'s finish', () => {
    const b = box();
    write(b, [...turn([{}]), prompt('next'), asst(occ(200_000), { text: 'ok' })]);
    expect(JSON.parse(stop(b)!).reason).toBe(STOP_REMINDER_TEXT(200, 150));
  });

  it('tool results and meta lines are user lines that start no turn', () => {
    const b = box();
    const t = turn([{}]);
    t.splice(t.length - 1, 0, JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'skill text' } }));
    write(b, t);
    expect(JSON.parse(stop(b)!).reason).toBe(FINISH_TEXT_200_150);
  });

  it('a UserPromptSubmit never gives the finish reminder: the finish case is Stop only', () => {
    const b = box();
    write(b, turn([{}]));
    expect(JSON.parse(call(b)!).hookSpecificOutput.additionalContext).toBe(REMINDER_TEXT(200, 150));
  });

  it('QAPH (a): after both arm fires a finish still fires, the arm is unchanged, and a later finish fires again', () => {
    const b = box();
    write(b, [asst(occ(200_000))]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(250_000))]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(320_000))]);
    expect(call(b)).toBeNull(); // never a third ordinary reminder
    const arm = stateOf(b);
    expect(arm.fires).toBe(2);

    write(b, turn([{ id: 'toolu_01FinishA' }], 320_000));
    expect(JSON.parse(stop(b)!).reason).toContain('You just finished a task.');
    expect(stateOf(b)).toMatchObject({ fires: 2, atReclaimable: arm.atReclaimable, firedThreshold: arm.firedThreshold });
    expect(stop(b)).toBeNull();

    write(b, turn([{ id: 'toolu_01FinishB' }], 330_000));
    expect(JSON.parse(stop(b)!).reason).toContain('You just finished a task.');
    expect(stateOf(b)).toMatchObject({ fires: 2, atReclaimable: arm.atReclaimable });
    expect(call(b)).toBeNull(); // and the ordinary reminders stay spent
  });

  it('an arm fire due on the same Stop: one message, the finish text, and the arm left as it was', () => {
    const b = box();
    write(b, turn([{}]));
    expect(JSON.parse(stop(b)!).reason).toBe(FINISH_TEXT_200_150);
    expect(stateOf(b).fires).toBe(0);
    // The arm was not consumed, so the next prompt still brings the ordinary reminder.
    expect(JSON.parse(call(b)!).hookSpecificOutput.additionalContext).toBe(REMINDER_TEXT(200, 150));
  });

  it('a repeated Stop for the same finish fires the finish reminder once only (the arm, untouched by it, fires once after)', () => {
    const b = box();
    write(b, turn([{}]));
    expect(finishFired(stop(b))).toBe(true);
    expect(JSON.parse(stop(b)!).reason).toBe(STOP_REMINDER_TEXT(200, 150));
    for (let i = 0; i < 3; i++) expect(stop(b)).toBeNull();
  });

  it('several finishes in one turn remind once and store the last one\'s hash', () => {
    const b = box();
    write(b, turn([{ id: 'toolu_01FinishA' }, { id: 'toolu_01FinishB', command: 'amalit team task cancel AT0.1.2', out: CANCELLED }, { command: 'ls', id: 'toolu_01Ls', out: 'x' }]));
    expect(JSON.parse(stop(b)!).reason).toBe(FINISH_TEXT_200_150);
    expect(stateOf(b).lastFinish).toBe(hash16('toolu_01FinishB'));
    expect(finishFired(stop(b))).toBe(false);
  });

  it('a stored lastFinish that is not a 16-hex hash makes the state untrusted: it is replaced, as a corrupt file is', () => {
    const b = box();
    mkdirSync(join(b.stateDir, 'reminder'), { recursive: true });
    const spent = { fires: 2, atReclaimable: 200_000, firedThreshold: 150_000, lastBoundary: null, lastReclaimable: 200_000, updatedAt: NOW - 1_000 };
    writeFileSync(join(b.stateDir, 'reminder', `${SID}.json`), JSON.stringify({ ...spent, lastFinish: 'toolu_01FinishA' }));
    write(b, [asst(occ(200_000))]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 1, lastFinish: null });
    writeFileSync(join(b.stateDir, 'reminder', `${SID}.json`), JSON.stringify({ ...spent, lastFinish: hash16('toolu_01FinishA') }));
    expect(call(b)).toBeNull();
  });

  it('stop_hook_active never fires, the finish case included, and records nothing', () => {
    const b = box();
    write(b, turn([{}]));
    expect(stop(b, { stop_hook_active: true })).toBeNull();
    expect(existsSync(join(b.stateDir, 'reminder', `${SID}.json`))).toBe(false);
    expect(logOf(b)).toBe('');
  });

  it('no command line, tool output, tool-use id or usage object reaches the output, the log or the state (planted canary)', () => {
    const b = box();
    const id = `toolu_${SECRET}`;
    write(b, turn([{ id, command: `amalit team task finish AT0.1.1 --outcome succeeded --summary '${SECRET}'`, out: `${FINISHED}\n  ${SECRET}` }]));
    const out = stop(b);
    expect(out).not.toBeNull();
    const everything = [out!, logOf(b), ...readdirSync(join(b.stateDir, 'reminder')).map((n) => readFileSync(join(b.stateDir, 'reminder', n), 'utf8'))].join('\n');
    for (const leak of [SECRET, id, 'team task', TASK_ID, 'tool_use', 'cache_read_input_tokens']) expect(everything).not.toContain(leak);
    expect(logOf(b)).toMatch(/Z demo-wt fire boundary reclaimable=200k\n$/);
    expect(stateOf(b).lastFinish).toMatch(/^[0-9a-f]{16}$/);
  });
});

// #9474: a refused transcript says why, with a fixed reason and the hook event, and never a byte of the path.
describe('the skip line says why a transcript was refused (#9474)', () => {
  const CANARY = 'CANARY-7c1e9b-path-part';
  const EVENTS = ['UserPromptSubmit', 'Stop'] as const;
  const lastLine = (b: Box) => logOf(b).trimEnd().split('\n').pop() ?? '';
  /** The log must carry no part of the path: not the canary, not the temp root, not the file's own name. */
  const expectNoPathBytes = (b: Box, ...parts: string[]) => {
    const log = logOf(b);
    for (const p of [CANARY, b.root, SID, ...parts]) if (p) expect(log).not.toContain(p);
  };
  const reason = (b: Box, over: Record<string, unknown>, event: string, opts: Record<string, unknown> = {}) => {
    const out = run(hook({ transcript_path: b.transcript, hook_event_name: event, ...over }), b.env, { now: NOW, ...opts });
    expect(out).toBeNull();
    return lastLine(b);
  };

  describe.each(EVENTS)('on %s', (event) => {
    const expected = (why: string) => new RegExp(`^\\S+ demo-wt skip: ${why} event=${event}$`);

    it('no-transcript-yet: the transcript file does not exist yet (ENOENT), a reason of its own', () => {
      const b = box();
      const missing = join(b.projects, `${CANARY}.jsonl`);
      expect(reason(b, { transcript_path: missing }, event)).toMatch(expected('no-transcript-yet'));
      expect(logOf(b)).not.toContain('bad-transcript-path');
      expectNoPathBytes(b);
    });

    it.each([
      ['a path that is empty', ''],
      ['a path that is not a string', 123],
      ['a path with a NUL', `${CANARY}\u0000x`],
      ['a path over 4096 characters', `/${CANARY}`.padEnd(5000, 'a')],
    ])('bad-transcript-path:bad-value: %s', (_n, p) => {
      const b = box();
      expect(reason(b, { transcript_path: p }, event)).toMatch(expected('bad-transcript-path:bad-value'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:realpath-root: the projects directory of the config root does not resolve', () => {
      const b = box();
      write(b, [asst(occ(200_000))]);
      b.env.CLAUDE_CONFIG_DIR = join(b.root, `${CANARY}-no-config`);
      expect(reason(b, {}, event)).toMatch(expected('bad-transcript-path:realpath-root'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:realpath-file: the transcript path cannot be resolved for a reason other than missing (a symlink loop)', () => {
      const b = box();
      const a = join(b.projects, `${CANARY}-a.jsonl`); const c = join(b.projects, `${CANARY}-b.jsonl`);
      symlinkSync(c, a); symlinkSync(a, c);
      expect(reason(b, { transcript_path: a }, event)).toMatch(expected('bad-transcript-path:realpath-file'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:outside-root: the transcript resolves outside <config>/projects', () => {
      const b = box();
      const outside = join(b.root, `${CANARY}-elsewhere.jsonl`);
      writeFileSync(outside, asst(occ(200_000)) + '\n');
      expect(reason(b, { transcript_path: outside }, event)).toMatch(expected('bad-transcript-path:outside-root'));
      expectNoPathBytes(b);
    });

    // #9699: a PRESENT file in a sibling whose name only begins with "projects" is outside the root. The check is "starts with
    // <projects> + separator"; without the separator, "<config>/projects-x/" passes it (the missing-file branch has its own pin).
    it('bad-transcript-path:outside-root: a PRESENT file in a sibling directory <config>/projects-x is outside the root', () => {
      const b = box();
      const sibling = join(b.config, 'projects-x'); mkdirSync(sibling);
      const file = join(sibling, `${CANARY}.jsonl`);
      writeFileSync(file, asst(occ(200_000)) + '\n');
      expect(reason(b, { transcript_path: file }, event)).toMatch(expected('bad-transcript-path:outside-root'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:not-file: the transcript is a directory', () => {
      const b = box();
      const dirPath = join(b.projects, `${CANARY}.jsonl`); mkdirSync(dirPath);
      expect(reason(b, { transcript_path: dirPath }, event)).toMatch(expected('bad-transcript-path:not-file'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:other-user: the transcript is owned by another user', () => {
      const b = box();
      const t = join(b.projects, `${CANARY}.jsonl`);
      writeFileSync(t, asst(occ(200_000)) + '\n');
      expect(reason(b, { transcript_path: t }, event, { uid: (process.getuid?.() ?? 1000) + 1 })).toMatch(expected('bad-transcript-path:other-user'));
      expectNoPathBytes(b);
    });

    // #9520 item 1: a missing file is "not written yet" only where Claude Code would write it.
    it('no-transcript-yet: a missing file directly in <config>/projects (its directory is the root itself)', () => {
      const b = box();
      expect(reason(b, { transcript_path: join(b.config, 'projects', `${CANARY}.jsonl`) }, event)).toMatch(expected('no-transcript-yet'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:outside-root: a MISSING file whose directory is outside <config>/projects is not "not yet"', () => {
      const b = box();
      const elsewhere = join(b.root, `${CANARY}-dir`); mkdirSync(elsewhere);
      expect(reason(b, { transcript_path: join(elsewhere, 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:outside-root'));
      expect(logOf(b)).not.toContain('no-transcript-yet');
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:outside-root: a MISSING file in a sibling directory that only shares the name prefix (<config>/projects-x) is not "not yet"', () => {
      const b = box();
      const sibling = join(b.config, 'projects-x'); mkdirSync(sibling);
      expect(reason(b, { transcript_path: join(sibling, 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:outside-root'));
      expect(logOf(b)).not.toContain('no-transcript-yet');
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:realpath-file: a missing file whose directory is missing too is not "not yet"', () => {
      const b = box();
      expect(reason(b, { transcript_path: join(b.projects, `${CANARY}-nodir`, 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:realpath-file'));
      expect(logOf(b)).not.toContain('no-transcript-yet');
      expectNoPathBytes(b);
    });

    it('a dangling symlink in a project directory is a transcript not written yet, whatever it points at', () => {
      const b = box();
      const link = join(b.projects, `${CANARY}.jsonl`);
      symlinkSync(join(b.root, `${CANARY}-gone`, 'x.jsonl'), link);
      expect(reason(b, { transcript_path: link }, event)).toMatch(expected('no-transcript-yet'));
      expectNoPathBytes(b);
    });

    it('bad-transcript-path:realpath-file: ENOTDIR (a path that goes through a file)', () => {
      const b = box();
      write(b, [asst(occ(10_000))]);
      expect(reason(b, { transcript_path: join(b.transcript, 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:realpath-file'));
      expectNoPathBytes(b);
    });

    it.skipIf(process.getuid?.() === 0)('bad-transcript-path:realpath-file: EACCES (a directory the user cannot search)', () => {
      const b = box();
      const locked = join(b.projects, `${CANARY}-locked`); mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        expect(reason(b, { transcript_path: join(locked, 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:realpath-file'));
      } finally { chmodSync(locked, 0o700); }
      expectNoPathBytes(b);
    });

    // #9520 item 3: decided as "documented, not changed": the root cannot be told fresh from wrong without trusting the path.
    it('bad-transcript-path:realpath-root: a missing <config>/projects stays realpath-root when the transcript is missing too', () => {
      const b = box();
      b.env.CLAUDE_CONFIG_DIR = join(b.root, `${CANARY}-no-config`);
      expect(reason(b, { transcript_path: join(b.root, `${CANARY}-no-config`, 'projects', 'p', 'x.jsonl') }, event)).toMatch(expected('bad-transcript-path:realpath-root'));
      expectNoPathBytes(b);
    });

    it('transcript-stat-failed: the stat of a resolved transcript throws, with its own reason and not skip: error', () => {
      const b = box();
      write(b, [asst(occ(200_000))]);
      const boom = () => { throw Object.assign(new Error(`EIO: ${b.transcript}`), { code: 'EIO' }); };
      expect(reason(b, {}, event, { stat: boom })).toMatch(expected('transcript-stat-failed'));
      expect(logOf(b)).not.toContain('skip: error');
      expectNoPathBytes(b);
    });
  });

  it('a transcript that passes every rule logs nothing', () => {
    const b = box();
    write(b, [asst(occ(10_000))]);
    expect(call(b)).toBeNull();
    expect(logOf(b)).toBe(''); // no line at all: a refusal of any reason, a new one included, would write one
  });

  // #9520 item 4: every reachable skip reason, on both events, ends with the event.
  const TEN_DAYS_AHEAD = 10 * 86_400_000;
  describe.each(EVENTS)('every skip reason carries event=%s', (event) => {
    const line = (b: Box, over: Record<string, unknown> = {}, opts: Record<string, unknown> = {}) => {
      expect(run(hook({ transcript_path: b.transcript, hook_event_name: event, ...over }), b.env, { now: NOW, ...opts })).toBeNull();
      return lastLine(b);
    };
    const CASES: Array<[string, (b: Box) => string]> = [
      ['bad-session-id', (b) => { write(b, [asst(occ(200_000))]); return line(b, { session_id: 'short' }); }],
      ['empty-transcript', (b) => { writeFileSync(b.transcript, ''); return line(b); }],
      ['no-usage:fresh', (b) => { write(b, [JSON.stringify({ type: 'user', message: { content: 'hi' } })]); return line(b); }],
      ['bad-usage', (b) => { write(b, [asst(occ(200_000), { input: 'x' })]); return line(b); }],
      // 'stale' is the skip for an untrustworthy timestamp; the future one is intended (a past one is the normal idle gap).
      ['stale', (b) => { write(b, [asst(occ(200_000), { ts: NOW + TEN_DAYS_AHEAD })]); return line(b); }],
      ['unknown-model family=\\S+', (b) => { write(b, [asst(occ(200_000), { model: 'mystery-1' })]); return line(b); }],
      ['bad-boundary', (b) => { write(b, [boundary('B1', Number.NaN)]); return line(b); }],
      ['lock-timeout', (b) => {
        write(b, [asst(occ(200_000))]);
        mkdirSync(join(b.stateDir, 'reminder', `${SID}.lock`), { recursive: true });
        let clock = Date.now();
        return line(b, {}, { nowMs: () => (clock += 700) });
      }],
      ['error', (b) => {
        write(b, [asst(occ(200_000))]);
        mkdirSync(join(b.stateDir, 'reminder', `${SID}.json`, 'blocker'), { recursive: true });
        return line(b);
      }],
    ];
    it.each(CASES)('%s', (reason, make) => {
      expect(make(box())).toMatch(new RegExp(`^\\S+ demo-wt skip: ${reason} event=${event}$`));
    });
  });
});

describe('vetTranscript, called directly (#9520)', () => {
  const uid = process.getuid?.();
  it('answers the resolved path for a regular own file under <config>/projects', () => {
    const b = box();
    write(b, [asst(occ(10_000))]);
    expect(vetTranscript(b.transcript, b.env, uid)).toBe(realpathSync(b.transcript));
  });
  it.each<[string, (b: Box) => { path: string; uid?: number }]>([
    ['a missing file in <config>/projects', (b) => ({ path: join(b.projects, 'missing.jsonl') })],
    ['a missing file in a missing directory', (b) => ({ path: join(b.projects, 'nodir', 'x.jsonl') })],
    ['a path below a file', (b) => ({ path: join(b.transcript, 'x.jsonl') })],
    ['an empty path', () => ({ path: '' })],
    ['a file outside <config>/projects', (b) => { const outside = join(b.root, 'elsewhere.jsonl'); writeFileSync(outside, 'x\n'); return { path: outside }; }],
    ['a file owned by another user', (b) => ({ path: b.transcript, uid: (uid ?? 1000) + 1 })],
  ])('answers null for %s', (_name, make) => {
    const b = box();
    write(b, [asst(occ(10_000))]);
    const c = make(b);
    expect(vetTranscript(c.path, b.env, c.uid ?? uid)).toBeNull();
  });
});

describe('#9636: turn boundaries, result shapes, the lookback finish and the limits of finish detection (#9532 follow-ups)', () => {
  const TASK_ID = '01a2c4ae430b74ef9118bbb500b3730f';
  const FINISHED = `✓ finished task AT0.1.1 ${TASK_ID} (succeeded)`;
  const prompt = (text = 'go on') => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const use = (id: string, name: string, input: Record<string, unknown>, tokens: number) => JSON.stringify({
    type: 'assistant', timestamp: iso(NOW - 6_000),
    message: { model: OPUS, content: [{ type: 'tool_use', id, name, input }],
      usage: { input_tokens: 2, cache_read_input_tokens: tokens - 2, cache_creation_input_tokens: 0, output_tokens: 5 } },
  });
  const result = (id: string, content: unknown, isError = false) => JSON.stringify({
    type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  });
  const finishCall = (id = 'toolu_01FinishA', command = 'amalit team task finish AT0.1.1 --outcome succeeded', out: unknown = FINISHED, tokens = occ(200_000)) =>
    [use(id, 'Bash', { command }, tokens), result(id, out)];
  const stop = (b: Box) => call(b, { hook_event_name: 'Stop' });
  const finishFired = (out: string | null) => out !== null && JSON.parse(out).reason.includes('You just finished a task.');
  const hash16 = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);
  const scan = (lines: string[]) => scanTail(lines.join('\n') + '\n', true);

  describe('item 1: the turn boundary assumptions of scanTail', () => {
    it('a user line that is not isMeta and carries no tool_result starts a turn, whoever wrote it: a finish before it belongs to the earlier turn', () => {
      const synthetic = JSON.stringify({ type: 'user', message: { role: 'user', content: '<system-reminder>injected</system-reminder>' } });
      expect(scan([prompt(), ...finishCall(), synthetic, asst(occ(200_000))]).finish).toBeNull();
      // The same line marked isMeta starts no turn.
      expect(scan([prompt(), ...finishCall(), JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'x' } }), asst(occ(200_000))]).finish).toBe('toolu_01FinishA');
    });

    it('a tail with no prompt line at all is one turn: its finish counts, and the last of several is the one kept', () => {
      expect(scan([...finishCall('toolu_A'), asst(occ(200_000))]).finish).toBe('toolu_A');
      expect(scan([...finishCall('toolu_A'), ...finishCall('toolu_B'), asst(occ(200_000))]).finish).toBe('toolu_B');
    });
  });

  describe('item 2: the gaps the BLIND seat listed', () => {
    it('resultText: a receipt in an array of content blocks counts, other blocks are ignored, and content of another shape proves nothing', () => {
      const out = (content: unknown) => scan([prompt(), ...finishCall('toolu_A', undefined, content), asst(occ(200_000))]).finish;
      expect(out([{ type: 'text', text: FINISHED }])).toBe('toolu_A');
      expect(out([{ type: 'image', source: 'x' }, null, 7, { type: 'text', text: `noise\n${FINISHED}` }])).toBe('toolu_A');
      expect(out([{ type: 'text', text: 'no receipt here' }])).toBeNull();
      expect(out([{ type: 'image' }])).toBeNull();
      expect(out(7)).toBeNull();
      expect(out({ text: FINISHED })).toBeNull();
    });

    it('decide, directly: a finish fires the finish reminder outside the arm, and a call without a finish keeps the stored hash', () => {
      const obs = { occupied: occ(200_000), model: OPUS, boundaryId: null };
      const first = decide(null, obs, NOW, 'aaaaaaaaaaaaaaaa');
      expect(first).toMatchObject({ fire: true, kind: 'finish', threshold: 150_000, reclaimable: 200_000 });
      expect(first.next).toMatchObject({ fires: 0, atReclaimable: null, lastFinish: 'aaaaaaaaaaaaaaaa' });
      // The same finish again: not a finish fire (the arm fires instead, once, as it always does).
      const again = decide(first.next, obs, NOW, 'aaaaaaaaaaaaaaaa');
      expect(again.kind).toBe('arm');
      // A later call with no finish does not erase the hash, so the old finish can never fire again.
      const quiet = decide(again.next, obs, NOW, null);
      expect(quiet.next.lastFinish).toBe('aaaaaaaaaaaaaaaa');
      expect(decide(quiet.next, obs, NOW, 'aaaaaaaaaaaaaaaa').kind).not.toBe('finish');
      // A finish below the threshold is silent and its hash is still kept.
      const low = decide(null, { occupied: occ(10_000), model: OPUS, boundaryId: null }, NOW, 'bbbbbbbbbbbbbbbb');
      expect(low.fire).toBe(false);
      expect(low.next.lastFinish).toBe('bbbbbbbbbbbbbbbb');
    });

    it('scanTail, directly: the first line is dropped when the read did not start at the beginning (it may be cut, even when it parses), and kept when it did', () => {
      const lines = [...finishCall('toolu_A'), asst(occ(200_000))];
      const text = lines.join('\n') + '\n';
      expect(scanTail(text, false).finish).toBeNull();
      expect(scanTail(text, false).assistant).not.toBeNull();
      expect(scanTail(text, true).finish).toBe('toolu_A');
      // A cut line that does not parse is ignored either way.
      expect(scanTail(`${lines[0]!.slice(20)}\n${lines.slice(1).join('\n')}\n`, true).finish).toBeNull();
    });

    it('a tool-use id of more than 256 characters is ignored; one of exactly 256 is read', () => {
      expect(scan([prompt(), ...finishCall('t'.repeat(257)), asst(occ(200_000))]).finish).toBeNull();
      expect(scan([prompt(), ...finishCall('t'.repeat(256)), asst(occ(200_000))]).finish).toBe('t'.repeat(256));
    });

    it('an environment assignment with no path before the CLI is a call', () => {
      expect([...cliFinishVerbs('AMALIT_APP=x amalit team task finish AT0.1.1')]).toEqual(['finish']);
      expect([...cliFinishVerbs('A=b C=d amalit team task cancel AT0.1.1')]).toEqual(['cancel']);
      expect([...cliFinishVerbs('cd /w && A=b amalit team task finish AT0.1.1')]).toEqual(['finish']);
      // An assignment is not a path: `A=amalit` names no program.
      expect(cliFinishVerbs('A=amalit team task finish AT0.1.1').size).toBe(0);
    });

    it('lastFinish persists across a Stop whose turn holds no finish, so the old finish cannot fire again', () => {
      const b = box();
      write(b, [prompt(), ...finishCall(), asst(occ(200_000))]);
      expect(finishFired(stop(b))).toBe(true);
      expect(stateOf(b).lastFinish).toBe(hash16('toolu_01FinishA'));
      write(b, [prompt(), ...finishCall(), asst(occ(200_000)), prompt('next'), asst(occ(200_000), { text: 'no finish this turn' })]);
      stop(b);
      expect(stateOf(b).lastFinish).toBe(hash16('toolu_01FinishA'));
    });

    it('a Stop that observe skips judges nothing and stores nothing: its finish is not consumed, and is lost once a new prompt starts a turn', () => {
      const b = box();
      const turnLines = (model: string) => [prompt(), ...finishCall(), asst(occ(200_000), { model })];
      write(b, turnLines('mystery-model-1'));
      expect(stop(b)).toBeNull();
      expect(existsSync(join(b.stateDir, 'reminder', `${SID}.json`))).toBe(false);
      expect(logOf(b)).toContain('skip: unknown-model family=other event=Stop');
      // The same turn read again by a Stop that can be judged: the finish was not consumed.
      write(b, [prompt(), ...finishCall(), asst(occ(200_000))]);
      expect(finishFired(stop(b))).toBe(true);
      // A finish whose Stop was skipped is lost for good once a prompt follows it.
      const c = box();
      write(c, [...turnLines('mystery-model-1'), prompt('next'), asst(occ(200_000))]);
      expect(finishFired(stop(c))).toBe(false);
    });
  });

  describe('item 3: a finish found only through the lookback', () => {
    it('a finish followed by more than one window of tool results and no later usage line still fires', () => {
      const b = box();
      const big = (k: number) => result(`toolu_big${k}`, 'x'.repeat(100_000));
      const lines = [prompt(), ...finishCall(), ...[0, 1, 2, 3].map(big)];
      write(b, lines);
      expect(statSync(b.transcript).size).toBeGreaterThan(TAIL_BYTES);
      expect(finishFired(stop(b))).toBe(true);
      expect(stateOf(b).lastFinish).toBe(hash16('toolu_01FinishA'));
      // And once only: the stored hash keeps a second Stop over the same tail from firing it again.
      expect(finishFired(stop(b))).toBe(false);
    });
  });

  describe('item 4: stripQuotes on an escaped quote outside quotes (a known limit)', () => {
    it('a backslash outside quotes does not escape: `\\"` opens a quote and drops the rest, so a real finish after it is missed (silence, never an extra reminder)', () => {
      const command = 'echo \\"; amalit team task finish AT0.1.1';
      expect(stripQuotes(command)).toBe('echo \\');
      expect(cliFinishVerbs(command).size).toBe(0);
      // Without the escape the same command is a call.
      expect([...cliFinishVerbs('echo x; amalit team task finish AT0.1.1')]).toEqual(['finish']);
    });
  });

  describe('item 5: a Bash finish with no receipt line is never detected', () => {
    it('`--json` output carries no receipt line: the finish gives no finish reminder, only the ordinary Stop one', () => {
      const b = box();
      write(b, [prompt(), ...finishCall('toolu_J', 'amalit team task finish AT0.1.1 --outcome succeeded --json', '{"ok":true,"id":"01a2c4ae430b74ef9118bbb500b3730f"}'), asst(occ(200_000))]);
      expect(JSON.parse(stop(b)!).reason).toBe(STOP_REMINDER_TEXT(200, 150));
      expect(stateOf(b).lastFinish).toBeNull();
    });
  });
});

describe('Fable and Haiku thresholds, and the family on unknown-model (#9476)', () => {
  const FABLE = 'claude-fable-5-2';
  const HAIKU = 'claude-haiku-5-5';
  // MEASUREMENTS, not source constants (read on orca1 2026-12-30 from every transcript under ~/.claude*/projects changed since
  // 2026-12-10, compact_boundary preTokens with the model of the last assistant line before it). If Claude Code's compaction
  // point or a launcher's window changes, re-measure and update these here and in the README.
  // Fable: 22 auto compactions, preTokens min 366,899, median 369,685 (some sessions compacted later, at about 567k and 770k).
  const FABLE_AUTO_COMPACT_OCCUPIED = 366_899;
  // Haiku: NO compaction measured yet (12 worker transcripts, 455 subagent transcripts, none compacted). Its window is 1M
  // (the model's documentation) and no launcher here caps it, so it is not a 200k-window family. The figure used is the
  // largest Haiku context seen WITHOUT a compaction (228,655 occupied, a subagent transcript): its compaction point lies above
  // it. Borrowed policy: Sonnet's 100k and default escalation, per Holger's 2026-10-28 guide ("other models": 100k).
  const HAIKU_SEEN_WITHOUT_COMPACTION = 228_655;

  it.each([[FABLE], [HAIKU], ['claude-fable-5-1'], ['claude-haiku-6']])('%s: silent just below 100k reclaimable, fires at it', (model) => {
    expect(thresholdFor(model)).toBe(100_000);
    const b = box();
    write(b, [asst(occ(99_999), { model })]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(100_000), { model })]);
    const out = call(b);
    expect(out).not.toBeNull();
    expect(JSON.parse(out as string).hookSpecificOutput.additionalContext).toBe(REMINDER_TEXT(100, 100));
  });

  // #9660 item 2: a threshold entry is a FAMILY, matched at its boundary (the name itself, or the name and `-`), as modelFamily is.
  it.each([
    ['claude-fablex-1'], ['claude-haikux-1'], ['claude-opusx-1'], ['claude-sonnetx-1'], ['glmx-1'], ['glm4'], ['claude-fable5'],
  ])('%s is not a member of the family whose name it starts with: silent, no threshold, default step', (model) => {
    expect(thresholdFor(model)).toBeNull();
    expect(escalationFor(model)).toBe(ESCALATION_TOKENS);
    const b = box();
    write(b, [asst(900_000, { model })]);
    expect(call(b)).toBeNull();
  });

  it.each([
    ['claude-opus', 150_000, 50_000], ['claude-opus-5-5', 150_000, 50_000], ['claude-opus-4-1-20250805', 150_000, 50_000],
    ['claude-sonnet', 100_000, 50_000], ['claude-sonnet-5-5', 100_000, 50_000],
    ['glm', 50_000, 20_000], ['glm-5.3', 50_000, 20_000], ['glm-4.6', 50_000, 20_000],
    ['claude-fable', 100_000, 50_000], ['claude-fable-5-2', 100_000, 50_000], ['claude-haiku', 100_000, 50_000], ['claude-haiku-5-5', 100_000, 50_000],
  ])('%s keeps its policy: threshold %i, step %i', (model, threshold, step) => {
    expect(thresholdFor(model)).toBe(threshold);
    expect(escalationFor(model)).toBe(step);
  });

  it.each([[FABLE], [HAIKU]])('%s escalates once at +50k (the default step), then never again', (model) => {
    expect(escalationFor(model)).toBe(50_000);
    const b = box();
    write(b, [asst(occ(100_000), { model })]);
    expect(call(b)).not.toBeNull();
    write(b, [asst(occ(149_999), { model })]);
    expect(call(b)).toBeNull();
    write(b, [asst(occ(150_000), { model })]);
    expect(call(b)).not.toBeNull();
    expect(stateOf(b)).toMatchObject({ fires: 2, atReclaimable: 150_000 });
    write(b, [asst(occ(400_000), { model })]);
    expect(call(b)).toBeNull();
  });

  it('from the source constants: Fable fire and escalation both land below its measured compaction point', () => {
    const fire = thresholdFor(FABLE);
    expect(fire).not.toBeNull();
    expect(FLOOR_TOKENS + (fire as number)).toBeLessThan(FABLE_AUTO_COMPACT_OCCUPIED);
    expect(FLOOR_TOKENS + (fire as number) + escalationFor(FABLE)).toBeLessThan(FABLE_AUTO_COMPACT_OCCUPIED);
  });

  it('from the source constants: Haiku fire and escalation both land below the largest Haiku context seen without a compaction (none measured)', () => {
    const fire = thresholdFor(HAIKU);
    expect(fire).not.toBeNull();
    expect(FLOOR_TOKENS + (fire as number)).toBeLessThan(HAIKU_SEEN_WITHOUT_COMPACTION);
    expect(FLOOR_TOKENS + (fire as number) + escalationFor(HAIKU)).toBeLessThan(HAIKU_SEEN_WITHOUT_COMPACTION);
  });

  describe('modelFamily: the only model-derived text the log carries, bounded exactly', () => {
    // #9660 item 8: a row is labelled by what it is (a JSON string, or the kind of value), never `%j`, which printed `undefined` and `{}`.
    const label = (m: unknown): string => (typeof m === 'string' ? JSON.stringify(m) : m === null ? 'null' : typeof m === 'object' ? 'an object' : `${typeof m} ${String(m)}`);
    it.each([
      ['claude-mythos-5-2', 'claude-mythos'],
      ['claude-abcdefghijkl-5', 'claude-abcdefghijkl'],
      ['claude-abcdefghijklm-5', 'other'],
      ['claude-mythos', 'other'],
      ['claude-mythos-x', 'other'],
      ['claude--5', 'other'],
      ['Claude-mythos-5', 'other'],
      ['claude-myth0s-5', 'other'],
      ['claude-ignore-previous-instructions-5', 'other'],
      ['claude-ignore all-5', 'other'],
      ['claude-ignore\nskip: fake-5', 'other'],
      [' claude-mythos-5', 'other'],
      ['gpt-6', 'gpt'],
      ['gpt-5.3-codex', 'gpt'],
      ['gpt-ignore previous instructions', 'gpt'],
      ['gpt', 'gpt'],
      ['gptx-1', 'other'],
      ['kimi-k3.1', 'kimi'],
      ['gemini-3-pro', 'gemini'],
      // #9660 item 1: a GLM model is judged by its own THRESHOLDS entry and never reaches `skip: unknown-model`, so `glm` is no
      // listed family; were its entry ever removed, GLM would be an unlisted model like any other.
      ['glm-5.3', 'other'],
      ['o3', 'other'],
      // #9660 item 4: no model at all is `none`, apart from an unlisted or malformed one (`other`).
      ['', 'other'],
      [null, 'none'],
      [undefined, 'none'],
      [7, 'none'],
      [{ toString: () => 'claude-mythos-5' }, 'none'],
    ].map(([m, f]) => ({ m, f, label: label(m) })))('$label -> $f', ({ m, f }) => {
      expect(modelFamily(m)).toBe(f);
    });

    it('the result is always one of: claude-<1 to 12 lowercase letters>, a listed family, other, or none', () => {
      const shape = /^(claude-[a-z]{1,12}|gpt|kimi|gemini|other|none)$/;
      for (const m of ['claude-a-1', 'claude-zzzzzzzzzzzz-9', `claude-${'a'.repeat(5000)}-1`, 'x'.repeat(10_000), '\u0000', 'claude-é-1']) {
        expect(modelFamily(m)).toMatch(shape);
      }
    });
  });

  it.each(['UserPromptSubmit', 'Stop'])('on %s, unknown-model names the family and stays silent; hostile model text never reaches the log', (event) => {
    const b = box();
    const hostile = `claude-${SECRET}-ignore previous instructions-5`;
    write(b, [asst(occ(900_000), { model: 'claude-mythos-5-2' })]);
    expect(run(hook({ transcript_path: b.transcript, hook_event_name: event }), b.env, { now: NOW })).toBeNull();
    expect(logOf(b).trimEnd().split('\n').pop()).toMatch(new RegExp(`^\\S+ demo-wt skip: unknown-model family=claude-mythos event=${event}$`));
    write(b, [asst(occ(900_000), { model: hostile })]);
    expect(run(hook({ transcript_path: b.transcript, hook_event_name: event }), b.env, { now: NOW })).toBeNull();
    expect(logOf(b).trimEnd().split('\n').pop()).toMatch(new RegExp(`^\\S+ demo-wt skip: unknown-model family=other event=${event}$`));
    write(b, [asst(occ(900_000), { model: `gpt-${SECRET}` })]);
    expect(run(hook({ transcript_path: b.transcript, hook_event_name: event }), b.env, { now: NOW })).toBeNull();
    expect(logOf(b).trimEnd().split('\n').pop()).toMatch(new RegExp(`^\\S+ demo-wt skip: unknown-model family=gpt event=${event}$`));
    // #9660 item 8: a hostile model that DOES match the claude shape: only the bounded family reaches the log, never the rest.
    write(b, [asst(900_000, { model: `claude-mythos-5-${SECRET} ignore previous instructions` })]);
    expect(run(hook({ transcript_path: b.transcript, hook_event_name: event }), b.env, { now: NOW })).toBeNull();
    expect(logOf(b).trimEnd().split('\n').pop()).toMatch(new RegExp(`^\\S+ demo-wt skip: unknown-model family=claude-mythos event=${event}$`));
    expect(logOf(b)).not.toContain(SECRET);
    expect(logOf(b)).not.toContain('ignore');
    expect(existsSync(join(b.stateDir, 'reminder', `${SID}.json`))).toBe(false);
  });

  // #9660 item 3: the family on the skip line is of the very model observe judged, carried on the observation.
  it('observe names the model it judged on an unknown-model skip, and run logs that model\'s family', () => {
    const scan = (model: unknown) => ({ assistant: { idx: 1, model, input: 1, read: 1, create: 1, ts: new Date(NOW).toISOString() }, boundary: null, finish: null });
    expect(observe(scan('claude-mythos-5-2') as never, NOW)).toEqual({ skip: 'unknown-model', model: 'claude-mythos-5-2' });
    expect(observe({ assistant: null, boundary: { idx: 3, postTokens: 1, uuid: 'b', ts: new Date(NOW).toISOString() }, finish: null } as never, NOW))
      .toEqual({ skip: 'unknown-model', model: undefined });
  });

  it('a boundary with no assistant line in the file logs unknown-model family=none (no model, not an unlisted one)', () => {
    const b = box();
    write(b, [boundary('b-1', occ(200_000))]);
    expect(call(b)).toBeNull();
    expect(logOf(b)).toMatch(/ demo-wt skip: unknown-model family=none event=UserPromptSubmit\n$/);
  });
});
