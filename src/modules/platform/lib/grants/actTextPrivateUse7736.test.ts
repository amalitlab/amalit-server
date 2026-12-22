/**
 * #7736 (hrn:node:hadronmemory.com:specs:cor:acl:140:02 "The described act"; Holger QUU `refuse`, 2026-12-21): the words of an
 * `act.described` hold no private-use (`\p{Co}`) and no unassigned (`\p{Cn}`, noncharacters included) code point, because the signer's
 * font may draw such a character as nothing or as a placeholder box. Pure: isActText has no database. The whole create door is pinned
 * through the same function in describedAct6406.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { isActText } from './actText.js';

const at = (cp: number): string => `Read the${String.fromCodePoint(cp)} logs`;
const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase()}`;

describe('#7736 isActText refuses private-use and unassigned code points', () => {
  it.each([
    [0xe000, 'BMP private use, first'], [0xf8ff, 'BMP private use, last'],
    [0xf0000, 'plane 15 private use, first'], [0xffffd, 'plane 15 private use, last'],
    [0x100000, 'plane 16 private use, first'], [0x10fffd, 'plane 16 private use, last'],
  ])('refuses private use %s (%s)', (cp) => {
    expect(isActText(at(cp)), hex(cp)).toBe(false);
  });

  it.each([
    [0x0378, 'unassigned in the Greek block'], [0x0fff, 'unassigned, Tibetan block'],
    [0x2fe00, 'unassigned in a supplementary plane'], [0xe0fff, 'unassigned in plane 14'],
  ])('refuses the unassigned code point %s (%s)', (cp) => {
    expect(/\p{Cn}/u.test(String.fromCodePoint(cp)), `${hex(cp)} is unassigned in this runtime`).toBe(true);
    expect(isActText(at(cp)), hex(cp)).toBe(false);
  });

  it.each([[0xfdd0, 'noncharacter in the Arabic presentation block'], [0xffff, 'noncharacter, last of the BMP'], [0x10ffff, 'noncharacter, last of Unicode']])(
    'refuses the noncharacter %s (%s)', (cp) => {
      expect(isActText(at(cp)), hex(cp)).toBe(false);
    });

  it('refuses one such code point at the start, in the middle and at the end, and alone', () => {
    expect(isActText('\ue000Read')).toBe(false);
    expect(isActText('Re\u0378ad')).toBe(false);
    expect(isActText('Read\u{f0000}')).toBe(false);
    expect(isActText('\ufdd0')).toBe(false);
  });

  it('still admits ordinary words, an emoji and right-to-left letters', () => {
    for (const words of ['Read the Sentry logs', 'Read \u{1f600} logs', '\u05e7\u05e8\u05d0 \u05d0\u05ea \u05d4\u05d9\u05d5\u05de\u05e0\u05d9\u05dd', 'caf\u00e9 \u4e2d\u6587']) {
      expect(isActText(words), words).toBe(true);
    }
  });
});
