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

describe('#6420 no body gets worse (coordinator ruling, #6614)', () => {
  // The bodies main keeps (or closes a fence for) that an earlier head of this PR lost in every reader.
  it.each(['<?>\n```\n<!x', '<?>\n\n~~~<!x', '<?><!>\n```<!x'])('an unclosed fence behind <?> still gets its closing line: %j', (body) => {
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out).filter((r) => r !== 'marked')).toEqual([]);
  });
  it.each(['<?><!>\n\\<!>', '<?>\n<!>\\<!>'])('no reader loses what none lost: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Property, no baseline needed: the repair never makes a reader lose an anchor it kept on the unrepaired body.
  it('on bodies that open with <?> the repair never adds a loser', () => {
    // No `?>` or second `<?>`: a later closer changes what main's own fence closing does, which this PR leaves as it is.
    const alphabet = ['\n', '```', '~~~', '`', '\\', '    ', '<!>', '<!x', '<!', 'x', '>', '\n\n', '- ', '> '];
    let seed = 6420;
    const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const added: string[] = [];
    for (let k = 0; k < 1500; k += 1) {
      let body = '<?>';
      for (let j = 1 + Math.floor(next() * 6); j > 0; j -= 1) body += alphabet[Math.floor(next() * alphabet.length)];
      const before = new Set(losers(body));
      for (const r of losers(neutraliseBodyEnd(body))) if (!before.has(r)) added.push(`${JSON.stringify(body)} ${r}`);
    }
    expect(added).toEqual([]);
  }, 120000);
});
