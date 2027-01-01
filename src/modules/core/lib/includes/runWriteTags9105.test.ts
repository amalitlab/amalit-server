/**
 * amalit-server#9105: now that a write whose stored result is literal skips the writer's include checks (INVALID_INCLUDE
 * among them), the run's two literal flips are judged BEFORE the malformed-text early return of `assertRunIncludePolicy`:
 *   (a) a run cannot make an existing page literal by writing text that holds a malformed tag;
 *   (b) a run cannot retype a literal node that holds a malformed tag into a page (no new text, so no writer check follows).
 * A malformed text counts as holding a tag when a literal node becomes a page.
 */
import { describe, expect, it } from 'vitest';
import { assertRunIncludePolicy, RUN_INCLUDE_TAG_REFUSED } from './runWriteTags.js';

const MALFORMED = 'x {{> b nope}} y';
const refused = (fn: () => void) => { try { fn(); return 'ALLOWED'; } catch (e: any) { return e.extensions?.code ?? String(e); } };

describe('assertRunIncludePolicy with a malformed tag (#9105)', () => {
  it('(a) a run cannot make a page literal while writing a malformed tag', () => {
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'info', content: 'plain' }, { nodeType: 'record', content: MALFORMED }, true))).toBe(RUN_INCLUDE_TAG_REFUSED);
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'info', content: 'plain' }, { nodeType: 'info', content: MALFORMED, data: { appRunId: 'r' } }, true))).toBe(RUN_INCLUDE_TAG_REFUSED);
  });

  it('(b) a run cannot retype a record that holds a malformed tag into a page, with no new text', () => {
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'record', content: MALFORMED }, { nodeType: 'info', content: MALFORMED }, false))).toBe(RUN_INCLUDE_TAG_REFUSED);
  });

  it('(c) #9040: a run cannot retype a page that already holds a malformed tag into a record, with no new text written', () => {
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'info', content: MALFORMED }, { nodeType: 'record', content: MALFORMED }, false))).toBe(RUN_INCLUDE_TAG_REFUSED);
  });

  it('#9203 item 6: the refusal for a malformed tag says where it starts, with no text of it; a well-formed tag still names itself', () => {
    const message = (prior: object, next: object) => { try { assertRunIncludePolicy('no-more', prior, next, false); return 'ALLOWED'; } catch (e) { return (e as Error).message; } };
    expect(message({ nodeType: 'record', content: 'ab' + MALFORMED }, { nodeType: 'info', content: 'ab' + MALFORMED }))
      .toBe("A run can't change this node's type so that the malformed include tag in its text (from character 5) becomes live.");
    expect(message({ nodeType: 'record', content: '{{> b}}' }, { nodeType: 'info', content: '{{> b}}' }))
      .toBe("A run can't change this node's type so that the include tags in its text become live.");
  });

  it('#9203 item 6 (BLIND F1): the position is the malformed tag\'s, not the first include-shaped text: a valid tag, a fenced tag and a multi-byte prefix come before it', () => {
    const message = (content: string) => { try { assertRunIncludePolicy('no-more', { nodeType: 'record', content }, { nodeType: 'info', content }, false); return 'ALLOWED'; } catch (e) { return (e as Error).message; } };
    const at = (n: number) => `A run can't change this node's type so that the malformed include tag in its text (from character ${n}) becomes live.`;
    expect(message('{{> ok}} {{> b nope}}')).toBe(at(10));
    expect(message('```\n{{> b nope}}\n```\n{{> c nope}}')).toBe(at(22));
    expect(message('\u00e9\u00e9{{> b nope}}')).toBe(at(3));
  });

  it('control: a literal node with plain text may still be retyped by a run, and a run may still write a malformed tag into a node that stays literal', () => {
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'record', content: 'plain' }, { nodeType: 'info', content: 'plain' }, false))).toBe('ALLOWED');
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'record', content: 'plain' }, { nodeType: 'record', content: MALFORMED }, true))).toBe('ALLOWED');
  });

  it('control: a malformed tag in a page that stays a page is left to the writer (INVALID_INCLUDE)', () => {
    expect(refused(() => assertRunIncludePolicy('no-more',
      { nodeType: 'info', content: 'plain' }, { nodeType: 'info', content: MALFORMED }, true))).toBe('ALLOWED');
  });
});
