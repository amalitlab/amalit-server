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

test('item 2: a quote inside a plain value does not hide the comment after it', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    '      A: foo "bar # baz"',
    "      B: it's # here",
    '      C: x,"y # z"',
    '      D: "quoted # kept" # cut',
  );
  assert.deepEqual(env(source), { A: 'foo "bar', B: "it's", C: 'x,"y', D: 'quoted # kept' });
  const list = doc('services:', '  app:', '    environment:', '      - A=say "hi # there"', "      - 'B=kept # here'");
  assert.deepEqual(env(list), { A: 'say "hi', B: 'kept # here' });
});

for (const value of ['null', '~', 'NULL', 'True', 'false', 'yes', 'off', '1', '1.0', '0x1A', '010', '08', '09', '009', '0129', '0_9', '1e3', '-5', '.5', '+.5', '1_000', '0o17', '0b101', '1.5e-3', '1.', '-1.', '2026-12-15', '2026-12-15T10:00:00Z', '.inf', '-.Inf', '.NaN']) {
  test(`item 2: the plain typed value ${value} is refused, not read as written`, () => {
    assert.throws(() => appEnvironment(doc('services:', '  app:', '    environment:', `      A: ${value}`)), /quote it/);
  });
}

test('item 2: a quoted typed value and a plain value that only starts like one (a digit-led string, an address) are read as written', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    "      A: 'true'",
    '      B: "4000"',
    '      C: nullable',
    '      D: -x',
    '      E: v1.0',
    '      F: 127.0.0.1',
    '      G: 2026-release',
    '      H: 123abc',
    '      I: 1.2.3',
    '      J: 0x',
      '      K: .',
      '      L: .e3',
      '      M: +.',
  );
  assert.deepEqual(env(source), {
    A: 'true', B: '4000', C: 'nullable', D: '-x', E: 'v1.0', F: '127.0.0.1', G: '2026-release', H: '123abc', I: '1.2.3', J: '0x', K: '.', L: '.e3', M: '+.',
  });
});

// Each refusal names the guard that fired, so a case cannot pass on some unrelated failure.
for (const [what, lines, reason] of [
  ['an anchor', ['services:', '  app:', '    environment: &shared', '      A: one'], /no anchor, alias or flow form/],
  ['an alias', ['services:', '  app:', '    environment: *shared'], /no anchor, alias or flow form/],
  ['a merge key', ['services:', '  app:', '    environment:', '      <<: *shared', '      A: one'], /merge keys and complex keys are refused/],
  ['env_file', ['services:', '  app:', '    env_file: app.env', '    environment:', '      A: one'], /env_file is outside/],
  ['extends', ['services:', '  app:', '    extends: base', '    environment:', '      A: one'], /extends is outside/],
  ['an inline (flow) environment', ['services:', '  app:', '    environment: { A: one }'], /no anchor, alias or flow form/],
  ['a block scalar value', ['services:', '  app:', '    environment:', '      A: |', '        one'], /nested or continued environment line/],
  ['a tag', ['services:', '  app:', '    environment:', '      A: !!str one'], /anchor, alias, tag, block scalar or flow value/],
  ['a second document', ['services:', '  app:', '    environment:', '      A: one', '---', 'services: {}'], /second YAML document/],
  ['a continued or nested line that looks like an entry', ['services:', '  app:', '    environment:', '      A: one', '        B: two'], /nested or continued environment line/],
  ['a mapping key with no value (taken from the shell)', ['services:', '  app:', '    environment:', '      A:'], /A has no value/],
  ['a list entry with no "=" (taken from the shell)', ['services:', '  app:', '    environment:', '      - A'], /list entry without "="/],
  ['mixed list and mapping forms', ['services:', '  app:', '    environment:', '      - A=one', '      B: two'], /mixes the list and mapping forms/],
  ['a tab in indentation', ['services:', '  app:', '    environment:', '\tA: one'], /tab in indentation/],
  ['a duplicate key', ['services:', '  app:', '    environment:', '      A: one', '      A: two'], /duplicate app environment key A/],
  ['a duplicate list entry', ['services:', '  app:', '    environment:', '      - A=one', '      - A=two'], /duplicate app environment key A/],
  ['a duplicate app service', ['services:', '  app:', '    environment:', '      A: one', '  app:', '    environment:', '      A: two'], /duplicate app service/],
  ['a duplicate top-level services', ['services:', '  app:', '    environment:', '      A: one', 'services:', '  app:', '    environment:', '      A: two'], /duplicate top-level services/],
  ['a duplicate environment block', ['services:', '  app:', '    environment:', '      A: one', '    environment:', '      B: two'], /duplicate app environment \(lines/],
  ['an empty environment block', ['services:', '  app:', '    environment:', '    image: x'], /environment is empty/],
  ['no app service', ['services:', '  other:', '    environment:', '      A: one'], /app service is missing/],
  ['an app with no environment', ['services:', '  app:', '    image: x'], /app environment is missing/],
  // YAML reads `- A=one: two` as a one-key mapping and refuses `A: one: two`; neither is the string `one: two`.
  ['a list entry YAML reads as a mapping', ['services:', '  app:', '    environment:', '      - A=one: two'], /mapping separator/],
  ['a plain value with a mapping separator', ['services:', '  app:', '    environment:', '      A: one: two'], /mapping separator/],
  ['a plain value ending in a colon', ['services:', '  app:', '    environment:', '      A: one:'], /mapping separator/],
  // YAML separates with space and tab only: a no-break space is part of the value, which JavaScript's trim() would drop.
  ['a no-break space after a value', ['services:', '  app:', '    environment:', '      A: one '], /whitespace other than space and tab/],
  ['a no-break space before a comment', ['services:', '  app:', '    environment:', '      A: one # two'], /whitespace other than space and tab/],
  ['a byte order mark inside the file', ['services:', '  app:', '    environment:', '      A: ﻿one'], /whitespace other than space and tab/],
  ['a double-quoted escape JSON does not share with YAML', ['services:', '  app:', '    environment:', '      A: "\\e"'], /line 4: .*escape/],
  ['a raw tab inside a double-quoted value', ['services:', '  app:', '    environment:', '      A: "a\tb"'], /line 4: .*escape/],
]) {
  test(`item 2: ${what} is refused, not guessed`, () => {
    assert.throws(() => appEnvironment(doc(...lines)), (error) => error instanceof assert.AssertionError && reason.test(error.message));
  });
}

test('item 2: a colon without a following space, and a quoted mapping separator, are read as written', () => {
  const source = doc(
    'services:',
    '  app:',
    '    environment:',
    '      A: http://host:8080/path',
    '      B: ${E2E_B:?set E2E_B}',
    "      C: 'one: two'",
    '      D: "one: two"',
    '      E: a:b',
  );
  assert.deepEqual(env(source), { A: 'http://host:8080/path', B: '${E2E_B:?set E2E_B}', C: 'one: two', D: 'one: two', E: 'a:b' });
  const list = doc('services:', '  app:', '    environment:', "      - 'A=one: two'", '      - B=http://host:8080');
  assert.deepEqual(env(list), { A: 'one: two', B: 'http://host:8080' });
});
