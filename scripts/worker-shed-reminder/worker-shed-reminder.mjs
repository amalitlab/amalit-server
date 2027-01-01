#!/usr/bin/env node
/**
 * worker-shed-reminder — a UserPromptSubmit (and Stop) hook that REMINDS a Claude worker to run the shed procedure when its
 * context has grown large (#2163 part 2, source build only).
 *
 * It reminds and nothing else. It sends no terminal input, writes no handoff, stops no process, ends or rebinds no
 * session, touches no settings, and never fires on PostToolUse or PreCompact. The output is exactly one fixed JSON
 * object (hookSpecificOutput.additionalContext) on stdout, or nothing. Any failure at all is silence with exit 0, so a
 * broken reminder can never delay or alter a user prompt or the managed (Orca) hooks.
 *
 * Contract (issue #2163: amended attach 6319545474, escalation 6319741727, A0 6325900381, stamp 6326118406):
 *  - Estimate: the latest request's context, input + cache_read + cache_creation tokens of the last assistant line in
 *    the transcript tail. If a compact_boundary line is NEWER than that line, the estimate is the boundary's
 *    `postTokens` instead (an older assistant usage is never used after a newer boundary). Both are OCCUPIED
 *    context; reclaimable = max(0, occupied - FLOOR_TOKENS), then compared with the model's policy threshold.
 *  - Policy: each model family in THRESHOLDS (claude-opus, claude-sonnet, glm, claude-fable, claude-haiku), matched at the family
 *    boundary, has a reclaimable threshold; any other model is silent, and its skip line names its family (below). THRESHOLDS is the
 *    one place the figures are written: its comment gives the source of each, and a test pins the table (#9660), so this header
 *    repeats none. The model is the last assistant line's; a model change does not erase the arm's fire count.
 *  - One arm: the threshold fire, then ONE escalation at +escalationFor(model) reclaimable (the entry's own step, else
 *    ESCALATION_TOKENS), never a third. An arm resets
 *    on a new session_id (a /clear or a shed relaunch), on a compaction boundary NOT YET CONSUMED (identity kept in
 *    the same serialized state, so a boundary resets exactly once), and on a genuine drop of HYSTERESIS_TOKENS below
 *    the threshold. No worktree-wide cooldown.
 *  - Timestamp: the source line's timestamp must parse and not be in the future. Its AGE does not matter: occupied context
 *    does not shrink while a worker idles, and the first prompt after a task always follows an idle gap.
 *  - Events: UserPromptSubmit adds `additionalContext`; Stop (EVERY end of turn, not only a task boundary: the text asks
 *    the worker to judge) returns `decision: block` with the reminder, which continues the turn once; once per fire of the
 *    shared arm (so ordinary reminders at most twice per arm), and never when `stop_hook_active` is set.
 *  - Task finish (#9478, Stop only): a Stop whose turn (every line after the last user-prompt line; tool results are not
 *    prompt lines) holds a SUCCESSFUL task finish or cancel fires the finish reminder once per finish when reclaimable
 *    is at or above the threshold. Successful: a Bash call running `amalit` (or the CLI's former name) with `team task finish|cancel`
 *    as a command (not inside quotes) whose result is not an error AND carries the CLI's own receipt line; or the MCP
 *    `amalit_task_finish|cancel` tool (or its name before the #4534 rename) whose result is not an error. Per QAPH (a) it is outside
 *    the arm: `fires` is untouched, so it fires after both arm fires too; when an arm fire is due on the same Stop, one
 *    message is sent, the finish text, and the arm stays as it was. The state keeps only a hash of the finish's
 *    tool-use id (the last one, if the turn holds several), never the id.
 *  - Untrusted input: session_id must match ^[A-Za-z0-9-]{8,64}$; transcript_path must resolve (realpath) to a regular
 *    file owned by this user under <CLAUDE_CONFIG_DIR or ~/.claude>/projects; the last TAIL_BYTES are read, and further back (windows of TAIL_BYTES, up to
 *    LOOKBACK_MAX_BYTES in all, and only while LOOKBACK_BUDGET_MS lasts) only when they hold no assistant usage line; the
 *    emitted text, the log and the state never carry transcript text, tool output, usage objects or credentials. ONE
 *    exception (#9476): the `unknown-model` skip line carries `family=<modelFamily(model)>`, which is derived from the
 *    model string but bounded to `claude-<1 to 12 lowercase letters>` (only when the model matches CLAUDE_FAMILY), a fixed
 *    name from OTHER_FAMILIES, `none` (no model) or `other`; no other byte of the model string reaches the log.
 *  - One mkdir lock per session serializes BOTH fires and the boundary reset; state is written (atomically) BEFORE
 *    anything is printed, so a crash can cause at most one missed reminder, never a double fire.
 *
 * Limits (observed, not assumed: A0 on Claude Code 2.1.306, print mode): interactive TUI parity, automatic
 * compaction parity and Codex are not established; Codex is unsupported here.
 */
