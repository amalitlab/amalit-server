/**
 * #9722 (cor:spc:030:02 (b); Victor's FIT https://github.com/amalitlab/amalit-server/issues/9722#issuecomment-8266122230, his later answer
 * https://github.com/amalitlab/amalit-server/issues/9722#issuecomment-8289773835, Peter's ruling A on the team chat, #223281): the three bodies QA found on
 * #9579, where `liveInItemReading` found the anchor live as written while every reader lost it, and `closeOnce` dropped main's closer.
 *
 * Re-measured on main with #9721 item 1 (#9889): the item reading now finds all three hidden, so the closer is no longer dropped (the issue's
 * comment of 2027-01-01, https://github.com/amalitlab/amalit-server/issues/9722#issuecomment-8289717872). Bodies 1 and 3 are saved in every reader and
 * pinned to today's output. Body 2 is #9683's case: CommonMark holds three backticks open and marked a tilde fence (`G` and `F` both open), which
 * `closeCommonmarkOnlyFenceAtEnd` refuses on purpose; it stays as written, a known limit for #9683 / #9975's writer. No change to the pass.
 */
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { READERS, lives } from '../../test/specDocumentDifferential.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const quiet = () => undefined;
const pass = (body: string) => neutraliseBodyEnd(body, quiet);
const mirror = (body: string) => reference.neutraliseBodyEnd(body, quiet);

/** Lost in all three readers as written; today's closer saves each (body 1 of the FIT, then body 3). */
const SAVED: Array<[string, string, string]> = [
  ['body 1 (seed 31337): an item fence, a tag line, fence runs, then an ordered item', '- b\n  ```\np\n</x>\n   ```~\n  ~~~\n  ```\n1. a\n  ~~~', '\n~~~x\n~~~'],
  ['body 3 (seed 88): an item fence with an indented line, a tag line, then runs at the item\'s column', '- i\n  ```\n    indented\np\n~~~~`\n</x>\n  ~~~~\n  ```', '\n```x\n```'],
];

/** Body 2 (seed 88): lost in all three as written, and left as written. Only ```` ``` ````, `~~~x`, `~~~` saves all three (Victor's FIT): #9683's writer. */
const BODY_2 = '   ~~~\n~~~~`\n---\n1. a\n  ~~~\n  ~~~\n   ~~~\n ```';

/** The failure message of every KNOWN LIMIT row below (#10130): the same words in each. */
const KNOWN_LIMIT =
  "KNOWN LIMIT (#9683, #9975): body 2 is lost today. When the writer of #9683/#9975 saves body 2, this row goes red: flip it to 'kept' in the same PR, name that PR, and move the row out of the KNOWN LIMIT group.";

describe('#9722 the item reading under a later open fence', () => {
  describe.each(SAVED)('%s', (_name, body, append) => {
    it.each(READERS)('%s loses the anchor as written', (reader) => {
      expect(lives(body, reader)).toBe(false);
    });

    it('the pass appends today\'s closer, the mirror agrees, and a second pass writes nothing', () => {
      expect(pass(body)).toBe(`${body}${append}`);
      expect(mirror(body)).toBe(`${body}${append}`);
      expect(pass(pass(body))).toBe(pass(body));
    });

    it.each(READERS)('%s keeps the anchor after the pass', (reader) => {
      expect(lives(pass(body), reader)).toBe(true);
    });
  });

  // The PR that closes #9975 (#9683's writer) saves body 2 and so flips these rows: each assertion's message says what to do then (#10130).
  describe('KNOWN LIMIT (#9683, #9975): body 2, both families hold a fence open', () => {
    it.each(READERS)('%s loses the anchor as written', (reader) => {
      expect(lives(BODY_2, reader), KNOWN_LIMIT).toBe(false);
    });

    it('the pass leaves it as written and warns that no closer works; the mirror agrees', () => {
      let warned = 0;
      expect(neutraliseBodyEnd(BODY_2, () => { warned += 1; }), KNOWN_LIMIT).toBe(BODY_2);
      expect(warned, KNOWN_LIMIT).toBe(1);
      expect(mirror(BODY_2), KNOWN_LIMIT).toBe(BODY_2);
    });

    it.each(READERS)('%s still loses it after the pass', (reader) => {
      expect(lives(pass(BODY_2), reader), KNOWN_LIMIT).toBe(false);
    });

    it('the closers the FIT names do save it in every reader (the writer #9683 is to build)', () => {
      for (const reader of READERS) expect(lives(`${BODY_2}\n\`\`\`\n~~~x\n~~~`, reader), KNOWN_LIMIT).toBe(true);
    });
  });
});
