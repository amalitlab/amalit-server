// #5962, hardened by #6051: the disposable stack must have usable synthetic providers without credentials, while
// letting an operator override every value through E2E_*.
//
// What this checks, and what it does not. This Node-only CI lane has neither Docker nor installed packages, so it does
// not run `docker compose config`. It reads services.app.environment with compose-env.mjs (which refuses any YAML it
// cannot read exactly, rather than guessing) and then MODELS Compose's documented `${VAR:-default}` rule: the default
// when VAR is unset or empty, VAR's value otherwise. A Compose that interpolated differently would not be caught here;
// the stack's own `compose config --quiet` (stack.sh) and a real stack walk are where that is exercised.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { appEnvironment } from './compose-env.mjs';

/** Each app variable, the E2E_* variable that overrides it, and the synthetic default used when that is unset or empty. */
const PROVIDER_DEFAULTS = [
  { key: 'MICROSOFT_CLIENT_ID', override: 'E2E_MICROSOFT_CLIENT_ID', fallback: 'e2e-microsoft' },
  { key: 'GMAIL_CLIENT_ID', override: 'E2E_GMAIL_CLIENT_ID', fallback: 'e2e-gmail' },
  { key: 'GOOGLE_CAL_CLIENT_ID', override: 'E2E_GOOGLE_CAL_CLIENT_ID', fallback: 'e2e-google-cal' },
  { key: 'GOOGLE_DRIVE_CLIENT_ID', override: 'E2E_GOOGLE_DRIVE_CLIENT_ID', fallback: 'e2e-google-drive' },
  { key: 'MS_EXCHANGE_TOOL_URL', override: 'E2E_MS_EXCHANGE_TOOL_URL', fallback: 'http://provider-mock:8080/ms-exchange' },
  { key: 'GMAIL_TOOL_URL', override: 'E2E_GMAIL_TOOL_URL', fallback: 'http://provider-mock:8080/gmail' },
  { key: 'GOOGLE_CAL_TOOL_URL', override: 'E2E_GOOGLE_CAL_TOOL_URL', fallback: 'http://provider-mock:8080/google-cal' },
  { key: 'GOOGLE_DRIVE_TOOL_URL', override: 'E2E_GOOGLE_DRIVE_TOOL_URL', fallback: 'http://provider-mock:8080/google-drive' },
];

// Read and parse once for all cases (#6051 item 4). A parse failure is kept and reported by each case, so it names
// what failed instead of aborting the file before any case runs.
const parsed = (() => {
  try {
    return { env: appEnvironment(readFileSync(new URL('./compose.yaml', import.meta.url), 'utf8')) };
  } catch (error) {
    return { error };
  }
})();
function appEnv() {
  if (parsed.error) throw parsed.error;
  return parsed.env;
}

/**
 * A model of Compose's `${VAR:-default}` (not an execution of Compose): only that operator is accepted, and it selects
 * the default when VAR is unset or empty, VAR's value otherwise.
 */
function modelInterpolation(expression, shell) {
  const m = /^\$\{([A-Z][A-Z0-9_]*):-(.*)\}$/.exec(expression ?? '');
  assert.ok(m, `expected a Compose \${VAR:-default} expression, got ${expression}`);
  const [, variable, fallback] = m;
  return { variable, value: shell[variable] || fallback };
}

for (const { key, override, fallback } of PROVIDER_DEFAULTS) {
  test(`${key}: synthetic default and E2E override (modelled)`, () => {
    const expression = appEnv().get(key);
    const unset = modelInterpolation(expression, {});
    assert.equal(unset.variable, override, `${key} override name`);
    assert.equal(unset.value, fallback, `${key} default when ${override} is unset`);
    assert.equal(modelInterpolation(expression, { [override]: '' }).value, fallback, `${key} default when ${override} is empty`);
    const value = `synthetic-override-${key}`;
    assert.equal(modelInterpolation(expression, { [override]: value }).value, value, `${key} when ${override} is set`);
  });
}

