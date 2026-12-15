/** #6421: marked does not let a `<?>` line interrupt a paragraph, so the `<!<script>` after it opens a raw-text element there only. */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6421', () => {
  it.each(['e\n<?><!<script>', 'e\n<??><!<script>', 'l\n<?><!<textarea>'])('keeps the anchor in every reader: %j', (body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each(['e\n<?x?><!<script>', 'e\n<?>x<!<script>y', 'e\n<??>\n<!<script>'])('also keeps it for the same shape: %j', (body) => {
    expect(losers(body)).toContain('marked');
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Where the PI starts a block (no paragraph above, a blank line above, a container) main's reading holds: nothing moves.
  it.each(['<?><!<script>', 'e\n<?>', 'e\n<?>x', 'e\n\n<?>x<!x>'])('leaves what main keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6421 blind seat (#6709): the bodies the #6022 fixtures lost, line endings as written', () => {
  it.each([
    '<style></script>\r<?<![CDATA[<div/<?></<style><script>',
    '</script>\r<?><?<script><div/<!x<!<textarea>',
    '<!<style>\r<?><!x\r    ]]></title><noscript>',
    '\r<script>\r<?></textarea></b></<script>\r<script>\r',
    'x\r<?><!<script>',
    'x\r\n<?><!<script>',
  ])('keeps the anchor in every reader, idempotent: %j', (body) => {
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6421 blind seat (#6709): where the line is no top-level paragraph continuation', () => {
  // A lone `=` / `---` line, a blank line, a heading, a fence or an HTML block above: the PI is not on a paragraph's continuation line, main's reading holds.
  it.each(['e\n=\n<?><!<script>', 'e\n---\n<?><!<script>', 'e\n\n<?><!<script>', '# h\n<?><!<script>', '<div>\n<?><!<script>', 'e\n```\n<?><!<script>\n```'])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // Inside a block quote the fix does not reach (a container line is not a top-level continuation): marked still loses it, as on main; out of #6421.
  it('a block quote\'s continuation line is left to its own issue (#6714)', () => {
    expect(losers('> e\n> <?><!<script>')).toEqual(['marked']);
    expect(neutraliseBodyEnd('> e\n> <?><!<script>')).toBe('> e\n> <?><!<script>');
    expect(losers(neutraliseBodyEnd('> e\n> <?><!<script>'))).toEqual(['marked']);
  });
  // An indented line is still a continuation (up to three spaces of indent or more: the paragraph goes on).
  it('an indented continuation line is repaired', () => {
    expect(losers('e\n    <?><!<script>')).toContain('marked');
    expect(losers(neutraliseBodyEnd('e\n    <?><!<script>'))).toEqual([]);
  });
});

describe('#6421 blind seat (#6709), second delta: every body the #6022 fixtures dropped, with its LF twin', () => {
  const dropped: Array<[string, string]> = [
    ['<style></script>\r<?<![CDATA[<div/<?></<style><script>', '<style></script>\n<?<![CDATA[<div/<?></<style><script>'],
    ['</script>\r<?><?<script><div/<!x<!<textarea>', '</script>\n<?><?<script><div/<!x<!<textarea>'],
    ["</textarea><noscript>\r<?<?></<script>'\r\nx", "</textarea><noscript>\n<?<?></<script>'\r\nx"],
    ['<!<style>\r<?><!x\r    ]]></title><noscript>', '<!<style>\n<?><!x\n    ]]></title><noscript>'],
    ['\r<script>\r<?></textarea></b></<script>\r<script>\r', '\n<script>\n<?></textarea></b></<script>\n<script>\n'],
    ['</<script><!-> \r<??></b><!<script>', '</<script><!-> \n<??></b><!<script>'],
  ];
  it.each(dropped)('the body and its LF twin both keep the anchor in every reader, idempotent: %j', (body, twin) => {
    for (const b of [body, twin]) {
      const out = neutraliseBodyEnd(b);
      expect(losers(out)).toEqual([]);
      expect(neutraliseBodyEnd(out)).toBe(out);
    }
  });
  // The LF entry-point pin the #6022 suite carried (`x\n<?></<script>`, lost on main): it is fixed here.
  it('x\\n<?></<script> keeps the anchor in every reader', () => {
    expect(losers('x\n<?></<script>')).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd('x\n<?></<script>'))).toEqual([]);
  });
  // An HTML block opened above (raw lines): the PI is no paragraph continuation, so nothing is rewritten.
  it.each(['<table>\n<?><!<script>', '<!-- c -->\n<?><!<script>'])('a raw region above leaves the line as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
