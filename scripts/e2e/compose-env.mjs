// #6051: a dependency-free reader of one Compose service's `environment`, for the Node-only CI lane (no Docker, no
// installed packages). It reads the subset of YAML the stack's compose.yaml uses, found by structure rather than by a
// fixed indentation: the top-level `services` mapping, the named service directly under it, and that service's own
// `environment` block, in mapping form (`KEY: value`) or list form (`- KEY=value`), with comments, blank lines and
// single- or double-quoted values.
//
// Anything outside that subset which could change what the service's environment holds is REFUSED with an assertion,
// never guessed at: anchors, aliases, merge keys, tags, block scalars, flow collections, `env_file`, `extends`, a key
// with no value (Compose would take it from the shell), a plain null, boolean, number or date (Compose would not keep
// it as written), a mapping separator in a plain value, whitespace other than space and tab, a double-quoted escape
// JSON does not share with YAML, duplicates, tabs in indentation and a second document. Override
// files are out of its reach by design: stack.sh always names the file with --file, so Compose loads no
// compose.override.yaml (provider-compose.test.mjs pins that).
import assert from 'node:assert/strict';

/** The service's environment as a Map of name to the raw (uninterpolated) value. */
export function serviceEnvironment(source, service) {
  const lines = meaningfulLines(source);

  const services = onlyKey(children(lines, -1), 'services', 'top-level services');
  assert.equal(services.value, '', 'services must be a block mapping');
  const app = onlyKey(children(lines, services.index), service, `${service} service`);
  assert.equal(app.value, '', `services.${service} must be a block mapping`);

  const appKeys = children(lines, app.index);
  for (const refused of ['env_file', 'extends']) {
    assert.ok(!appKeys.some((k) => k.key === refused), `services.${service}.${refused} is outside this reader's scope`);
  }
  const environment = onlyKey(appKeys, 'environment', `${service} environment`);
  assert.equal(environment.value, '', `services.${service}.environment must be a block (no anchor, alias or flow form)`);

  const entries = block(lines, environment.index);
  assert.ok(entries.length > 0, `services.${service}.environment is empty`);
  for (const l of entries) {
    assert.equal(l.indent, entries[0].indent, `line ${l.n}: a nested or continued environment line is refused (multi-line values are outside this reader's scope)`);
  }
  const listForm = entries[0].text.startsWith('- ');
  const values = new Map();
  for (const entry of entries) {
    assert.equal(entry.text.startsWith('- '), listForm, `line ${entry.n}: environment mixes the list and mapping forms`);
    let name, value;
    if (listForm) {
      const item = scalar(entry.text.slice(2), entry.n);
      const eq = item.indexOf('=');
      assert.ok(eq > 0, `line ${entry.n}: a list entry without "=" takes its value from the shell; refused`);
      [name, value] = [item.slice(0, eq), item.slice(eq + 1)];
    } else {
      const m = /^([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/.exec(entry.text);
      assert.ok(m, `line ${entry.n}: not a KEY: value entry (merge keys and complex keys are refused)`);
      assert.ok(m[2] !== undefined && m[2] !== '', `line ${entry.n}: ${m[1]} has no value, so Compose would take it from the shell; refused`);
      [name, value] = [m[1], scalar(m[2], entry.n)];
    }
    assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/, `line ${entry.n}: not an environment variable name`);
    assert.equal(values.has(name), false, `duplicate ${service} environment key ${name}`);
    values.set(name, value);
  }
  return values;
}

export const appEnvironment = (source) => serviceEnvironment(source, 'app');

/** Non-blank lines with comments removed: { n (1-based line number), indent, text }. */
function meaningfulLines(source) {
  const out = [];
  source.split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1;
    assert.ok(!/^(---|\.\.\.)(\s|$)/.test(raw) || out.length === 0, `line ${n}: a second YAML document is refused`);
    if (/^(---|\.\.\.)(\s|$)/.test(raw)) return;
    const indent = /^ */.exec(raw)[0].length;
    assert.ok(raw[indent] !== '\t', `line ${n}: a tab in indentation is refused`);
    // YAML separates with space and tab only; JavaScript's \s and trim() also take a no-break space, a BOM and the
    // like, which in YAML are part of the value. Refused, so that below \s means exactly what YAML means.
    const odd = /[^\S \t]/u.exec(raw);
    assert.ok(!odd, `line ${n}: whitespace other than space and tab (U+${odd?.[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}) is refused`);
    const text = stripComment(raw.slice(indent)).trimEnd();
    if (text !== '') out.push({ n, indent, text });
  });
  return out;
}