// Compose merges compose.override.yaml (or reads COMPOSE_FILE) only when no file is named. stack.sh runs Compose
// through one wrapper, compose(), whose two `docker compose` calls name compose.yaml as their only file. The check
// below pins those two calls verbatim rather than parsing shell: any other `docker compose` in the script (quoted,
// split over a line continuation, after another command) is refused, as is a file passed through the wrapper. It
// reads the script's text, so it fails closed on forms it does not know; it does not model what a shell could build at
// run time (a command in a variable, eval).
const FILES_LINES = [
  'local files=(--file "$ROOT/scripts/e2e/compose.yaml")',
  '(( registry_mode )) && files+=(--file "$ROOT/scripts/e2e/compose.registry.yaml")',
  'local relay=() files=(--file /opt/hadron/scripts/e2e/compose.yaml)',
  'files+=(--file /opt/hadron/scripts/e2e/compose.registry.yaml)',
];
const PINNED_CALLS = [
  'docker compose --project-name "$project" "${files[@]}" "$@"',
  'docker compose ${env_args[@]+"${env_args[@]}"} --project-name "$project" "${files[@]}" "$@" </dev/null',
];

/**
 * True when the text before a pinned call only sets its environment: `NAME=value` words and `${...}` expansions,
 * optionally after `incus exec "$project" -- env` (the incus backend). Read after quotes are dropped.
 */
function isEnvironmentPrefix(prefix) {
  const words = prefix.trim().split(/\s+/).filter(Boolean);
  const incus = ['incus', 'exec', '$project', '--', 'env'];
  const rest = incus.every((word, i) => words[i] === word) ? words.slice(incus.length) : words;
  return rest.every((word) => /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*|\$\{[^}\s]*\})$/.test(word));
}

/**
 * Logical lines: backslash-continued lines joined as bash joins them (the backslash and newline are deleted, so
 * `com\\<newline>pose` is `compose`), full-line comments dropped; each { n (first line), text }.
 */