import { createHash } from 'node:crypto';
import {
  closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync,
  statSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

/** Context occupied by a fresh worker before any work (measured 65.8k-68.4k across four own transcripts). */
export const FLOOR_TOKENS = 67_000;
/**
 * [model prefix, reclaimable threshold, optional escalation step]. The source of each number:
 *  - claude-opus 150k, claude-sonnet 100k: the values the hook shipped with (#2163); Holger's 2026-10-28 guide in the shed
 *    task (base-agent-system:tasks:reset-my-context) gives about 300k for Opus and 100k for "Sonnet, GLM and other models".
 *  - claude-fable 100k and claude-haiku 100k (#9476): that guide's "other models" figure; a higher number needs Holger's word.
 *    Both run a 1M window, uncapped by any launcher here. Fable's compaction point is measured: 22 auto compactions on orca1
 *    (2026-12-10 to 2026-12-28), preTokens min 366,899, median 369,685; fire at 167k and escalate at 217k occupied, both far
 *    below it. Haiku's is not measured: none of its 467 transcripts there compacted; the largest Haiku context seen without
 *    a compaction is 228,655, above the 217k escalation. Both use the default escalation step (ESCALATION_TOKENS).
 *  - glm 50k, escalating after 20k: measured, as follows. GLM sessions are capped at a 200k window
 * (claude-glm: CLAUDE_CODE_MAX_CONTEXT_TOKENS) and Claude Code auto-compacts them at about 167k occupied (92 auto
 * compactions measured 2026-11-19: preTokens min 165k, median 167k). 67k floor + 100k reclaimable is that same 167k, so
 * a 100k GLM threshold could never fire before the compaction shed the worker mid-task (incident
 * hrn:node:hadronmemory.com:hadron-dev-team-hugo:incidents:2026-11-19-glm-shed-reminder-never-fires). GLM therefore fires
 * at 50k reclaimable (117k occupied, about 50k of runway) and escalates after 20k more (137k occupied).
 */
export const THRESHOLDS = [
  ['claude-opus', 150_000], ['claude-sonnet', 100_000], ['glm', 50_000, 20_000], ['claude-fable', 100_000], ['claude-haiku', 100_000],
];
export const ESCALATION_TOKENS = 50_000;
export const HYSTERESIS_TOKENS = 30_000;
export const MAX_FIRES = 2;
export const FUTURE_SKEW_MS = 60_000;
export const TAIL_BYTES = 256 * 1024;
/** Most bytes read in all when the last window holds no usage line (a tail full of large tool results or a paste). */
export const LOOKBACK_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Time the look-back may take, checked before each earlier window (the watchdog is a timer and `run` is synchronous, so it
 * cannot interrupt a read). Leaves room for the lock (LOCK_WAIT_MS) inside the 2.5 s watchdog.
 */
export const LOOKBACK_BUDGET_MS = 700;
export const STDIN_MAX_BYTES = 64 * 1024;
export const STATE_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const STATE_MAX_FILES = 100;
export const LOG_MAX_BYTES = 256 * 1024;
export const LOCK_WAIT_MS = 1_500;
export const LOCK_STALE_MS = 10_000;
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const STATE_FILE = /^[A-Za-z0-9-]{8,64}\.json$/;

export const STOP_REMINDER_TEXT = (reclaimableK, thresholdK) =>
  `Context reclaimable is about ${reclaimableK}k (approximate; policy ${thresholdK}k for your model). Your turn just ended. ` +
  'If you are at a completed-task boundary, run the shed procedure now (task base-agent-system:tasks:reset-my-context, skill hadron-reset-context); if an ' +
  'irreversible operation is still open, finish or record it first. If you are mid-task or waiting for an answer, end ' +
  'your turn again: this reminder continues your turn once and never blocks the next stop.';

/**
 * #9478: the reminder at a task finish. It does not assert a boundary: the worker may still hold another started task
 * (the parent of the one it finished, say), which the hook cannot see. One command; the lifecycle manager only when the
 * reset refuses (since amalit-cli#4142 a worker no host launched resets through its own idle terminal).
 */
export const FINISH_REMINDER_TEXT = (reclaimableK, thresholdK) =>
  `Context reclaimable is about ${reclaimableK}k (approximate; policy ${thresholdK}k for your model). You just finished a task. ` +
  'If you have no other task in progress, run the shed procedure now (task base-agent-system:tasks:reset-my-context, skill hadron-reset-context), ' +
  'which ends with `amalit team session reset-context`; if an irreversible operation is still open, finish or record it first. ' +
  'If the reset refuses, follow its reason; if it cannot reset this terminal, ask the lifecycle manager.';

export const REMINDER_TEXT = (reclaimableK, thresholdK) =>
  `Context reclaimable is about ${reclaimableK}k (approximate; policy ${thresholdK}k for your model). At your next completed-task ` +
  'boundary, run the shed procedure (task base-agent-system:tasks:reset-my-context, skill hadron-reset-context). Do not interrupt an irreversible operation; ' +
  'finish or record it first. This is a reminder: nothing is stopped for you.';

/**
 * #9660: the THRESHOLDS entry of a model, matched at the family boundary: the model is the entry's name, or starts with the name and
 * `-` (so `claude-fablex-1` is no Fable, as `modelFamily` already reads it). Every real model name of the five families has that
 * shape; a name that does not is silent.
 */
function entryFor(model) {
  if (typeof model !== 'string') return null;
  for (const entry of THRESHOLDS) if (model === entry[0] || model.startsWith(`${entry[0]}-`)) return entry;
  return null;
}

export function thresholdFor(model) {
  const entry = entryFor(model);
  return entry === null ? null : entry[1];
}

/** The model shape whose family may be logged as itself: `claude-` plus 1 to 12 lowercase letters, then `-` and a digit. */
const CLAUDE_FAMILY = /^(claude-[a-z]{1,12})-[0-9]/;
/** Other families the hook names by a fixed value: the model is the name itself or starts with the name and `-`. */
export const OTHER_FAMILIES = ['gpt', 'kimi', 'gemini'];

/**
 * The family logged on `skip: unknown-model` (#9476), so the next unknown model is visible. The only model-derived text the
 * log carries, bounded exactly: `claude-<1 to 12 lowercase letters>` when the model matches CLAUDE_FAMILY, a fixed name
 * from OTHER_FAMILIES, `none` for a missing or non-string model (#9660: no model at all, apart from an unlisted one), otherwise
 * `other`. `glm` is not listed: a GLM model has a THRESHOLDS entry of its own, so it never reaches `skip: unknown-model`.
 */
export function modelFamily(model) {
  if (typeof model !== 'string') return 'none';
  const m = model.match(CLAUDE_FAMILY);
  if (m) return m[1];
  for (const f of OTHER_FAMILIES) if (model === f || model.startsWith(`${f}-`)) return f;
  return 'other';
}

/** Reclaimable growth after the first fire that earns the one escalation; the default unless the model's entry names one. */
export function escalationFor(model) {
  const step = entryFor(model)?.[2];
  return isCount(step) && step > 0 ? step : ESCALATION_TOKENS;
}

/** Tool-use ids longer than this are not ids Claude Code writes; such a call is ignored. */
const TOOL_USE_ID_MAX = 256;
const HASH16 = /^[0-9a-f]{16}$/;
/** An MCP task finish or cancel, under the current name or its name before the #4534 rename, on any server key. */
const MCP_FINISH_TOOL = /^mcp__[A-Za-z0-9_-]+__(?:amalit|hadron)_task_(?:finish|cancel)$/;
/**
 * The CLI run as a command, not as an argument: at the start of the command or after a separator, after optional
 * VAR=value assignments and a path. Quoted text is removed first, so a chat message that quotes the command is no call.
 * A value or path never crosses a separator (`[^\s;&|()]`, not `\S`): with `\S*` every separator rescanned the rest of
 * the command, so 100k separators took about 8 s, synchronously, past the watchdog (#9532 BLIND F1). Now each attempt
 * stops at the next separator, so the scan is linear. Only spaces and tabs follow a separator or an assignment: a newline is a
 * separator itself, and with `\s` a run of newlines was rescanned from each one (#9532 SECURITY F2, BLIND delta F1).
 */
const CLI_FINISH = /(?:^|[;&|(\n])[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()]*[ \t]+)*(?:[^\s;&|()]*\/)?(?:amalit|hadron)\s+team\s+task\s+(finish|cancel)(?=\s|$)/g;
const RECEIPT_VERB = { finish: 'finished', cancel: 'cancelled' };

/** A command longer than this is not judged (a real finish command is one short line); that only misses a reminder. */
export const COMMAND_MAX = 16_384;

/**
 * The command with quoted text removed, in ONE pass (#9532 SECURITY F1): each quoted run becomes `''`, and an
 * unterminated quote drops the rest. The regex this replaces rescanned from every unterminated `"`, so `"\` repeated
 * took about 2.6 s at 100k, synchronously, past the watchdog.
 */
export function stripQuotes(command) {
  let out = '';
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (c !== '"' && c !== "'") { out += c; i++; continue; }
    let j = i + 1;
    if (c === "'") { while (j < command.length && command[j] !== "'") j++; } else {
      while (j < command.length && command[j] !== '"') j += command[j] === '\\' ? 2 : 1;
    }
    if (j >= command.length) return out;
    out += "''";
    i = j + 1;
  }
  return out;
}

