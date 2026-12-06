// Moved unchanged from provider-compose5962.test.mjs (#6051 red-first commit).
import assert from 'node:assert/strict';

export function appEnvironment(source) {
  const lines = source.split(/\r?\n/);
  let inApp = false, inEnvironment = false, foundApp = false, foundEnvironment = false;
  const values = new Map();
  for (const line of lines) {
    if (/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      inApp = /^  app:\s*(?:#.*)?$/.test(line);
      if (inApp) { assert.equal(foundApp, false, 'duplicate app service'); foundApp = true; }
      inEnvironment = false;
    } else if (inApp && /^    [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      inEnvironment = /^    environment:\s*(?:#.*)?$/.test(line);
      if (inEnvironment) { assert.equal(foundEnvironment, false, 'duplicate app environment'); foundEnvironment = true; }
    } else if (inEnvironment) {
      const entry = /^      ([A-Z][A-Z0-9_]*):\s*(.*?)\s*$/.exec(line);
      if (!entry) continue;
      assert.equal(values.has(entry[1]), false, `duplicate app environment key ${entry[1]}`);
      values.set(entry[1], entry[2]);
    }
  }
  assert.ok(foundApp && foundEnvironment, 'app.environment is missing or not a mapping');
  return values;
}
