// #6051: what the dependency-free reader of a Compose service's environment accepts and refuses. Each case is a small
// Compose document; the reader must find services.<name>.environment exactly, or refuse loudly, never guess.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appEnvironment } from './compose-env.mjs';

const doc = (...lines) => `${lines.join('\n')}\n`;
const env = (source) => Object.fromEntries(appEnvironment(source));

test('item 1: an `app` key outside the top-level services mapping is not the app service', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    '      A: real',
    'volumes:',
    '  app:',
    'x-notes:',
    '  app:',
    '    environment:',
    '      A: decoy',
  );
  assert.deepEqual(env(source), { A: 'real' });
});

test('item 1: a nested `app` key inside another service is not the app service', () => {
  const source = doc(
    'services:',
    '  other:',
    '    labels:',
    '      app:',
    '        environment:',
    '          A: decoy',
    '  app:',
    '    environment:',
    '      A: real',
  );
  assert.deepEqual(env(source), { A: 'real' });
});

test('item 2: any consistent indentation width is read', () => {
  const source = doc(
    'services:',
    '    app:',
    '        environment:',
    '            A: four',
  );
  assert.deepEqual(env(source), { A: 'four' });
});

test('item 2: comments, blank lines and quoted values are read as YAML reads them', () => {
  const source = doc(
    'services:  # the services',
    '  app:',
    '    environment:  # app env',
    '',
    '      # a comment line',
    "      A: 'single # not a comment'",
    '      B: "double"',
    '      C: plain # trailing comment',
    "      D: 'it''s'",
    '    ports:',
    "      - '4000:4000'",
  );
  assert.deepEqual(env(source), { A: 'single # not a comment', B: 'double', C: 'plain', D: "it's" });
});

test('item 2: the list form of environment is read', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    '      - A=one',
    "      - 'B=two'",
    '      - C=${E2E_C:-three}',
  );
  assert.deepEqual(env(source), { A: 'one', B: 'two', C: '${E2E_C:-three}' });
});

test('item 2: the environment block ends at the next sibling key, whatever follows', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    '      A: one',
    '    command: [node]',
    '    healthcheck:',
    '      test: B',
    '  next:',
    '    environment:',
    '      C: three',
  );
  assert.deepEqual(env(source), { A: 'one' });
});

for (const [what, lines] of [
  ['an anchor', ['services:', '  app:', '    environment: &shared', '      A: one']],
  ['an alias', ['services:', '  app:', '    environment: *shared']],
  ['a merge key', ['services:', '  app:', '    environment:', '      <<: *shared', '      A: one']],
  ['env_file', ['services:', '  app:', '    env_file: app.env', '    environment:', '      A: one']],
  ['extends', ['services:', '  app:', '    extends: base', '    environment:', '      A: one']],
  ['an inline (flow) environment', ['services:', '  app:', '    environment: { A: one }']],
  ['a block scalar value', ['services:', '  app:', '    environment:', '      A: |', '        one']],
  ['a tag', ['services:', '  app:', '    environment:', '      A: !!str one']],
  ['a second document', ['services:', '  app:', '    environment:', '      A: one', '---', 'services: {}']],
  ['a continued or nested line that looks like an entry', ['services:', '  app:', '    environment:', '      A: one', '        B: two']],
  ['a mapping key with no value (taken from the shell)', ['services:', '  app:', '    environment:', '      A:']],
  ['a list entry with no "=" (taken from the shell)', ['services:', '  app:', '    environment:', '      - A']],
  ['mixed list and mapping forms', ['services:', '  app:', '    environment:', '      - A=one', '      B: two']],
  ['a tab in indentation', ['services:', '  app:', '    environment:', '\tA: one']],
  ['a duplicate key', ['services:', '  app:', '    environment:', '      A: one', '      A: two']],
  ['a duplicate app service', ['services:', '  app:', '    environment:', '      A: one', '  app:', '    environment:', '      A: two']],
  ['no app service', ['services:', '  other:', '    environment:', '      A: one']],
  ['an app with no environment', ['services:', '  app:', '    image: x']],
]) {
  test(`item 2: ${what} is refused, not guessed`, () => {
    assert.throws(() => appEnvironment(doc(...lines)), assert.AssertionError);
  });
}
