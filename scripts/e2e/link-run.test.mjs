// amalit-server#10168: the link run drives only the stack's own servers; an address that is not loopback or a single-label service name is refused before any request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const run = (env) => spawnSync(process.execPath, [new URL('./link-run.mjs', import.meta.url).pathname], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 });

for (const [name, value] of [['E2E_RUN_A', 'http://a.example.com:4100'], ['E2E_RUN_B', 'https://app-b:4100'], ['E2E_RUN_STUB', 'http://203.0.113.9:8090'], ['E2E_RUN_B', 'http://api.github.com']]) {
  test(`refuses ${name}=${value} before any request`, () => {
    const out = run({ [name]: value });
    assert.notEqual(out.status, 0);
    assert.match(out.stderr + out.stdout, /refusing to drive/);
    assert.doesNotMatch(out.stdout, /== google/);
  });
}
