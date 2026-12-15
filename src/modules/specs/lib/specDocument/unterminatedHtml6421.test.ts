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
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Where the PI starts a block (no paragraph above, a blank line above, a container) main's reading holds: nothing moves.
  it.each(['<?><!<script>', 'e\n<?>', 'e\n<?>x', 'e\n\n<?>x<!x>'])('leaves what main keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