/** The verbs (finish, cancel) a Bash command runs the CLI with, or an empty set. */
export function cliFinishVerbs(command) {
  const verbs = new Set();
  if (typeof command !== 'string' || command.length > COMMAND_MAX) return verbs;
  const unquoted = stripQuotes(command);
  for (const m of unquoted.matchAll(CLI_FINISH)) verbs.add(m[1]);
  return verbs;
}

const resultText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : '')).join('\n');
};

/**
 * Whether a tool result proves the finish or cancel succeeded. MCP: the result is not an error. Bash: not an error AND
 * the CLI's own receipt line for one of the verbs the command ran (`✓ finished task <handle> <id> (<outcome>)`,
 * `✓ cancelled task <handle> <id> (CANCELLED)`): a shell's exit status is its last command's, so `… | head -1` reports a
 * refused finish as success, and only the receipt proves it.
 */
function finishSucceeded(use, result) {
  if (!result || typeof result !== 'object' || result.is_error === true) return false;
  if (use.mcp) return true;
  const text = resultText(result.content);
  for (const v of use.verbs) {
    if (new RegExp(`^\u2713 ${RECEIPT_VERB[v]} task (?:\\S+ )?[0-9a-f]{32} \\(`, 'm').test(text)) return true;
  }
  return false;
}

