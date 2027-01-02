/**
 * amalit-server#10109 (follow-up of #9976, closes #9922): `tryCloseFenceAtEnd` maps the no-answer sentinel of `closeFenceAfterEndedItem`
 * to null (`ended === UNANSWERED ? null : ended`), in the pass and in its reference copy. Every line of the seeded corpus avoids the
 * path, so nothing pinned the mapping: these are the three bodies that leaked the sentinel as text at a41f00ff (LOCAL's receipt on #9976).
 * Each reaches the line: the text is a container (a list item), no top fence is open past the items, and the walk cannot read an item's
 * marker line (a bare CR in it), so `closeFenceAfterEndedItem` answers UNANSWERED. With the mapping gone the function returns the sentinel.
 */
import { describe, expect, it } from 'vitest';
import { closeFenceAtEnd, tryCloseFenceAtEnd } from './unterminatedHtml.js';
import { closeFenceAtEnd as referenceClose, tryCloseFenceAtEndForTests as referenceTry } from '../../test/bodyEndReference.js';

const BODIES: Array<[string, string]> = [
  ['an item, a bare CR, a fence and a tilde run after a numbered item', '  * x\r  text\r# \r\n  ```\r# \n1) \n  ~~~'],
  ['an item, text, a fence, a numbered item, a tilde run, a bare CR', '- i\r  text\n  ```\n1. \n  ~~~\r* \n- i'],
  ['an empty item, a bare CR, a tilde run, a quote, two fences', '* \r# \r\n  ~~~\n> \n```\n  ```'],
];

describe('#10109: the no-answer sentinel never leaves tryCloseFenceAtEnd, and the answer is "no closer"', () => {
  it.each(BODIES)('%s', (_label, body) => {
    // the mapped answer: no closer the walk can stand behind (the legacy reading, which never asks, keeps the text)
    // the pass and its reference copy, each on its own mapping
    for (const [name, attempt] of [['pass', tryCloseFenceAtEnd], ['reference', referenceTry]] as const) {
      expect(attempt(body, false), name).toBeNull();
      expect(attempt(body, true), name).toBe(body);
    }
  });

  it.each(BODIES)('%s: the whole pass and its reference copy leave the body as written, say so, and write no sentinel', (_label, body) => {
    for (const [name, close] of [['pass', closeFenceAtEnd], ['reference', referenceClose]] as const) {
      let noCloser = 0;
      const out = close(body, () => { noCloser += 1; });
      expect(out, name).toBe(body);
      expect(out, name).not.toContain('\u0000');
      expect(noCloser, name).toBeGreaterThan(0);
    }
  });
});
