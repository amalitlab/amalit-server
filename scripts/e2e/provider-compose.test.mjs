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

// Read and parse once for every case (#6051 item 4). A parse failure is kept and reported by each case, so it names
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

// Compose merges compose.override.yaml only when no file is named. stack.sh names compose.yaml on every call, so no
// override file can change the environment read above.
test('every docker compose call in stack.sh names its file, so no override file is merged', () => {
  const stack = readFileSync(new URL('./stack.sh', import.meta.url), 'utf8');
  const calls = stack.split(/\r?\n/).filter((line) => /^\s*[^#]*\bdocker compose\b/.test(line));
  assert.ok(calls.length > 0, 'no docker compose call found in stack.sh');
  for (const call of calls) assert.match(call, /--file\s+\S*compose\.yaml/, `docker compose call without --file: ${call.trim()}`);
});
