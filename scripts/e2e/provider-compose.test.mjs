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

// Compose merges compose.override.yaml (or reads COMPOSE_FILE) only when no file is named. stack.sh names compose.yaml
// on every call, and only it, so no other file can change the environment read above.
const COMPOSE_FILE_ARG = /^(["']?)\S*\/scripts\/e2e\/compose\.yaml\1$/;

/** Every reason a `docker compose` line falls outside the one accepted form; empty when it is inside. */
function composeCallProblems(line) {
  const code = line.replace(/(^|\s)#.*$/, '').trim();
  if (!/\bdocker\s+compose\b/.test(code)) return [];
  const problems = [];
  if ((code.match(/\bdocker\s+compose\b/g) ?? []).length !== 1) problems.push('more than one docker compose call on the line');
  if (/\\$/.test(code)) problems.push('continued onto the next line');
  if (/(^|\s)-f(\s|=|\S)/.test(code) || /(^|\s)--file=/.test(code)) problems.push('a file named with -f or --file=, not --file <path>');
  const files = [...code.matchAll(/(?:^|\s)--file\s+(\S+)/g)].map((m) => m[1]);
  if (files.length !== 1) problems.push(`${files.length} --file arguments, not exactly one`);
  else if (!COMPOSE_FILE_ARG.test(files[0])) problems.push(`--file ${files[0]} is not scripts/e2e/compose.yaml`);
  return problems;
}

/** The lines of a shell file that mention `docker compose` outside a comment. */
const composeLines = (source) => source.split(/\r?\n/).filter((line) => /\bdocker\s+compose\b/.test(line.replace(/(^|\s)#.*$/, '')));

test('every docker compose call in stack.sh names compose.yaml as its only file, so no override file is merged', () => {
  const stack = readFileSync(new URL('./stack.sh', import.meta.url), 'utf8');
  const calls = composeLines(stack);
  assert.ok(calls.length > 0, 'no docker compose call found in stack.sh');
  for (const call of calls) assert.deepEqual(composeCallProblems(call), [], `docker compose call: ${call.trim()}`);
});

test('the stack.sh call check refuses every other form', () => {
  for (const line of [
    'docker compose up',
    'docker compose up # --file "$ROOT/scripts/e2e/compose.yaml"',
    'docker compose --file "$ROOT/scripts/e2e/compose.yaml" --file "$ROOT/scripts/e2e/compose.override.yaml" up',
    'docker compose --file "$ROOT/scripts/e2e/other.yaml" up',
    'docker compose -f "$ROOT/scripts/e2e/compose.yaml" up',
    'docker compose --file="$ROOT/scripts/e2e/compose.yaml" up',
    'docker compose --file "$ROOT/scripts/e2e/compose.yaml" up \\',
    'docker compose --file "$ROOT/scripts/e2e/compose.yaml" ps; docker compose up',
    'docker  compose up',
  ]) {
    assert.notDeepEqual(composeCallProblems(line), [], `accepted: ${line}`);
  }
  for (const line of [
    '    E2E_BIND=127.0.0.1 docker compose --project-name "$project" --file "$ROOT/scripts/e2e/compose.yaml" "$@"',
    '  docker compose --project-name "$project" --file /opt/hadron/scripts/e2e/compose.yaml "$@" # a comment',
  ]) {
    assert.deepEqual(composeCallProblems(line), [], `refused: ${line}`);
  }
  assert.deepEqual(composeLines('# docker compose up\necho "x" # docker compose up\ndocker compose --file a/scripts/e2e/compose.yaml up\n'), [
    'docker compose --file a/scripts/e2e/compose.yaml up',
  ]);
});

/** Every problem in a whole stack.sh text; empty when each docker compose call is in the one accepted form. */
const scriptProblems = (source) => composeLines(source).flatMap(composeCallProblems);

const WRAPPER = [
  'compose() {',
  '  if [[ "$backend" == docker ]]; then',
  '    E2E_BIND=127.0.0.1 docker compose --project-name "$project" --file "$ROOT/scripts/e2e/compose.yaml" "$@"',
  '  else',
  '    incus exec "$project" -- env A=1 \\',
  '      docker compose ${env_args[@]+"${env_args[@]}"} --project-name "$project" --file /opt/hadron/scripts/e2e/compose.yaml "$@"',
  '  fi',
  '}',
];

test('a script with only the wrapper and plain wrapper calls passes', () => {
  assert.deepEqual(scriptProblems([...WRAPPER, 'compose up --build -d', 'compose logs --tail 150 ;;', ''].join('\n')), []);
});

test('the stack.sh check refuses quoting, a second command, a split call and a file passed through the wrapper', () => {
  for (const [what, extra] of [
    ['a quoted second --file', ['docker compose --file "$ROOT/scripts/e2e/compose.yaml" "--file" compose.override.yaml up']],
    ['a --file that belongs to another command', ['docker compose up; echo --file "$ROOT/scripts/e2e/compose.yaml"']],
    ['a call split between docker and compose', ['docker \\', '  compose up']],
    ['a quoted compose word', ['docker "compose" up']],
    ['a file passed through the wrapper', ['compose --file other.yaml up']],
    ['-f passed through the wrapper', ['compose -f other.yaml up']],
    ['a second wrapper definition', ['compose() { docker compose up; }']],
  ]) {
    assert.notDeepEqual(scriptProblems([...WRAPPER, ...extra, ''].join('\n')), [], `accepted: ${what}`);
  }
});