/**
 * Cut a `#` comment that starts the line or follows whitespace, outside quotes. A quote opens a quoted scalar only where
 * one can start: the line's start, after `key: ` or after `- `. Inside a plain scalar (`A: foo "bar # baz"`) a quote is
 * an ordinary character, so the `#` after it still starts a comment, as Compose reads it (flow collections, the other
 * place a quoted scalar starts, are refused).
 */
function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === '"' && c === '\\') { i += 1; continue; }
    if (quote) { if (c === quote) quote = null; continue; }
    if ((c === '"' || c === "'") && /^(?:-\s+)?(?:[^\s#'"][^#'"]*:\s+)?$/.test(text.slice(0, i))) quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

/** The lines nested under lines[parent] (all lines when parent is -1): until a line at or above its indentation. */
function block(lines, parent) {
  const floor = parent < 0 ? -1 : lines[parent].indent;
  const out = [];
  for (let i = parent + 1; i < lines.length && lines[i].indent > floor; i += 1) out.push({ ...lines[i], index: i });
  if (out.length > 0) {
    const width = out[0].indent;
    for (const l of out) assert.ok(l.indent >= width, `line ${l.n}: indentation is less than its block's first line`);
  }
  return out;
}

/** The mapping keys directly under lines[parent]: { key, value (raw text after the colon), index, n }. */
function children(lines, parent) {
  const body = block(lines, parent);
  if (body.length === 0) return [];
  const width = body[0].indent;
  return body.filter((l) => l.indent === width).map((l) => {
    const m = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(l.text);
    assert.ok(m, `line ${l.n}: expected a "key:" mapping entry, got ${JSON.stringify(l.text)}`);
    return { key: m[1], value: m[2] ?? '', index: l.index, n: l.n };
  });
}

function onlyKey(keys, key, what) {
  const found = keys.filter((k) => k.key === key);
  assert.ok(found.length > 0, `${what} is missing`);
  assert.equal(found.length, 1, `duplicate ${what} (lines ${found.map((k) => k.n).join(', ')})`);
  return found[0];
}

/** One flow scalar: plain, 'single' ('' escapes ') or "double" (JSON escapes). Anything YAML would read otherwise is refused. */
function scalar(raw, n) {
  const text = raw.trim();
  if (text.startsWith("'")) {
    assert.match(text, /^'(?:[^']|'')*'$/, `line ${n}: unterminated single-quoted value`);
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"')) {
    assert.match(text, /^"(?:[^"\\]|\\.)*"$/, `line ${n}: unterminated double-quoted value`);
    // JSON's escapes mean the same in YAML; YAML's others (\e, \x41, \N, ...) and raw control characters are refused.
    try {
      return JSON.parse(text);
    } catch (error) {
      assert.fail(`line ${n}: ${text} has an escape or control character this reader does not share with YAML; refused (${error.message})`);
    }
  }
  assert.ok(!/^[&*!|>{[@`%]/.test(text), `line ${n}: ${JSON.stringify(text)} is an anchor, alias, tag, block scalar or flow value; refused`);
  // `: ` (or a final `:`) in a plain value makes it a mapping in YAML (`- A=one: two`) or an error (`A: one: two`).
  assert.ok(!/:(?:\s|$)/.test(text), `line ${n}: ${JSON.stringify(text)} has a mapping separator (": " or a final ":"), so YAML would not read it as one string; quote it`);
  // A plain null, boolean, number or date is not the string as written: Compose takes a null from the shell and
  // rewrites the others (`True` to `true`, `0x1A` to `26`). Such a value must be quoted to be read here. Only whole
  // forms count: `127.0.0.1` and `2026-release` are strings.
  assert.ok(!TYPED_PLAIN.some((form) => form.test(text)), `line ${n}: ${JSON.stringify(text)} is a plain null, boolean, number or date, which Compose does not keep as written; quote it`);
  return text;
}

/** Plain scalars YAML 1.1 or 1.2 reads as something other than the string as written (YAML 1.1 forms included). */
const TYPED_PLAIN = [
  /^(?:~|null|Null|NULL|y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/,
  /^[-+]?[0-9][0-9_]*$/, // any run of digits: decimal, YAML 1.1 octal (010), and 08 or 09, which Go's YAML reads as a float
  /^[-+]?0o[0-7_]+$/, // octal
  /^[-+]?0x[0-9a-fA-F_]+$/, // hexadecimal
  /^[-+]?0b[01_]+$/, // binary
  /^[-+]?(?:[0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*)(?:[eE][-+]?[0-9]+)?$/, // float with a point and a digit (.5, 1., 1.0e3; not . or .e3)
  /^[-+]?[0-9][0-9_]*[eE][-+]?[0-9]+$/, // float with an exponent only (1e3)
  /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/, // YAML 1.1 sexagesimal (190:20:30)
  /^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/,
  /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)?$/, // timestamp
];