const isCount = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && Number.isInteger(n);
const sha8 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16);

/**
 * Read the last assistant usage and the last compact boundary out of a transcript TAIL. A first, possibly cut, line is
 * dropped when the read did not start at the file's beginning; unparseable lines are ignored. "Newer" is file order.
 *
 * #9478: also the tool-use id of the LAST successful task finish or cancel in the turn that just ended, or null. The turn
 * is every line after the last user-prompt line: a `user` line that is not `isMeta` and carries no `tool_result` block
 * (tool results are `user` lines too, and start no turn). With no prompt line in the tail, the whole tail is the turn;
 * the stored hash of the last finish keeps an older one from firing twice. The id never leaves this process unhashed.
 */
export function scanTail(text, startedAtBeginning) {
  const lines = text.split('\n');
  if (!startedAtBeginning) lines.shift();
  let assistant = null;
  let boundary = null;
  let promptIdx = -1;
  const uses = [];
  const results = new Map();
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || raw.length > 2_000_000) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'assistant' && o.message && typeof o.message === 'object') {
      const u = o.message.usage;
      if (u && typeof u === 'object') {
        assistant = { idx: i, ts: o.timestamp, model: o.message.model, input: u.input_tokens, read: u.cache_read_input_tokens, create: u.cache_creation_input_tokens };
      }
      const blocks = Array.isArray(o.message.content) ? o.message.content : [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object' || b.type !== 'tool_use' || typeof b.id !== 'string' || !b.id || b.id.length > TOOL_USE_ID_MAX) continue;
        if (typeof b.name === 'string' && MCP_FINISH_TOOL.test(b.name)) uses.push({ idx: i, id: b.id, mcp: true, verbs: null });
        else if (b.name === 'Bash' && b.input && typeof b.input === 'object') {
          const verbs = cliFinishVerbs(b.input.command);
          if (verbs.size > 0) uses.push({ idx: i, id: b.id, mcp: false, verbs });
        }
      }
    } else if (o.type === 'user' && o.message && typeof o.message === 'object') {
      const c = o.message.content;
      let carriesResult = false;
      if (Array.isArray(c)) {
        for (const b of c) {
          if (!b || typeof b !== 'object' || b.type !== 'tool_result') continue;
          carriesResult = true;
          if (typeof b.tool_use_id === 'string') results.set(b.tool_use_id, b);
        }
      }
      if (!carriesResult && o.isMeta !== true) promptIdx = i;
    } else if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const m = o.compactMetadata;
      boundary = { idx: i, ts: o.timestamp, uuid: o.uuid, postTokens: m && typeof m === 'object' ? m.postTokens : undefined };
    }
  }
  let finish = null;
  for (const use of uses) if (use.idx > promptIdx && finishSucceeded(use, results.get(use.id))) finish = use.id;
  return { assistant, boundary, finish };
}

