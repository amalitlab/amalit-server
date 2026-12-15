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
