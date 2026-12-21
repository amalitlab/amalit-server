// #6222/#6223: Node-only guard for the disposable provider's readiness contract.
// This deliberately reads only the two services and their nested mappings; it does not replace a Compose stack walk.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { after, test } from 'node:test';
import { createProviderMock } from './provider-mock.mjs';

const source = readFileSync(new URL('./compose.yaml', import.meta.url), 'utf8');

// A port nothing listens on: the healthcheck is run against it to prove that an unreachable provider reads unhealthy.
const closed = net.createServer();
await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
const closedPort = closed.address().port;
await new Promise(resolve => closed.close(resolve));

// Reads only the named mappings by indentation. Kept dependency-free on purpose: the node-regressions lane runs without
// an install (.github/workflows/test.yml), so `yaml` is not importable there (#6554). Lines are split on CRLF or LF.
function block(text, indentation, name) {
  const lines = text.split(/\r?\n/);
  const prefix = ' '.repeat(indentation);
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimEnd() !== `${prefix}${name}:`) continue;
    let end = i + 1;
    while (end < lines.length && (!lines[end].trim() || /^\s*#/.test(lines[end]) || (lines[end].match(/^ */)?.[0].length ?? 0) > indentation)) end++;
    // Blank lines stand in for the lines above, so a line number counted in the mapping is the line in the file (#7537).
    matches.push('\n'.repeat(i + 1) + lines.slice(i + 1, end).join('\n'));
  }
  assert.equal(matches.length, 1, `expected exactly one ${name} mapping`);
  return matches[0];
}

function keys(mapping, indentation, key) {
  return [...mapping.matchAll(new RegExp(`^${' '.repeat(indentation)}${key}:\\s*(.*?)\\s*$`, 'gm'))].map(m => m[1]);
}