/** The occupied-context observation this prompt should be judged on, or a silent reason. */
export function observe({ assistant, boundary }, now, startedAtBeginning = true) {
  const fresh = (ts) => {
    const t = typeof ts === 'string' ? Date.parse(ts) : NaN;
    // Age does not matter: occupied context does not shrink while a worker idles, and the first prompt after a task
    // always arrives after an idle gap. Only an unparseable or future timestamp is untrustworthy.
    return Number.isFinite(t) && t - now <= FUTURE_SKEW_MS;
  };
  const boundaryNewer = boundary && (!assistant || boundary.idx > assistant.idx);
  if (boundaryNewer) {
    if (!isCount(boundary.postTokens) || typeof boundary.uuid !== 'string' || !boundary.uuid || !fresh(boundary.ts)) return { skip: 'bad-boundary' };
    // With no assistant line in the read and the file's start not reached, the model is not known yet: that is a miss.
    if (!assistant && !startedAtBeginning) return { skip: 'no-usage:tail' };
    // The model comes from the last assistant line seen; with none in the file the policy is unknown, so silent.
    if (!assistant || thresholdFor(assistant.model) === null) return { skip: 'unknown-model', model: assistant?.model };
    return { occupied: boundary.postTokens, model: assistant.model, boundaryId: boundary.uuid };
  }
  // A fresh session before its first reply (the read reached the file's start) is expected; a tail that is not is a miss.
  if (!assistant) return { skip: startedAtBeginning ? 'no-usage:fresh' : 'no-usage:tail' };
  if (![assistant.input, assistant.read, assistant.create].every(isCount)) return { skip: 'bad-usage' };
  if (!fresh(assistant.ts)) return { skip: 'stale' };
  if (thresholdFor(assistant.model) === null) return { skip: 'unknown-model', model: assistant.model };
  return { occupied: assistant.input + assistant.read + assistant.create, model: assistant.model, boundaryId: null };
}

/**
 * Pure decision. `state` is the persisted arm (or null); returns the next state, whether to fire and which reminder
 * (`kind`: 'arm' for the threshold or escalation fire, 'finish' for a task finish). A boundary resets the arm once: its
 * identity is stored, so a later prompt that still sees the same boundary cannot reset again.
 *
 * #9478, QAPH (a): `finish` is the hash of the turn's last successful task finish (Stop only; else null). A finish not
 * seen before, at or above the threshold, fires the finish reminder OUTSIDE the arm: `fires` and `atReclaimable` stay
 * as they were, so it fires after both arm fires too, and when an arm fire is due on the same Stop the one message sent
 * is the finish text. The hash is stored whether it fires or not, so the same finish never fires twice.
 */
export function decide(state, obs, now, finish = null) {
  const threshold = thresholdFor(obs.model);
  const reclaimable = Math.max(0, obs.occupied - FLOOR_TOKENS);
  const next = { fires: 0, atReclaimable: null, firedThreshold: null, lastBoundary: null, lastFinish: null, lastReclaimable: reclaimable, updatedAt: now, ...(state ?? {}) };
  if (obs.boundaryId && obs.boundaryId !== next.lastBoundary) {
    next.fires = 0;
    next.atReclaimable = null;
    next.firedThreshold = null;
    next.lastBoundary = obs.boundaryId;
  }
  // A model change must not erase the arm: the drop is judged against the threshold the arm FIRED under.
  const armThreshold = isCount(next.firedThreshold) ? next.firedThreshold : threshold;
  if (next.fires > 0 && reclaimable < armThreshold - HYSTERESIS_TOKENS) {
    next.fires = 0;
    next.atReclaimable = null;
    next.firedThreshold = null;
  }
  let fire = false;
  let kind = null;
  const newFinish = typeof finish === 'string' && finish !== next.lastFinish;
  if (typeof finish === 'string') next.lastFinish = finish;
  if (newFinish && reclaimable >= threshold) {
    fire = true; kind = 'finish';
  } else if (next.fires === 0 && reclaimable >= threshold) {
    fire = true; kind = 'arm'; next.fires = 1; next.atReclaimable = reclaimable; next.firedThreshold = threshold;
  } else if (next.fires === 1 && next.fires < MAX_FIRES && next.atReclaimable !== null && reclaimable >= next.atReclaimable + escalationFor(obs.model)) {
    fire = true; kind = 'arm'; next.fires = 2; next.atReclaimable = reclaimable;
  }
  next.lastReclaimable = reclaimable;
  next.updatedAt = now;
  return { next, fire, kind, reclaimable, threshold };
}

