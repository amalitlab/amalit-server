/**
 * #9109: a node a run CREATES is judged on the row as written. The run doors stamp it, so it is literal and takes any tag as text
 * (#9105); a created node that is not literal takes no live tag, and a malformed one counts as a tag, since nothing else judges it.
 */
import { describe, expect, it } from 'vitest';
import { assertRunCreateIncludePolicy, RUN_INCLUDE_TAG_REFUSED } from './runWriteTags.js';

const code = (f: () => void) => { try { f(); return 'NO_ERROR'; } catch (e: any) { return String(e.extensions?.code ?? e.message); } };

describe('assertRunCreateIncludePolicy (#9109)', () => {
  it('a literal created node takes any tag, live, malformed or in code', () => {
    for (const text of ['a {{> b}}', 'a {{> b bogus=1}}', 'a `{{> b}}`', null]) {
      expect(code(() => assertRunCreateIncludePolicy(true, text))).toBe('NO_ERROR');
    }
  });

  it('a created page takes text with no live tag, and a tag in Markdown code', () => {
    for (const text of ['plain', 'see `{{> b}}`', '', null, undefined]) {
      expect(code(() => assertRunCreateIncludePolicy(false, text))).toBe('NO_ERROR');
    }
  });

  it('a created page refuses a live tag and a malformed one, with the run refusal', () => {
    for (const text of ['a {{> b}}', 'a {{> hrn:node:x.test:m:y}}', 'a {{> b bogus=1}}']) {
      expect(code(() => assertRunCreateIncludePolicy(false, text))).toBe(RUN_INCLUDE_TAG_REFUSED);
    }
  });
});
