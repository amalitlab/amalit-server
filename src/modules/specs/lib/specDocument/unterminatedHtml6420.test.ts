/** #6420: marked does not end a line-head `<?>` at its own `>` (it wants `?>`), so a later `<!>` is inside a block that never ends. */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6420', () => {
  it.each(['<?><!>', '<?>x<!>', '<?>\n<!>', '<?>\n\n<!>', '<?><!>x\ny'])('keeps the anchor in every reader: %j', (body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each(['<?>', '<?>x', '<?>x<!x>', '<?><?>', '<?>x<!-->', '<?> ?>\n<!>', 'a <?>x<!>', '<!>'])('leaves what main keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6420 delta (local seat, #6614)', () => {
  it.each(['<?>\n```\n<!>\n```', '<?>\n~~~\n<!>\n~~~', '<?>\n```\n<!>'])('a fence among the raw block\'s lines opens none in marked: %j', (body) => {
    expect(losers(body)).toContain('marked');
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['> <?>\n\n<!>', '> <?>\n<!>'])('a <?> in a block quote is no open block for a later <!>: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6420 the repair shape (blind seat, #6614)', () => {
  it.each([
    ['<?><!>', '<?>&lt;!>'],
    ['<?>x<!>', '<?>x&lt;!>'],
    ['<?>\n<!>', '<?>\n&lt;!>'],
    ['<?>\n\n<!>', '<?>\n\n&lt;!>'],
  ])('only the declaration\'s `<` is written as a character reference, nothing else moves: %j', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
  });
});

describe('#6420 blind delta pins (#6614)', () => {
  it('keeps trailing content as written: exact output, idempotent', () => {
    const out = neutraliseBodyEnd('<?><!>x\ny');
    expect(out).toBe('<?>&lt;!>x\ny');
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  // Inside a block quote or a list item no reader loses the anchor on main, so the scan leaves these as written.
  it.each(['> <?>\n> <!>', '- <?>\n  <!>', '- <?><!>', '> <?><!>', '1. <?>\n\n   <!>'])('a <?> and <!> inside one container stay byte for byte: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6420 the declaration the walk\'s shortcuts skip (local seat, #6614)', () => {
  it.each([
    '<?>\n    <!>',
    '<?>\n\n    <!>',
    '<?>\n`<!>`',
    '<?>\n\\<!>',
    '<?>\n```\n<!>\n```',
    '<?>\n<!>\n```',
  ])('keeps the anchor in every reader: %j', (body) => {
    expect(losers(body)).toContain('marked');
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it('two declarations after one open <?> are both escaped', () => {
    const out = neutraliseBodyEnd('<?><!>\n<!>');
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});