/** Read stdin without ever blocking the event loop, so the watchdog can always fire; null when over the size cap. */
function readStdin(stream = process.stdin) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (c) => {
      total += c.length;
      if (total > STDIN_MAX_BYTES) { chunks.length = 0; stream.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', () => resolve(null));
    stream.on('close', () => resolve(null));
  });
}

/**
 * Read the last TAIL_BYTES; when they hold no assistant usage line, read earlier windows of TAIL_BYTES until one is found,
 * the file's start is reached, LOOKBACK_MAX_BYTES are read, or LOOKBACK_BUDGET_MS has passed (checked before each earlier
 * window). The windows are joined BEFORE they are split into lines, so a line longer than a window, or one that crosses a
 * window's edge, is whole; only the first, cut line of the whole read is dropped.
 */
function readBack(path, nowMs) {
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const t0 = nowMs();
    const chunks = [];
    let start = st.size;
    let total = 0;
    for (;;) {
      const len = Math.min(start, TAIL_BYTES);
      start -= len;
      const buf = Buffer.alloc(len);
      let off = 0;
      while (off < len) {
        const n = readSync(fd, buf, off, len - off, start + off);
        if (n === 0) break;
        off += n;
      }
      chunks.unshift(buf.subarray(0, off));
      total += off;
      const startedAtBeginning = start === 0;
      const text = Buffer.concat(chunks).toString('utf8');
      const scan = scanTail(text, startedAtBeginning);
      if (scan.assistant || startedAtBeginning || total >= LOOKBACK_MAX_BYTES || nowMs() - t0 >= LOOKBACK_BUDGET_MS) {
        return { scan, startedAtBeginning };
      }
    }
  } finally { closeSync(fd); }
}

/**
 * Resolve and vet the transcript path, and say WHY a refusal (#9474). Returns `{ path }` for a regular, own-user file under
 * <config>/projects, else `{ why }` with a FIXED reason: never the path or any part of it, since the path is untrusted input
 * and the log must not carry it. `no-transcript-yet` (ENOENT on the transcript's own path, with its directory resolving inside
 * <config>/projects, #9520) is not a refusal of a bad path: a session's first prompt arrives before Claude Code has written
 * the file (#9474). A missing <config>/projects answers `realpath-root` even when the transcript is missing too: the hook cannot
 * tell a fresh config directory from a wrong CLAUDE_CONFIG_DIR, and trusting the transcript path to say which would let the
 * path name the root (#9520). `stat` exists for tests.
 */
export function vetTranscriptWhy(transcriptPath, env, uid, stat = statSync) {
  if (typeof transcriptPath !== 'string' || transcriptPath.length === 0 || transcriptPath.length > 4096 || transcriptPath.includes('\0')) return { why: 'bad-transcript-path:bad-value' };
  const home = env.HOME || homedir();
  const configRoot = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR : join(home, '.claude');
  let projects, real;
  try { projects = realpathSync(join(configRoot, 'projects')); } catch { return { why: 'bad-transcript-path:realpath-root' }; }
  try { real = realpathSync(transcriptPath); } catch (e) {
    if (!e || e.code !== 'ENOENT') return { why: 'bad-transcript-path:realpath-file' };
    // #9520: a missing file is "not written yet" only where Claude Code would write it, so its directory must resolve and sit
    // in <config>/projects (the same rule a present file meets below). A missing directory answers as an unresolved path, a
    // directory outside the root as outside-root, as they would if the file were there.
    let parent;
    try { parent = realpathSync(dirname(transcriptPath)); } catch { return { why: 'bad-transcript-path:realpath-file' }; }
    return { why: parent === projects || parent.startsWith(projects + sep) ? 'no-transcript-yet' : 'bad-transcript-path:outside-root' };
  }
  if (!real.startsWith(projects + sep)) return { why: 'bad-transcript-path:outside-root' };
  let st;
  try { st = stat(real); } catch { return { why: 'transcript-stat-failed' }; }
  if (!st.isFile()) return { why: 'bad-transcript-path:not-file' };
  if (typeof uid === 'number' && st.uid !== uid) return { why: 'bad-transcript-path:other-user' };
  return { path: real };
}