function logicalLines(source) {
  const out = [];
  let current = null;
  source.split(/\r?\n/).forEach((raw, i) => {
    if (current === null) {
      if (/^\s*#/.test(raw)) return;
      current = { n: i + 1, text: '' };
    }
    if (/\\$/.test(raw)) {
      current.text += raw.slice(0, -1);
      return;
    }
    current.text += raw;
    out.push(current);
    current = null;
  });
  if (current) out.push(current);
  return out;
}

/**
 * Every problem in a whole stack.sh text; empty when Compose runs only through the pinned wrapper calls. Fails closed
 * on the word itself: outside the two pinned calls, `compose` may appear only as the compose.yaml path, the
 * com.docker.compose.project label, the wrapper's definition, or a wrapper call that starts its line (or follows a
 * case arm's pattern) and names no file. Anywhere else (after `docker` with any options or redirect, as another command's argument) it is refused.
 * Each pinned call appears once, inside the wrapper's `compose() {` ... `}` body.
 */
function scriptProblems(source) {
  const problems = [];
  const lines = logicalLines(source);
  // Quotes and backslashes are dropped before matching, so `docker "compose"` or `"--file"` is seen as the shell sees it.
  const plain = (text) => text.replace(/["'\\]/g, '');
  const definitions = lines.filter((l) => /(?:^|[\s;{])compose\s*\(\)|\bfunction\s+compose\b/.test(plain(l.text)));
  if (definitions.length !== 1) problems.push(`${definitions.length} compose() definitions, not exactly one`);
  // The wrapper's body: from its `compose() {` line to the first line that is only `}`.
  const start = lines.indexOf(definitions[0]);
  const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && l.text.trim() === '}');
  if (definitions.length === 1 && (plain(definitions[0].text).trim() !== 'compose() {' || end < 0)) problems.push('compose() is not a `compose() {` ... `}` block');
  // No brace inside the body other than ${...} expansions, so the block cannot close early (`}; other() {`).
  for (const { n, text } of start < 0 || end < 0 ? [] : lines.slice(start + 1, end)) {
    let body = plain(text);
    for (let shorter = body.replace(/\$\{[^{}]*\}/g, ''); shorter !== body; shorter = body.replace(/\$\{[^{}]*\}/g, '')) body = shorter;
    if (/[{}]/.test(body)) problems.push(`line ${n}: a brace inside the compose() body: ${text.trim()}`);
  }
  const seen = PINNED_CALLS.map(() => 0);
  for (const [index, { n, text }] of lines.entries()) {
    const pinned = PINNED_CALLS.findIndex((call) => text.trimEnd().endsWith(call));
    if (pinned >= 0) {
      seen[pinned] += 1;
      if (!(index > start && index < end)) problems.push(`line ${n}: a pinned docker compose call outside the compose() wrapper`);
      // What precedes a pinned call may only set its environment: no other command (and so no wrapper call) on the line.
      const prefix = plain(text.trimEnd().slice(0, -PINNED_CALLS[pinned].length));
      if (/[;&|]/.test(prefix) || !isEnvironmentPrefix(prefix)) {
        problems.push(`line ${n}: another command shares the line with a pinned docker compose call: ${text.trim()}`);
      }
      continue;
    }
    const rest = plain(text);
    for (const m of rest.matchAll(/compose/g)) {
      const before = rest.slice(0, m.index);
      const after = rest.slice(m.index + 'compose'.length);
      if (/^(?:\.registry)?\.yaml\b/.test(after)) continue; // the compose.yaml or compose.registry.yaml path
      if (/\bdocker\.$/.test(before) && /^\.project=/.test(after)) continue; // the com.docker.compose.project label
      if (/^\s*\(\)/.test(after)) continue; // the wrapper's definition, counted above
      // A wrapper call starts its line, or follows a case arm's pattern (`logs) compose logs`); nowhere else.
      if (/^\s*(?:[A-Za-z0-9_*|-]+\)\s*)?$/.test(before) && /^(?:\s|$)/.test(after)) {
        if (/(?:^|\s)(?:-[A-Za-z]*f|--file)/.test(after)) problems.push(`line ${n}: a file named through the compose() wrapper: ${text.trim()}`);
        continue;
      }
      problems.push(`line ${n}: "compose" outside the pinned calls, the wrapper and compose.yaml: ${text.trim()}`);
    }
  }
  // #10168: the files the pinned calls name are built by these lines only (the default file, and the registry-mode overlay added only in registry mode).
  for (const { n, text } of lines) {
    if (/^\s*(?:local\s+)?files\s*\+?=/.test(plain(text)) && !FILES_LINES.includes(text.trim())) problems.push(`line ${n}: an unpinned compose file list: ${text.trim()}`);
  }
  PINNED_CALLS.forEach((call, i) => {
    if (seen[i] !== 1) problems.push(`the pinned call appears ${seen[i]} times, not once (inside compose()): ${call}`);
  });
  return problems;
}

test('stack.sh builds the compose file list from the pinned lines, each once: the default file, and the registry overlay only in registry mode', () => {
  const lines = logicalLines(readFileSync(new URL('./stack.sh', import.meta.url), 'utf8')).map((l) => l.text.trim());
  for (const pinned of FILES_LINES) assert.equal(lines.filter((l) => l === pinned).length, 1, `not exactly once: ${pinned}`);
  assert.deepEqual(scriptProblems(['compose() {', '  local files=(--file other.yaml)', '}', ''].join('\n')).filter((p) => /unpinned/.test(p)).length, 1);
  assert.equal(scriptProblems(['compose() {', '  files+=(--file "$ROOT/scripts/e2e/compose.override.yaml")', '}', ''].join('\n')).filter((p) => /unpinned/.test(p)).length, 1);
});

test('stack.sh runs Compose only through the pinned wrapper calls, which name compose.yaml as their only file', () => {
  assert.deepEqual(scriptProblems(readFileSync(new URL('./stack.sh', import.meta.url), 'utf8')), []);
});

const WRAPPER = [
  'compose() {',
  '  if [[ "$backend" == docker ]]; then',
  '    E2E_BIND=127.0.0.1 docker compose --project-name "$project" "${files[@]}" "$@"',
  '  else',
  '    # a comment naming docker compose up is not a call',
  '    incus exec "$project" -- env A=1 \\',
  '      docker compose ${env_args[@]+"${env_args[@]}"} --project-name "$project" "${files[@]}" "$@" </dev/null',
  '  fi',
  '}',
];

test('a script with only the wrapper and plain wrapper calls passes', () => {
  assert.deepEqual(scriptProblems([...WRAPPER, 'compose up --build -d', 'compose logs --tail 150 ;;', ''].join('\n')), []);
});

test('the stack.sh check refuses every other form, each beside the accepted wrapper', () => {
  for (const [what, extra] of [
    ['a call with no file', ['docker compose up']],
    ['a --file in a trailing comment', ['docker compose up # --file "$ROOT/scripts/e2e/compose.yaml"']],
    ['a second --file', ['docker compose --file "$ROOT/scripts/e2e/compose.yaml" --file "$ROOT/scripts/e2e/compose.override.yaml" up']],
    ['another file', ['docker compose --file "$ROOT/scripts/e2e/other.yaml" up']],
    ['-f', ['docker compose -f "$ROOT/scripts/e2e/compose.yaml" up']],
    ['two calls on one line', ['docker compose --file "$ROOT/scripts/e2e/compose.yaml" ps; docker compose up']],
    ['extra spacing', ['docker  compose up']],
    ['a quoted second --file', ['docker compose --file "$ROOT/scripts/e2e/compose.yaml" "--file" compose.override.yaml up']],
    ['a --file that belongs to another command', ['docker compose up; echo --file "$ROOT/scripts/e2e/compose.yaml"']],
    ['a call split between docker and compose', ['docker \\', '  compose up']],
    ['a quoted compose word', ['docker "compose" up']],
    ['a compose word split by a continuation', ['docker com\\', 'pose up']],
    ['docker global options before compose', ['docker --context default compose up']],
    ['a redirect straight after compose', ['docker compose>/dev/null up']],
    ['a keyword-like path suffix before compose', ['docker --config /tmp/then compose up']],
    ['a keyword as an option value before compose', ['docker --config then compose up']],
    ['a wrapper call after a keyword mid-line', ['if true; then compose --project-name x up; fi']],
    ['compose as an argument of another command', ['echo x; env compose up']],
    ['a pinned call repeated', ['E2E_BIND=127.0.0.1 docker compose --project-name "$project" "${files[@]}" "$@"']],
    ['a docker command and a wrapper call with a file on one line', ['docker ps; compose --file other.yaml up']],
    ['a file passed through the wrapper', ['compose --file other.yaml up']],
    ['-f passed through the wrapper', ['compose -f other.yaml up']],
    ['a second wrapper definition', ['compose() { docker compose up; }']],
    ['a wrapper call with a file before a pinned call on the same line', [
      'compose --file other.yaml up; E2E_BIND=127.0.0.1 docker compose --project-name "$project" "${files[@]}" "$@"',
    ]],
    ['a command, not an environment, before a pinned call', [
      'echo docker compose --project-name "$project" "${files[@]}" "$@"',
    ]],
    ['a command after env before a pinned call', [
      'incus exec "$project" -- env A=1 echo docker compose --project-name "$project" "${files[@]}" "$@"',
    ]],
    ['a wrapper call before a pinned call on the same line', [
      'compose up && E2E_BIND=127.0.0.1 docker compose --project-name "$project" "${files[@]}" "$@"',
    ]],
  ]) {
    assert.notDeepEqual(scriptProblems([...WRAPPER, ...extra, ''].join('\n')), [], `accepted: ${what}`);
  }
  assert.notDeepEqual(scriptProblems('echo no compose here\n'), [], 'accepted a script with no docker compose call');
  // Each pinned call moved out of the wrapper, its text and the global count kept; refused for that reason.
  const outside = /outside the compose\(\) wrapper/;
  const withoutDocker = WRAPPER.filter((_, i) => i !== 2);
  const withoutIncus = WRAPPER.filter((_, i) => i !== 5 && i !== 6);
  for (const [what, script] of [
    ['the docker call', [...withoutDocker, WRAPPER[2].trim()]],
    ['the incus call', [...withoutIncus, `incus exec "$project" -- env A=1 ${WRAPPER[6].trim()}`]],
    ['both calls, after the wrapper closes early with }; other() {', ['compose() {', '  :', '}; other() {', ...WRAPPER.slice(1, -1), '}']],
  ]) {
    const problems = scriptProblems([...script, ''].join('\n'));
    assert.ok(problems.some((p) => outside.test(p) || /brace/.test(p)), `accepted ${what} outside the wrapper: ${JSON.stringify(problems)}`);
  }
  for (const k of [2, 6]) {
    const inside = WRAPPER.filter((_, i) => i !== k);
    const moved = k === 6 ? WRAPPER[6].trim() : WRAPPER[k].trim();
    const script = [...inside, k === 6 ? `incus exec "$project" -- env A=1 ${moved}` : moved, ''].join('\n');
    assert.notDeepEqual(scriptProblems(script), [], `accepted ${moved} outside the wrapper`);
  }
  for (const k of [2, 6]) {
    const missing = WRAPPER.filter((_, i) => i !== k && !(k === 6 && i === 5));
    assert.notDeepEqual(scriptProblems([...missing, ''].join('\n')), [], `accepted a wrapper without ${WRAPPER[k].trim()}`);
  }
});