// #7382: the guard reads keys by their written text, so a YAML merge key (`<<`) or an alias (`*name`) would add or
// override keys it cannot see (`<<: *off` over `x-off: &off {disable: true}`). Refuse either in a mapping it reads.
// The mapping is tokenised first, so a comment (`# ... *x`) and the inside of a quoted string (the healthcheck command,
// a note) are not read as structure; a quoted `"<<"` key still is a merge key. A quote opens a string only where a YAML
// node starts (the line start, or after `:`, `-`, `?`, `,`, `[` or `{`): the apostrophe in the plain scalar `it's` is
// text. An unterminated quote fails loudly. Newlines inside a quoted string are kept, so line numbers still line up.
// An alias is `*name` where a node starts too, with an optional tag (`!!str *x`): `rm -rf *tmp` in a plain scalar is text.
const NODE_START = /(^|\n|[[{,])[ \t]*$|:[ \t]+$|(^|\n|[ \t])[?-][ \t]+$/;
// #7495: a tag (`!!str`) or an anchor (`&a`), in any order, may sit between the node start and its quote or block scalar.
// A verbatim tag (`!<tag:a,b>`) may hold a comma or a bracket.
const DECORATIONS = /(?<=^|[\s[{,])(?:!<[^>\s]*>|![^\s,\]}]*|&[^\s,\]}]+)[ \t]+/g;
// #7554: inside a flow collection a colon right after a quoted key needs no space (`{"a":[1]`, `{"a":"b"`, JSON style), so the
// value starts there too. `out` holds a quoted key as `""` by then. Outside a flow collection the colon needs its space.
const JSON_KEY_COLON = /(^|\n|[[{,])[ \t]*(?:(?:![^\s,\]}]*|&[^\s,\]}]+)[ \t]+)*""\n*[ \t]*:$/;
// #7592: the same tags and anchors may follow a quoted key's unspaced colon (`{"a":!!str "x # y"`, `{"a":&z "x # y"`), where no
// space stands before them, so DECORATIONS does not see them. They are dropped for the quoted-key test only.
const JSON_VALUE_DECORATIONS = /(?<=:)(?:(?:!<[^>\s]*>|![^\s,\]}]*|&[^\s,\]}]+)[ \t]+)+$/;
const atNodeStart = (out, inFlow = false) => {
  const bare = out.replace(new RegExp(`(?:${DECORATIONS.source})+$`), '');
  return NODE_START.test(bare) || (inFlow && JSON_KEY_COLON.test(bare.replace(JSON_VALUE_DECORATIONS, '')));
};
// #7537: what a finished block line says about the plain scalar the lines below may continue. A plain scalar starts after
// `key: text`, `"key": text`, `key: !!str text`, `- text` or on the line after `key:`; a quote on a deeper line is text.
const LEADING_PROPERTIES = /^(?:(?:!<[^>\s]*>|![^\s]*|&[^\s]+)(?:[ \t]+|$))+/;
// Where a plain scalar may start: not at an indicator, and not at `-`, `?` or `:` followed by a space.
const isPlainStart = text => text !== '' && !/^(?:[[\]{},"'|>*#%@`]|[-?:](?:[ \t]|$))/.test(text);
function classify(line) {
  const prefix = /^[ \t]*(?:[-?][ \t]+)*/.exec(line)[0];
  const rest = line.slice(prefix.length).trimEnd();
  const item = prefix.search(/[-?][ \t]+$/); // the column of the last `-` or `?`, or -1
  const key = /^(.*?):(?:[ \t]+|$)(.*)$/.exec(rest);
  if (key && (key[1].startsWith('""') || isPlainStart(key[1]))) {
    const value = key[2].replace(LEADING_PROPERTIES, '').trim();
    if (value === '') return { open: prefix.length }; // the value starts on a later line, or is a nested node
    return isPlainStart(value) ? { plain: prefix.length } : {};
  }
  const text = rest.replace(LEADING_PROPERTIES, '');
  if (!isPlainStart(text)) return {};
  return item >= 0 ? { plain: item } : { bare: true };
}
const lineIndent = line => line.match(/^[ \t]*/)[0].length;
// `where` and the line of the opening quote are named in the refusal; none of the YAML text is.
function structure(mapping, where = 'the mapping') {
  let out = '';
  // The flow collections open at this point, innermost last: `[` or `{` where a node starts (a bracket in plain text is not
  // one). A closer ends the innermost one only if it is that one's own (`{a:[1]}`: the `]` is text, #7554).
  const flow = [];
  let plain = null; // the key column of the plain scalar the lines below continue, or null
  let open = null; // the column of a `key:` whose value may start on the next line, or null
  let lineDepth = 0; // flow depth where the current line began
  const startOfLine = () => out.slice(out.lastIndexOf('\n') + 1);
  for (let i = 0; i < mapping.length; i++) {
    const c = mapping[i];
    if (c === '\n') {
      const line = startOfLine();
      // A line that begins or ends inside a flow collection is no plain `key: value` of the block structure.
      if (flow.length > 0 || lineDepth > 0) { plain = null; open = null; }
      else if (line.trim()) {
        const kind = classify(line);
        const indent = lineIndent(line);
        const continues = plain !== null && indent > plain;
        const pending = open;
        open = kind.open ?? null;
        if (kind.plain !== undefined) plain = kind.plain;
        else if (kind.bare && pending !== null && indent > pending) plain = pending;
        else if (!continues) plain = null;
      }
      lineDepth = flow.length;
      out += c;
    } else if (c === '#' && (i === 0 || /\s/.test(mapping[i - 1]))) {
      while (i < mapping.length && mapping[i] !== '\n') i++;
      i--; // the newline itself is handled by the first branch, so the line state sees this line
    } else if ((c === '[' || c === '{') && atNodeStart(out, flow.length > 0)) {
      flow.push(c);
      out += c;
    } else if ((c === ']' || c === '}') && flow[flow.length - 1] === (c === ']' ? '[' : '{')) {
      flow.pop();
      out += c;
    } else if ((c === '|' || c === '>') && atNodeStart(out) && /^[+\-1-9]{0,2}[ \t]*(#[^\n]*)?(\r?\n|$)/.test(mapping.slice(i + 1))) {
      // A block scalar: its body (the lines indented deeper than the key) is text, not structure. Newlines are kept.
      // The parent's column: the key's for `- k: |`, the dash's for a bare `- |` (a body there is indented past the dash).
      const line = startOfLine();
      const prefix = line.replace(/^([ \t]*(?:[-?][ \t]+)*).*$/, '$1');
      // A key's colon is followed by a space (`k: |`); a colon inside a tag (`- !local:tag |`) is not a key (#7554).
      const key = /:[ \t]/.test(line.slice(prefix.length)) ? prefix.length : prefix.search(/[-?][ \t]+$/) >= 0 ? prefix.search(/[-?][ \t]+$/) : lineIndent(line);
      out += c;
      plain = null; // a block scalar is no plain scalar, and ends the one the lines above began
      open = null;
      i = mapping.indexOf('\n', i);
      if (i === -1) break;
      while (true) {
        const end = mapping.indexOf('\n', i + 1);
        const line = mapping.slice(i + 1, end === -1 ? mapping.length : end);
        if (line.trim() && lineIndent(line) <= key) break;
        out += '\n';
        i = end === -1 ? mapping.length : end;
        if (end === -1) break;
      }
      i--;
    } else if ((c === '"' || c === "'") && atNodeStart(out, flow.length > 0) && !(plain !== null && /^[ \t]*$/.test(startOfLine()) && startOfLine().length > plain)) {
      const opened = mapping.slice(0, i).split('\n').length;
      let text = '';
      let closed = false;
      for (i++; i < mapping.length; i++) {
        if (c === '"' && mapping[i] === '\\') { text += mapping[i] + (mapping[i + 1] ?? ''); i++; continue; }
        if (mapping[i] === c) { if (c === "'" && mapping[i + 1] === "'") { text += "''"; i++; continue; } closed = true; break; }
        text += mapping[i];
      }
      assert.ok(closed, `${where} has an unterminated quoted string opened at line ${opened}, so the guard cannot read it`);
      out += (text === '<<' ? '<<' : '""') + text.replace(/[^\n]/g, '');
    } else out += c;
  }
  return out.replace(/\r/g, '');
}

// An alias is also one right after a quoted key's colon with no space (`{"a":*off}`, #7592); `out` holds the key as `""`.
function refuseMergeKeyOrAlias(mapping, where) {
  const written = mapping.replace(/\r/g, '').split('\n');
  structure(mapping, where).split('\n').forEach((line, i) => {
    assert.ok(!/(^|[\s{,])<<\s*:/.test(line), `${where} must not use a YAML merge key (<<): ${written[i]?.trim()}`);
    assert.ok(!/(^[ \t]*|:[ \t]+|-[ \t]+|[[{,][ \t]*|""[ \t]*:[ \t]*)(![^\s,\]}]*[ \t]+)?\*[^\s,\]}]+/.test(line), `${where} must not use a YAML alias (*name): ${written[i]?.trim()}`);
  });
}

function providerHealthcheck(services) {
  const health = block(block(services, 2, 'provider-mock'), 4, 'healthcheck');
  refuseMergeKeyOrAlias(health, 'the provider-mock healthcheck');
  // Compose reads `disable: true` as no healthcheck at all; only an absent or false `disable` keeps it.
  for (const disable of keys(health, 6, 'disable')) assert.equal(disable, 'false', 'provider healthcheck must not disable itself');
  const tests = keys(health, 6, 'test');
  assert.equal(tests.length, 1, 'provider healthcheck must have one test');
  return tests[0];
}

function checkDependency(text) {
  const services = block(text, 0, 'services');
  const provider = block(block(block(services, 2, 'app'), 4, 'depends_on'), 6, 'provider-mock');
  refuseMergeKeyOrAlias(provider, 'the app dependency on provider-mock');
  const conditions = keys(provider, 8, 'condition');
  assert.equal(conditions.length, 1, 'provider-mock dependency must have one condition');
  assert.equal(conditions[0], 'service_healthy', 'provider-mock dependency must be service_healthy');
  // Compose's default is required: true; `required: false` lets the app start without the provider.
  for (const required of keys(provider, 8, 'required')) assert.equal(required, 'true', 'provider-mock dependency must be required');
  assert.match(providerHealthcheck(services), /\S/, 'provider healthcheck must have a test');
}

// The test as `[CMD-SHELL, "<command>"]`; the command's YAML double-quoted escapes (\" and \\) read the same as JSON's.
function healthcheckCommand(text) {
  const test = providerHealthcheck(block(text, 0, 'services'));
  const shell = test.match(/^\[\s*CMD-SHELL\s*,\s*("(?:[^"\\]|\\.)*")\s*\]$/);
  assert.ok(shell, 'provider healthcheck must be one CMD-SHELL command');
  return JSON.parse(shell[1]);
}

function checkReadinessProbe(text) {
  const command = healthcheckCommand(text);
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

// #7382: a YAML merge key (`<<`) or an alias pulls keys in that a line-based read cannot see, so `<<: *off` over
// `x-off: &off {disable: true}` would disable the healthcheck while every check above stays green. The two mappings the
// guard reads must carry neither. The mutations add one line to the real file, as the four above do.
const healthRetries = '      retries: 30\n  app:\n';
const withLine = (extra) => `      retries: 30\n${extra}  app:\n`;
const dependencyCondition = '        condition: service_healthy\n      s3-init:';
Object.assign(mutations, {
  'a merge key in the healthcheck': [healthRetries, withLine('      <<: *off\n'), checkDependency, /merge key/],
  'a quoted merge key in the healthcheck': [healthRetries, withLine('      "<<": *off\n'), checkDependency, /merge key/],
  'an alias value in the healthcheck': [healthRetries, withLine('      retries: *thirty\n'), checkDependency, /alias/],
  'a quoted merge key before a trailing comment that holds a quote': [healthRetries, withLine('      "<<": *off # "x"\n'), checkDependency, /merge key/],
  'a merge key before a trailing comment': [healthRetries, withLine("      <<: *off # it's disabled\n"), checkDependency, /merge key/],
  'an alias value before a trailing comment': [healthRetries, withLine('      interval: *fast # "fast"\n'), checkDependency, /alias/],
  'a merge key after a plain scalar that holds an apostrophe': [healthRetries, withLine("      note: it's fine\n      <<: *off\n"), checkDependency, /merge key/],
  'a merge key after a block scalar line with an odd apostrophe': [healthRetries, withLine("      note: |\n        don't\n      <<: *off\n"), checkDependency, /merge key/],
  'an alias alone on an indented line': [healthRetries, withLine('      thirty:\n        *thirty\n'), checkDependency, /alias/],
  'a tagged alias': [healthRetries, withLine('      note: !!str *x\n'), checkDependency, /alias/],
  'an alias as a list item': [healthRetries, withLine('      list:\n        - *x\n'), checkDependency, /alias/],
  'a merge key in a flow mapping': [healthRetries, withLine('      inline: {a: 1, <<: *x}\n'), checkDependency, /merge key/],
  'a merge key after a flow comma': [healthRetries, withLine('      inline: {a: 1,<<: x}\n'), checkDependency, /merge key/],
  'an unterminated quoted string': [healthRetries, withLine('      note: "open\n'), checkDependency, /unterminated/],
  'a merge key in the provider dependency': [dependencyCondition, dependencyCondition.replace('      s3-init:', '        <<: *dep\n      s3-init:'), checkDependency, /merge key/],
  'a merge key read by the healthcheck command check': [healthRetries, withLine('      <<: *off\n'), checkReadinessProbe, /merge key/],
});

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

test('#7382: the issue\'s x-off merge key over a disabling anchor is rejected', () => {
  const anchored = mutate(source, 'services:\n', 'x-off: &off {disable: true}\nservices:\n');
  assert.throws(() => checkDependency(mutate(anchored, healthRetries, withLine('      <<: *off\n'))), /merge key/);
});

test('#7382: a comment or a quoted string that merely shows << or * is not a merge key or alias', () => {
  checkDependency(mutate(source, healthRetries, withLine('      # <<: *off\n')));
  const probe = mutate(source, "node -e", "node -e \\\"// <<: *off\\\" -e");
  assert.ok(healthcheckCommand(probe).includes('// <<: *off'), 'the quoted text must land in the provider-mock healthcheck command');
  checkReadinessProbe(probe);
});

test('#7382: text that only looks like a merge key or alias in a mapping still passes', () => {
  // A trailing comment, a plain scalar that holds `*`, and a quoted `<<` value are not YAML merge keys or aliases.
  for (const extra of ['      retries: 30 # see *x and <<: y\n', '      note: rm -rf *tmp\n', '      note: "<<: *off"\n', "      note: 'it''s <<: *off'\n"]) {
    const mutated = mutate(source, healthRetries, withLine(extra));
    assert.ok(mutated.includes(extra.trimEnd()), 'the line must land in the file');
    checkDependency(mutated);
  }
});

test('#7382: the control line lands in the provider-mock healthcheck, so the passing cases above read it', () => {
  const mutated = mutate(source, healthRetries, withLine('      <<: *off\n'));
  assert.throws(() => checkDependency(mutated), /merge key/);
});

test('#7382: the refusal prints the line as written, not the tokenised one', () => {
  const mutated = mutate(source, healthRetries, withLine('      "<<": *off # "x"\n'));
  assert.throws(() => checkDependency(mutated), /"<<": \*off # "x"/);
});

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
  const command = healthcheckCommand(source);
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

// #7495: the tokenizer's known gaps, read against the functions above (not a full YAML parser; the node-regressions lane has no
// install, so `yaml` is not importable). Each fixture is a mapping as the guard reads it.
const WHERE = 'the provider-mock healthcheck';
const refuses = (mapping, pattern) => assert.throws(() => refuseMergeKeyOrAlias(mapping, WHERE), pattern);
const accepts = mapping => assert.doesNotThrow(() => refuseMergeKeyOrAlias(mapping, WHERE));

test('#7495 gap 1: a tag or an anchor before a quote still reads the string, so a # inside it hides nothing', () => {
  refuses('    inline: {n: !!str "x # y", <<: *off}', /merge key/);
  refuses("    inline: {n: &a 'x # y', <<: *off}", /merge key/);
  refuses('    inline: {n: &a !!str "x # y", <<: *off}', /merge key/);
  refuses('    inline: {n: !!str "x # y", z: *off}', /alias/);
  // Controls: the same shapes without a merge key or alias pass, and the untagged form is refused as before.
  accepts('    inline: {n: !!str "x # y"}');
  accepts("    inline: {n: &a 'x # y'}");
  refuses('    inline: {n: "x # y", <<: *off}', /merge key/);
});

test('#7495 gap 2: quote-looking text in a block or multi-line plain scalar does not open a string', () => {
  // A line-leading quote in one block scalar, closed by the next one's, used to swallow the merge key between them.
  refuses('    a: |\n      "\n    <<: *off\n    b: |\n      "', /merge key/);
  refuses('    a: first\n      "x\n    <<: *off\n    b: second\n      y"', /merge key/);
  // A lone leading quote in a block scalar is text, not an unterminated string.
  accepts('    a: |\n      "just one');
  accepts('    a: >-\n      it is a "\n    b: 1');
  // Text in a scalar that looks like a merge key or alias is text; the same line outside the scalar is refused.
  accepts('    a: |\n      <<: *off\n    b: 1');
  refuses('    a: |\n      text\n    <<: *off', /merge key/);
});

test('#7495 gap 3: an unterminated quote names the mapping and the line, and quotes none of the YAML', () => {
  let message = '';
  try { refuseMergeKeyOrAlias('    ok: 1\n    note: "zzq\n    x: 1', WHERE); } catch (error) { message = error.message; }
  assert.match(message, /unterminated quoted string/);
  assert.match(message, /the provider-mock healthcheck/);
  assert.match(message, /line 2/);
  assert.doesNotMatch(message, /zzq|x: 1/);
});

test('#7495 review: a block scalar under a sequence item ends at the key\'s column, not the dash\'s', () => {
  refuses('    list:\n      - k: |\n          text\n        <<: *off', /merge key/);
  refuses('    list:\n      - k: |\n          text\n        z: *off', /alias/);
  accepts('    list:\n      - k: |\n          <<: *off\n        z: 1');
});

test('#7495 review: the plain-scalar skip does not apply inside a multi-line flow collection', () => {
  refuses('    inline: {\n      a: 1,\n        "x # y": 2, <<: *off }', /merge key/);
  refuses("    inline: {\n      a: 1,\n        'x # y': *off }", /alias/);
  refuses('    inline: [\n      a: 1,\n        "x # y", *off ]', /alias/);
  accepts('    inline: {\n      a: 1,\n        "x # y": 2 }');
});

test('#7495 review 2: a bare `- |` block scalar ends at the dash\'s column', () => {
  refuses('    list:\n      - |\n        "\n    <<: *off\n    other:\n      - |\n        "', /merge key/);
  refuses('    list:\n      - !!str |\n        "\n    <<: *off\n    other:\n      - |\n        "', /merge key/);
  accepts('    list:\n      - |\n        <<: *off\n      - x');
});

test('#7495 review 2: a bracket that is plain text does not count as an open flow collection', () => {
  // A stray `}` in a plain scalar must not close the flow collection below it (the multi-line flow case stays refused) ...
  refuses('    a: foo}\n    b: {\n      c: 1,\n        "x # y": 2, <<: *off }', /merge key/);
  // ... and a stray `{` or `[` must not switch the plain-continuation skip off for the rest of the mapping.
  refuses('    a: foo{\n    b: first\n      "x\n    <<: *off\n    c: second\n      y"', /merge key/);
  refuses('    a: foo[\n    b: first\n      "x\n    <<: *off\n    c: second\n      y"', /merge key/);
});

// #7537: the forms #7495 left open. Each `refuses` case would pass today only if a quote in a scalar's continuation line
// swallowed the merge key or alias below it; the controls keep a real quoted key or string read as structure.
const SWALLOWED = (first, second) => `${first}\n      "x\n    <<: *off\n    z: ${second}\n      y"`;

test('#7537: a quote line after a multi-line plain scalar is text, whatever form the scalar starts in', () => {
  refuses(SWALLOWED('    "a": first', 'second'), /merge key/);
  refuses(SWALLOWED("    'a': first", 'second'), /merge key/);
  refuses(SWALLOWED('    a: !!str first', 'second'), /merge key/);
  refuses(SWALLOWED('    a: &x first', 'second'), /merge key/);
  refuses(SWALLOWED('    a: !!str &x first', 'second'), /merge key/);
  // A pin, not a newly fixed form: green before #7537 too, because the old `PLAIN_VALUE` already took a `-x` value (#7588).
  refuses(SWALLOWED('    a: -x', 'second'), /merge key/);
  refuses(SWALLOWED('    a:b: first', 'second'), /merge key/);
  refuses('    list:\n      - first\n        "x\n    <<: *off\n    other:\n      - second\n        y"', /merge key/);
  refuses('    list:\n      - !!str first\n        "x\n    <<: *off\n    other:\n      - second\n        y"', /merge key/);
  refuses('    a:\n      first\n      "x\n    <<: *off\n    z: second\n      y"', /merge key/);
  refuses('    a: !!str\n      first\n      "x\n    <<: *off\n    z: second\n      y"', /merge key/);
});

test('#7537: a real quoted key or string next to those forms is still read as structure', () => {
  refuses('    "a": first\n    "x # y": *off', /alias/);
  refuses('    a: !!str first\n    "x # y": *off', /alias/);
  refuses('    a: -x\n    "x # y": *off', /alias/);
  refuses('    a:b: first\n    "x # y": *off', /alias/);
  refuses('    list:\n      - first\n      - "x # y": *off', /alias/);
  refuses('    a:\n      "x # y": *off', /alias/);
  refuses('    a:\n      "x # y"\n    "z # w": *off', /alias/);
  refuses('    a:\n      first\n    "x # y": *off', /alias/);
  accepts('    "a": first\n      "x\n    b: 1\n      y"');
  accepts('    a:\n      "x # y": 1');
});

test('#7537: a verbatim tag that holds a comma still reads the string after it', () => {
  refuses('    inline: {n: !<tag:a,b> "x # y", <<: *off}', /merge key/);
  refuses("    inline: {n: &a !<tag:a,b> 'x # y', <<: *off}", /merge key/);
  refuses('    inline: {n: !<tag:a,b> "x # y", z: *off}', /alias/);
  accepts('    inline: {n: !<tag:a,b> "x # y"}');
});

test('#7537: a block scalar ends a plain scalar the lines above it began', () => {
  refuses('    a: first\n      b: |\n        text\n      "x # y": *off', /alias/);
  refuses('    a:\n      first\n      b: |\n        text\n      "x # y": *off', /alias/);
});

test('#7537: a refusal names the line of the whole file, not of the mapping', () => {
  const lineOf = (text, needle) => text.split('\n').findIndex(line => line.includes(needle)) + 1;
  const message = check => { try { check(); } catch (error) { return error.message; } return ''; };
  const inHealthcheck = mutate(source, healthRetries, withLine('      note: "open\n'));
  const health = message(() => checkDependency(inHealthcheck));
  assert.match(health, /unterminated quoted string/);
  assert.match(health, new RegExp(`line ${lineOf(inHealthcheck, 'note: "open')}\\b`));
  const inDependency = mutate(source, dependencyCondition, dependencyCondition.replace('      s3-init:', '        note: "open\n      s3-init:'));
  const dependency = message(() => checkDependency(inDependency));
  assert.match(dependency, /app dependency on provider-mock/);
  assert.match(dependency, new RegExp(`line ${lineOf(inDependency, 'note: "open')}\\b`));
  assert.doesNotMatch(health + dependency, /open\b.*\n|note:/);
});

// #7554: an opener that follows a quoted key with no space (`{"a":[1]`, JSON style) is still an opener, a closer that
// matches no opener is text (`{a:[1]}`), and a colon inside a tag (`- !local:tag |`) is not a key.
// Each fixture below puts a quote with a `#` in it after a line the tokenizer must still know is inside a flow collection
// (or, for the block scalars, after a body it must still know is text): if the depth or the column is wrong, the quote is
// not read as a string, its `#` hides the rest of the line, and a `<<: *off` after it passes.
test('#7554 gap 1: an unspaced `[` or `{` after a quoted key keeps the flow depth, so the `]` does not close the outer level', () => {
  refuses('    inline: {\n      "a":[1],\n      b: x,\n        "y # z": 2, <<: *off }', /merge key/);
  refuses('    inline: {\n      "a":{"c":1},\n      b: x,\n        "y # z": 2, <<: *off }', /merge key/);
  refuses('    inline: [\n      "a":[1],\n      b: x,\n        "y # z", *off ]', /alias/);
  accepts('    inline: {\n      "a":[1],\n      b: x,\n        "y # z": 2 }');
  accepts('    inline: {"a":[1],"b":{"c":"d"}}');
});

test('#7554 gap 1: a quote right after a quoted key\'s colon is a string, so its # hides nothing', () => {
  refuses('    inline: {"a":"x # y", <<: *off}', /merge key/);
  refuses("    inline: {'a':'x # y', <<: *off}", /merge key/);
  accepts('    inline: {"a":"x # y"}');
  accepts("    inline: {'a':'x # y', b: 1}");
});

test('#7554 gap 1: a closer that matches no opener is text, so `{a:[1]}` closes only at its `}`', () => {
  // `a:[1]`: after a plain key the `[` is text, and so is its `]`; it must not lower the depth of the `{` around it.
  refuses('    inline: {a:[1],\n      b: x,\n        "y # z": 2, <<: *off }', /merge key/);
  refuses('    inline: {a: x],\n      b: y,\n        "y # z": 2, <<: *off }', /merge key/);
  accepts('    inline: {a:[1],\n      b: x,\n        "y # z": 2 }');
});

test('#7554 gap 1: an unspaced colon opens nothing outside a flow collection', () => {
  // Block context: `"a":[1]` is not a quoted key with a flow value, so nothing is a flow collection and the quote below is
  // still plain-scalar text.
  accepts('    a: x\n      "q:[1]\n    b: y"');
  // Were `[` an opener there, its depth would stay open and read the `"q` below as a string, hiding the merge key.
  refuses('    "k":[1\n    a: x\n      "q\n    <<: *off\n    b: y\n      z"', /merge key/);
});

test('#7554 gap 2: a colon inside a tag is not the key of a sequence item with a block scalar', () => {
  // `- !local:tag |`: the block scalar's parent is the dash, so a body indented past the dash (even to the tag's column) is text.
  accepts('    list:\n      - !local:tag |\n        <<: *off\n      - x');
  refuses('    list:\n      - !local:tag |\n          text\n      - *off', /alias/);
  refuses('    list:\n      - !local:tag |\n        "\n    <<: *off\n    other:\n      - |\n        "', /merge key/);
  // A real key keeps the key's column, tagged or not.
  refuses('    list:\n      - k: !local:tag |\n          text\n        <<: *off', /merge key/);
  accepts('    list:\n      - k: !local:tag |\n          <<: *off\n        z: 1');
});

// #7592: the unspaced forms #7554 left open. After a quoted key's colon with no space, a tag or an anchor before the quote
// still reads the string (so its `#` hides nothing), and an alias is an alias (`{"a":*off}`), as with the space.
test('#7592: an unspaced alias after a quoted key is refused, as the spaced one is', () => {
  refuses('    inline: {"a":*off}', /alias/);
  refuses("    inline: {'a':*off}", /alias/);
  refuses('    inline: {"a":!!str *off}', /alias/);
  refuses('    inline: {"a": *off}', /alias/);
  accepts('    inline: {"a":"b"}');
});

test('#7592: a tag or an anchor after a quoted key\'s unspaced colon still reads the string, so its # hides nothing', () => {
  refuses('    inline: {"a":!!str "x # y", <<: *off}', /merge key/);
  refuses('    inline: {"a":&z "x # y", <<: *off}', /merge key/);
  refuses('    inline: {"a":&z !!str "x # y", <<: *off}', /merge key/);
  refuses("    inline: {'a':!!str 'x # y', <<: *off}", /merge key/);
  refuses('    inline: {"a":!<tag:a,b> "x # y", <<: *off}', /merge key/);
  // The spaced forms stay refused, and the same shapes with no merge key or alias pass.
  refuses('    inline: {"a": !!str "x # y", <<: *off}', /merge key/);
  refuses('    inline: {"a": &z "x # y", <<: *off}', /merge key/);
  accepts('    inline: {"a":!!str "x # y"}');
  accepts('    inline: {"a":&z "x # y", "b":&y 2}');
});

test('#7592: outside a flow collection an unspaced colon still opens nothing, tagged or not', () => {
  accepts('    a: x\n      "q:!!str\n    b: y"');
  accepts('    a: x\n      "q:&z\n    b: y"');
});

test('#7592: the current compose.yaml passes the guard, on LF and on CRLF', () => {
  for (const text of [source, source.replace(/\r?\n/g, '\r\n')]) {
    assert.doesNotThrow(() => checkDependency(text));
    assert.doesNotThrow(() => checkReadinessProbe(text));
  }
});