/** Resolve and vet the transcript path; null for anything that is not a regular, own-user file under <config>/projects. */
export function vetTranscript(transcriptPath, env, uid) {
  const v = vetTranscriptWhy(transcriptPath, env, uid);
  return v.path ?? null;
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };

/**
 * One mkdir lock per session. A lock older than LOCK_STALE_MS is taken over by an atomic RENAME to a unique name, then
 * checked: if what we moved turns out to be younger than the stale age, another process had already replaced the dead
 * lock with a live one, so it is put back and we keep waiting. (A bare rmdir-then-mkdir lets two processes that saw the
 * same stale lock both end up holding it: Bindi and Rook, #2231.)
 */
export function withLock(dir, sid, fn, nowMs = () => Date.now(), hooks = {}) {
  const lock = join(dir, `${sid}.lock`);
  const deadline = nowMs() + LOCK_WAIT_MS;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if (!e || e.code !== 'EEXIST') return undefined;
      try {
        if (nowMs() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          if (hooks.beforeTakeover) hooks.beforeTakeover(lock);
          const moved = `${lock}.dead.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
          renameSync(lock, moved);
          if (nowMs() - statSync(moved).mtimeMs > LOCK_STALE_MS) { rmSync(moved, { recursive: true, force: true }); continue; }
          // We moved a LIVE lock. Put it back if the path is free; either way this attempt is contended.
          try { renameSync(moved, lock); } catch { rmSync(moved, { recursive: true, force: true }); }
        }
      } catch { /* the holder released it, or another process took it over, between the calls */ }
      if (nowMs() >= deadline) return undefined;
      sleepSync(20);
    }
  }
  try { return fn(); } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}

function prune(dir, now) {
  let all;
  try { all = readdirSync(dir); } catch { return; }
  // Leftovers of a crashed write or takeover: never valid state, removed once they are an hour old.
  for (const n of all) {
    if (!/^[A-Za-z0-9-]{8,64}\.(json\.\d+\.tmp|lock\.dead\.\d+\.[a-z0-9]+)$/.test(n)) continue;
    try { if (now - statSync(join(dir, n)).mtimeMs > 3_600_000) rmSync(join(dir, n), { recursive: true, force: true }); } catch { /* raced */ }
  }
  const names = all.filter((n) => STATE_FILE.test(n));
  const rows = [];
  for (const n of names) {
    try { rows.push([n, statSync(join(dir, n)).mtimeMs]); } catch { /* raced */ }
  }
  rows.sort((a, b) => b[1] - a[1]);
  rows.forEach(([n, m], i) => {
    if (i >= STATE_MAX_FILES || now - m > STATE_MAX_AGE_MS) { try { rmSync(join(dir, n), { force: true }); } catch { /* best effort */ } }
  });
}

function logLine(stateRoot, name, text, now) {
  try {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const file = join(stateRoot, 'reminder.log');
    try { if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* none yet */ }
    appendFileSync(file, `${new Date(now).toISOString()} ${name} ${text}\n`);
  } catch { /* logging never matters */ }
}

/**
 * Run once. Returns the JSON string to print, or null for silence. Never throws.
 * `opts.now` (ms) and `opts.uid` exist for tests; the CLI passes the real clock and uid.
 */
export function run(stdinText, env, opts = {}) {
  const now = opts.now ?? Date.now();
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  // #7576, #7692: this .mjs cannot import src/shared/lib/renamedEnv.ts, so it reads both names itself, with that helper's
  // choice: a blank (empty or whitespace-only) new name counts as unset and does not hide the old one. No notice.
  const named = (v) => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
  const stateRoot = named(env.AMALIT_SHED_REMINDER_STATE_DIR) ?? named(env.HADRON_SHED_REMINDER_STATE_DIR) ?? join(env.HOME || homedir(), '.local', 'state', 'hadron-worker-shed');
  let name = 'unknown';
  let event = 'unknown'; // set once the hook event is checked, to one of two fixed values; the catch-all line below carries it (#9520). In practice every logged line carries a real event: `unknown` is only the starting value and nothing between the start and the event check logs or throws
  try {
    if (typeof stdinText !== 'string') return null;
    let input;
    try { input = JSON.parse(stdinText); } catch { return null; }
    if (!input || typeof input !== 'object' || (input.hook_event_name !== 'UserPromptSubmit' && input.hook_event_name !== 'Stop')) return null;
    const isStop = input.hook_event_name === 'Stop';
    event = input.hook_event_name;
    // #9474: every skip line names the event (a fixed value, one of the two checked above), so a refusal can be placed.
    const skip = (why) => logLine(stateRoot, name, `skip: ${why} event=${event}`, now);
    // A Stop hook that already blocked once must never block again: that is the loop guard Claude Code itself provides.
    if (isStop && input.stop_hook_active === true) return null;
    if (typeof input.cwd === 'string') { const b = basename(input.cwd).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64); if (b) name = b; }
    const sid = input.session_id;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) { skip('bad-session-id'); return null; }
    const vetted = vetTranscriptWhy(input.transcript_path, env, uid, opts.stat);
    if (!vetted.path) { skip(vetted.why); return null; }
    const transcript = vetted.path;
    const tail = readBack(transcript, opts.nowMs ?? (() => Date.now()));
    if (!tail) { skip('empty-transcript'); return null; }
    const scan = tail.scan;
    const obs = observe(scan, now, tail.startedAtBeginning);
    // Only a Stop judges a finish, and only by its hash: the raw tool-use id is transcript content.
    const finish = isStop && scan.finish ? sha8(scan.finish) : null;
    if (obs.skip) {
      // #9476: name the family (bounded by modelFamily, never the model string) so an unknown model can be attributed.
      skip(obs.skip === 'unknown-model' ? `unknown-model family=${modelFamily(obs.model)}` : obs.skip);
      return null;
    }

    const dir = join(stateRoot, 'reminder');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out = withLock(dir, sid, () => {
      const file = join(dir, `${sid}.json`);
      let state = null;
      try { state = JSON.parse(readFileSync(file, 'utf8')); } catch { state = null; }
      if (state && (typeof state !== 'object' || !isCount(state.fires) || state.fires > MAX_FIRES
        || (state.lastFinish != null && !(typeof state.lastFinish === 'string' && HASH16.test(state.lastFinish))))) state = null;
      const d = decide(state, obs, now, finish);
      const tmp = `${file}.${process.pid}.tmp`;
      const isNewSession = state === null;
      writeFileSync(tmp, JSON.stringify(d.next), { mode: 0o600 });
      renameSync(tmp, file);
      // The directory only grows when a session first writes, so that is when it is bounded (not only on a fire).
      if (isNewSession) prune(dir, now);
      if (!d.fire) return null;
      const fireName = d.kind === 'finish' ? 'boundary' : String(d.next.fires);
      logLine(stateRoot, name, `fire ${fireName} reclaimable=${Math.round(d.reclaimable / 1000)}k`, now);
      if (d.kind === 'finish') {
        // #9478: a task finish (Stop only). Outside the arm (QAPH (a)); the stored hash keeps it to one fire per finish.
        return JSON.stringify({ decision: 'block', reason: FINISH_REMINDER_TEXT(Math.round(d.reclaimable / 1000), Math.round(d.threshold / 1000)) });
      }
      if (isStop) {
        // Task end: ask for the shed now instead of at some later prompt. The arm was consumed above, so this blocks at most
        // MAX_FIRES times per session and cannot loop.
        return JSON.stringify({ decision: 'block', reason: STOP_REMINDER_TEXT(Math.round(d.reclaimable / 1000), Math.round(d.threshold / 1000)) });
      }
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: REMINDER_TEXT(Math.round(d.reclaimable / 1000), Math.round(d.threshold / 1000)),
        },
      });
    }, opts.nowMs);
    if (out === undefined) { skip('lock-timeout'); return null; }
    return out;
  } catch {
    logLine(stateRoot, name, `skip: error event=${event}`, now);
    return null;
  }
}

async function main() {
  // A watchdog on a timer: stdin is read asynchronously and the rest is bounded, so it can always fire.
  const watchdog = setTimeout(() => process.exit(0), 2_500);
  watchdog.unref();
  let text = null;
  try { text = await readStdin(); } catch { text = null; }
  const out = text === null ? null : run(text, process.env);
  if (out) process.stdout.write(out + '\n');
  process.exit(0);
}

const invokedDirectly = (() => {
  try { return process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
})();
if (invokedDirectly) main();
