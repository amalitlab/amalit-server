import { describe, expect, it } from 'vitest';
import { locateIncludeTags, locateLiteralIncludeTags, maskCode } from './parseIncludeTags.js';

// One document, written with LF and with each other line ending, must give one result: a fence, an indented block and an inline span
// hold their lines the same way whatever ends the lines (every renderer reads CRLF, LF and a lone CR as a line end).
const ENDINGS: Array<[string, string]> = [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']];
const doc = (lines: string[], end: string): string => lines.join(end);
const targets = (text: string): string[] => locateIncludeTags(text).map((t) => t.target);

const SHAPES: Array<[string, string[], string[]]> = [
  ['a fence with a blank line in it', ['```', 'a', '', '{{> docs:inside }}', '```', '{{> docs:after }}'], ['docs:after']],
  ['a fence with only the tag in it', ['```', '{{> docs:inside }}', '```', '{{> docs:after }}'], ['docs:after']],
  ['a tilde fence with a blank line', ['~~~ text', '', '{{> docs:inside }}', '~~~', '{{> docs:after }}'], ['docs:after']],
  ['a longer fence closed by a longer run', ['````', '```', '', '{{> docs:inside }}', '````', '{{> docs:after }}'], ['docs:after']],
  ['a fence that is never closed', ['```', '', '{{> docs:inside }}', '', '{{> docs:more }}'], []],
  ['a fence indented three spaces', ['   ```', '', '{{> docs:inside }}', '   ```', '{{> docs:after }}'], ['docs:after']],
  ['an indented block after a blank line', ['text', '', '    {{> docs:inside }}', '', '{{> docs:after }}'], ['docs:after']],
  ['a tab-indented block after a blank line', ['text', '', '\t{{> docs:inside }}', '{{> docs:after }}'], ['docs:after']],
  ['an inline span that wraps a line', ['`one', '{{> docs:inside }}', 'two` {{> docs:after }}'], ['docs:after']],
  ['an inline span that does not cross a blank line', ['a ` b', '', '{{> docs:real }} c ` d'], ['docs:real']],
  ['a backtick span does not reach into a fence that opens on a later line, so the tag before the fence is a tag', ['`{{> docs:a }}', '```', '`'], ['docs:a']],
  ['a tag whose body crosses a line end (the next line indented, but not a code block)', ['{{>', '    docs:a }}'], ['docs:a']],
  ['a tag whose body crosses a blank line', ['{{> docs:a', '', '}}'], ['docs:a']],
  ['an include tag in plain text', ['{{> docs:plain }}', '', '{{> docs:next }}'], ['docs:plain', 'docs:next']],
];

describe('the code mask reads a line end the same whether it is LF, CRLF or a lone CR', () => {
  describe.each(SHAPES)('%s', (_name, lines, expected) => {
    it.each(ENDINGS)('%s gives the LF result', (_label, end) => {
      expect(targets(doc(lines, end))).toEqual(expected);
      expect(targets(doc(lines, end))).toEqual(targets(doc(lines, '\n')));
    });
    it.each(ENDINGS)('%s keeps the text length and every line end (offsets still line up)', (_label, end) => {
      const text = doc(lines, end);
      const masked = maskCode(text);
      expect(masked).toHaveLength(text.length);
      expect(masked.replace(/[^\r\n]/g, '')).toBe(text.replace(/[^\r\n]/g, ''));
    });
    it.each(ENDINGS)('%s: the literal-include report is the LF report', (_label, end) => {
      const literal = (t: string): string[] => locateLiteralIncludeTags(t).map((l) => l.raw);
      expect(literal(doc(lines, end))).toEqual(literal(doc(lines, '\n')));
    });
  });

  it('a document that mixes line endings is read line by line, each as its own ending', () => {
    const mixed = '```\r\na\n\r\n{{> docs:inside }}\r```\n{{> docs:after }}';
    expect(targets(mixed)).toEqual(['docs:after']);
    const lf = '```\na\n\n{{> docs:inside }}\n```\n{{> docs:after }}';
    expect(targets(mixed)).toEqual(targets(lf));
  });

  it('a closing fence may carry a CR and trailing blanks, as it may an LF', () => {
    expect(targets('```\r\n\r\n{{> docs:inside }}\r\n```  \r\n{{> docs:after }}')).toEqual(['docs:after']);
  });

  it('a backtick in a fence info string is not a fence, in every line ending', () => {
    for (const [, end] of ENDINGS) expect(targets(doc(['``` x`y', '{{> docs:a }}', '```'], end))).toEqual(targets(doc(['``` x`y', '{{> docs:a }}', '```'], '\n')));
  });

  it('the LF result is unchanged (byte for byte)', () => {
    const text = '```\n\n{{> docs:inside }}\n```\n    {{> docs:code }}\n`{{> docs:span }}`\n{{> docs:live }}';
    expect(maskCode(text)).toBe('   \n\n                  \n   \n                    \n                  \n{{> docs:live }}');
  });

  // A lone CR followed by an LF is one CRLF, so two neighbouring ends can fuse into one: such a variant is a different document, not the LF twin.
  const sameLines = (text: string, lf: string): boolean => (text.match(/\r\n|\n|\r/g)?.length ?? 0) === (lf.match(/\n/g)?.length ?? 0);
  /** What a reader takes from a text: its tags and the include-shaped text it reads as code. */
  const read = (t: string): { tags: string[]; literal: string[] } => ({ tags: targets(t), literal: literal(t) });
  const variants = (lf: string, pick: (i: number) => string): string => { let i = 0; return lf.replace(/\n/g, () => pick(i++)); };
  const literal = (t: string): string[] => locateLiteralIncludeTags(t).map((l) => l.raw);

  it('every document of up to 6 symbols (fences, tag, blank, indent) reads the same in CRLF, CR and a mix as in LF', () => {
    const symbols = ['`', '~', '\n', ' ', '{{> a }}', 'x'];
    let checked = 0;
    const walk = (prefix: string[]): void => {
      const lf = prefix.join('');
      for (const text of [variants(lf, () => '\r\n'), variants(lf, () => '\r'), variants(lf, (i) => ['\n', '\r\n', '\r'][i % 3]!)]) {
        if (sameLines(text, lf)) { checked += 1; expect({ lf, text, read: read(text) }).toEqual({ lf, text, read: read(lf) }); }
      }
      if (prefix.length < 6) for (const s of symbols) walk([...prefix, s]);
    };
    walk([]);
    expect(checked).toBeGreaterThan(100_000); // the walk really reached its documents
  }, 120_000);

  it('seeded random documents: the ends of every line chosen at random give the LF result', () => {
    let seed = 0x97;
    const next = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const parts = ['```', '````', '~~~', '~~~ x', '``` a`b', '', '', '    ', '\t', '{{> a }}', '{{> b rev=1 }}', '`', '``', 'text', '  {{> c }}', '    {{> d }}'];
    let checked = 0;
    for (let n = 0; n < 4000; n++) {
      const lines = Array.from({ length: 1 + Math.floor(next() * 12) }, () => parts[Math.floor(next() * parts.length)]!);
      const lf = lines.join('\n');
      const text = variants(lf, () => ['\n', '\r\n', '\r'][Math.floor(next() * 3)]!);
      if (sameLines(text, lf)) { checked += 1; expect(JSON.stringify({ lf, text, read: read(text) })).toBe(JSON.stringify({ lf, text, read: read(lf) })); }
    }
    expect(checked).toBeGreaterThan(1_000);
  }, 120_000);
});
