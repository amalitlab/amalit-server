// #6222/#6223: Node-only guard for the disposable provider's readiness contract.
// This deliberately reads only the two services and their nested mappings; it does not replace a Compose stack walk.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { after, test } from 'node:test';
import { parse } from 'yaml';
import { createProviderMock } from './provider-mock.mjs';

const source = readFileSync(new URL('./compose.yaml', import.meta.url), 'utf8');

// A port nothing listens on: the healthcheck is run against it to prove that an unreachable provider reads unhealthy.
const closed = net.createServer();
await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
const closedPort = closed.address().port;
await new Promise(resolve => closed.close(resolve));

// #6554: parsed with `yaml`, so formatting (CRLF, quoting, flow or block style) does not matter; a duplicate key throws.
function services(text) {
  const parsed = parse(text);
  assert.ok(parsed?.services && typeof parsed.services === 'object', 'compose file must have a services mapping');
  return parsed.services;
}

function providerHealthcheck(all) {
  const health = all['provider-mock']?.healthcheck;
  assert.ok(health && typeof health === 'object', 'provider-mock must have a healthcheck');
  assert.notEqual(health.disable, true, 'provider healthcheck must not disable itself');
  assert.ok(Array.isArray(health.test) && health.test.length > 0 && health.test[0] !== 'NONE', 'provider healthcheck must have a test');
  return health;
}

function checkDependency(text) {
  const all = services(text);
  const dependencies = all.app?.depends_on;
  assert.ok(dependencies && !Array.isArray(dependencies) && typeof dependencies === 'object', 'app depends_on must be a mapping naming provider-mock');
  const provider = dependencies['provider-mock'];
  assert.ok(provider && typeof provider === 'object', 'app must depend on provider-mock with a condition');
  assert.equal(provider.condition, 'service_healthy', 'provider-mock dependency must be service_healthy');
  // Compose's default is required: true; `required: false` lets the app start without the provider.
  assert.ok(provider.required === undefined || provider.required === true, 'provider-mock dependency must be required');
  providerHealthcheck(all);
}

function checkReadinessProbe(text) {
  const health = providerHealthcheck(services(text));
  assert.equal(health.test.length, 2, 'provider healthcheck must be one CMD-SHELL command');
  assert.equal(health.test[0], 'CMD-SHELL', 'provider healthcheck must be one CMD-SHELL command');
  const command = health.test[1];
  assert.match(command, /fetch\('http:\/\/127\.0\.0\.1:8080\/__test\/ready'\)/, 'provider healthcheck must probe the dedicated readiness route /__test/ready');
  assert.match(command, /r\.status\s*===\s*200\s*\?\s*0\s*:\s*1/, 'provider healthcheck must pass only on 200');
  // Run it, as Docker does (`sh -c`), against the closed port: a catch that exits 0 or an appended `|| true` exits 0 here.
  const run = spawnSync('sh', ['-c', probeAt(command, closedPort)], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.error, undefined, `provider healthcheck could not be run: ${run.error?.message}`);
  assert.notEqual(run.status, 0, 'provider healthcheck must fail when the provider is unreachable');
}

function probeAt(command, port) {
  assert.ok(command.includes('127.0.0.1:8080'), 'provider healthcheck must probe 127.0.0.1:8080');
  return command.replaceAll('127.0.0.1:8080', `127.0.0.1:${port}`);
}

test('app requires provider-mock health and mock has a healthcheck', () => {
  checkDependency(source);
  const dependency = '      provider-mock:\n        condition: service_healthy\n';
  assert.throws(() => checkDependency(mutate(source, dependency, '')), /provider-mock/);
  assert.throws(() => checkDependency(mutate(source, dependency, dependency.replace('service_healthy', 'service_started'))), /service_healthy/);
  const noHealthcheck = mutate(source, '    healthcheck:\n      test: [CMD-SHELL, "node -e', '    not_healthcheck:\n      test: [CMD-SHELL, "node -e');
  assert.throws(() => checkDependency(noHealthcheck), /healthcheck/);
});

test('provider healthcheck requires the dedicated 200 readiness route', () => {
  checkReadinessProbe(source);
});

// #6554: the four false-healthy mutations of the #6541 review (F1, F2) and the blind review's CRLF and matcher notes.
// Each mutation applies to the real Compose file, or the test fails, so a reformatted file cannot pass by matching nothing.
function mutate(text, from, to) {
  const crlf = text.includes('\r\n');
  const lf = text.replace(/\r\n/g, '\n');
  assert.ok(lf.includes(from), `fixture mutation must apply: ${JSON.stringify(from)}`);
  const mutated = lf.replace(from, to);
  return crlf ? mutated.replace(/\n/g, '\r\n') : mutated;
}
const catchLine = ".catch(() => process.exit(1))";
const dependencyLine = '      provider-mock:\n        condition: service_healthy\n';
const healthcheckLine = '    healthcheck:\n      test: [CMD-SHELL, "node -e';
const mutations = {
  'a catch that exits 0': [catchLine, '.catch(() => process.exit(0))', checkReadinessProbe, /unreachable/],
  'an appended || true': [`${catchLine}\\""]`, `${catchLine}\\" || true"]`, checkReadinessProbe, /unreachable/],
  'an optional provider dependency': [dependencyLine, `${dependencyLine}        required: false\n`, checkDependency, /required/],
  'a disabled healthcheck': [healthcheckLine, healthcheckLine.replace('    healthcheck:\n', '    healthcheck:\n      disable: true\n'), checkDependency, /disable/],
};

for (const [name, [from, to, check, failure]] of Object.entries(mutations)) {
  test(`#6554: ${name} is rejected`, () => {
    assert.throws(() => check(mutate(source, from, to)), failure);
  });
  test(`#6554: ${name} is rejected on CRLF input`, () => {
    const mutated = mutate(source.replace(/\r?\n/g, '\r\n'), from, to);
    assert.ok(!/[^\r]\n/.test(mutated), 'the mutated fixture must stay CRLF');
    assert.throws(() => check(mutated), failure);
  });
}

test('#6554: the real Compose file passes on CRLF input', () => {
  const crlf = source.replace(/\r?\n/g, '\r\n');
  checkDependency(crlf);
  checkReadinessProbe(crlf);
});

test('#6554: the old probe fails for naming the wrong route', () => {
  const oldProbe = mutate(source, '/__test/ready', '/__test/status').replace('r.status === 200', 'r.status === 404');
  assert.throws(() => checkReadinessProbe(oldProbe), /readiness route/);
});

const server = createProviderMock();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
after(() => new Promise(resolve => server.close(resolve)));
const base = `http://127.0.0.1:${server.address().port}`;

test('#6554: the real healthcheck passes against a ready mock', async () => {
  const command = services(source)['provider-mock'].healthcheck.test[1];
  const status = await new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', probeAt(command, server.address().port)], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(status, 0);
});

test('readiness is an explicit GET 200 and unknown routes remain 404', async () => {
  assert.equal((await fetch(`${base}/__test/ready`)).status, 200);
  assert.equal((await fetch(`${base}/__test/status`)).status, 404);
  assert.equal((await fetch(`${base}/unknown`)).status, 404);
  assert.equal((await fetch(`${base}/__test/ready`, { method: 'POST' })).status, 404);
});
