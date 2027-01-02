/**
 * amalit-server#10128: the fenced-example line-end pins run every text under each `ENDINGS` row; a row that is not its own ending
 * (a CR row that builds LF text) leaves the consumers' tests green while they test one case twice. Each row's built text holds its OWN
 * line end and no other, for the fenced example and for the live control.
 */
import { describe, expect, it } from 'vitest';
import { ENDINGS, fenced, live } from './fencedExampleLineEnds.js';

const kinds = (text: string) => ({
  lf: (text.match(/(?<!\r)\n/g) ?? []).length,
  crlf: (text.match(/\r\n/g) ?? []).length,
  cr: (text.match(/\r(?!\n)/g) ?? []).length,
});

describe('each ENDINGS row builds text with its own line end and no other', () => {
  it('the rows are the four the consumers name, each once', () => {
    expect(ENDINGS.map(([label]) => label)).toEqual(['LF', 'CRLF', 'CR', 'mixed']);
  });

  it.each(ENDINGS)('%s: the fenced example and the live control', (label, end) => {
    // the fenced text is long enough to hold all three kinds in 'mixed'; the three-line live control holds two
    if (label === 'mixed') expect(Object.values(kinds(fenced(end))).every((n) => n > 0)).toBe(true);
    for (const text of [fenced(end), live(end)]) {
      const k = kinds(text);
      if (label === 'LF') expect(k).toMatchObject({ crlf: 0, cr: 0 });
      if (label === 'LF') expect(k.lf).toBeGreaterThan(0);
      if (label === 'CRLF') { expect(k.crlf).toBeGreaterThan(0); expect(k).toMatchObject({ lf: 0, cr: 0 }); }
      if (label === 'CR') { expect(k.cr).toBeGreaterThan(0); expect(k).toMatchObject({ lf: 0, crlf: 0 }); }
      if (label === 'mixed') expect(Object.values(k).filter((n) => n > 0).length, 'at least two kinds of line end').toBeGreaterThanOrEqual(2);
    }
  });
});
