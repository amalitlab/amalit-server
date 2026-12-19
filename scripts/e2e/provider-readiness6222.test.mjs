// #6222/#6223: Node-only guard for the disposable provider's readiness contract.
// This deliberately reads only the two services and their nested mappings; it does not replace a Compose stack walk.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { createProviderMock } from './provider-mock.mjs';

const source = readFileSync(new URL('./compose.yaml', import.meta.url), 'utf8');

function block(text, indentation, name) {
  const lines = text.split(/\r?\n/);
  const prefix = ' '.repeat(indentation);
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimEnd() !== `${prefix}${name}:`) continue;
    let end = i + 1;
    while (end < lines.length && (!lines[end].trim() || /^\s*#/.test(lines[end]) || (lines[end].match(/^ */)?.[0].length ?? 0) > indentation)) end++;
    matches.push(lines.slice(i + 1, end).join('\n'));
  }
  assert.equal(matches.length, 1, `expected exactly one ${name} mapping`);
  return matches[0];
}

function checkDependency(text) {
  const services = block(text, 0, 'services');
  const app = block(services, 2, 'app');
  const dependencies = block(app, 4, 'depends_on');
  const provider = block(dependencies, 6, 'provider-mock');
  const conditions = [...provider.matchAll(/^        condition:\s*(\S+)\s*$/gm)];
  assert.equal(conditions.length, 1, 'provider-mock dependency must have one condition');
  assert.equal(conditions[0][1], 'service_healthy');
  const mock = block(services, 2, 'provider-mock');
  assert.match(block(mock, 4, 'healthcheck'), /^      test:\s*\S/m, 'provider healthcheck must have a test');
}

function checkReadinessProbe(text) {
  const mock = block(block(text, 0, 'services'), 2, 'provider-mock');
  const health = block(mock, 4, 'healthcheck');
  const tests = [...health.matchAll(/^      test:\s*(.+)$/gm)];
  assert.equal(tests.length, 1, 'provider healthcheck must have one test');
  assert.match(tests[0][1], /fetch\('http:\/\/127\.0\.0\.1:8080\/__test\/ready'\)/);
  assert.match(tests[0][1], /r\.status\s*===\s*200\s*\?\s*0\s*:\s*1/);
}

test('app requires provider-mock health and mock has a healthcheck', () => {
  checkDependency(source);
  const dependency = '      provider-mock:\n        condition: service_healthy\n';
  assert.ok(source.includes(dependency), 'fixture mutation must apply');
  assert.throws(() => checkDependency(source.replace(dependency, '')), /provider-mock/);
  assert.throws(() => checkDependency(source.replace(dependency, dependency.replace('service_healthy', 'service_started'))), /service_healthy/);
  const noHealthcheck = source.replace('    healthcheck:\n      test: [CMD-SHELL, "node -e', '    not_healthcheck:\n      test: [CMD-SHELL, "node -e');
  assert.notEqual(noHealthcheck, source, 'healthcheck mutation must apply');
  assert.throws(() => checkDependency(noHealthcheck), /healthcheck/);
});

test('provider healthcheck requires the dedicated 200 readiness route', () => {
  checkReadinessProbe(source);
  const oldProbe = source.replace('/__test/ready', '/__test/status').replace('r.status === 200', 'r.status === 404');
  assert.notEqual(oldProbe, source, 'probe mutation must apply');
  assert.throws(() => checkReadinessProbe(oldProbe));
});

// #6554: the four false-healthy mutations of the #6541 review (F1, F2) and the blind review's CRLF and matcher notes.
// Each mutation applies to the real Compose file, or the test fails, so a reformatted file cannot pass by matching nothing.
function mutate(text, from, to) {
  assert.ok(text.includes(from), `fixture mutation must apply: ${JSON.stringify(from)}`);
  return text.replace(from, to);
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
    assert.throws(() => check(mutate(source.replace(/\r?\n/g, '\r\n'), from, to)), failure);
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

test('readiness is an explicit GET 200 and unknown routes remain 404', async () => {
  assert.equal((await fetch(`${base}/__test/ready`)).status, 200);
  assert.equal((await fetch(`${base}/__test/status`)).status, 404);
  assert.equal((await fetch(`${base}/unknown`)).status, 404);
  assert.equal((await fetch(`${base}/__test/ready`, { method: 'POST' })).status, 404);
});
