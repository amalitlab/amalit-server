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
