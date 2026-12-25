/**
 * hadron-server#7578 (F9; refs #4534): which doors take the legacy `urn:` and which refuse it. The two sets differ by that
 * scheme alone (`src/shared/lib/urnScheme.ts`), and moving a door from one to the other changes what it accepts, so each
 * door is pinned on both spellings. When the canonical scheme changes (step 2 of #4534) this file shows which doors the
 * change touches.
 */
import { describe, expect, it } from 'vitest';
import { EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE } from '../../core/mcp/eventCodeRef.js';
import { parseIncludeTags } from '../../core/lib/includes/parseIncludeTags.js';
import { InvalidParentRelError, validateParentRel } from '../../core/lib/parentRel.js';
import { bodyNodeUrns } from '../../platform/lib/roleTaskLint.js';
import { isNodeUrn } from '../../platform/lib/skilldoc/parse.js';
import { parseTaskHandle } from '../lib/agentTasks/handle.js';
import { urnPrefix } from '../../../shared/lib/urnScheme.js';

const NODE = 'acme.com:notes:a:b';
const current = (type: string, rest: string) => `${urnPrefix(type)}${rest}`;
const legacy = (type: string, rest: string) => `urn:${type}:${rest}`;
type Spell = (type: string, rest: string) => string;

describe('#7578 the strict doors: the current scheme is read, the legacy `urn:` is not', () => {
  it('an include tag: a current node URN is a URN target, a legacy one is read as a loc, never as a URN', () => {
    expect(parseIncludeTags(`{{> ${current('node', NODE)}}}`).map((t) => t.kind)).toEqual(['urn']);
    // Intended (#7914 item 7): `urn:node:...` in an include tag is not a URN target, so it reads as a `loc` that happens to start with it.
    expect(parseIncludeTags(`{{> ${legacy('node', NODE)}}}`).map((t) => t.kind)).toEqual(['loc']);
  });

  it.each([
    ['a skill-file header (isNodeUrn)', (spell: Spell) => isNodeUrn(spell('node', NODE))],
    ['a task handle', (spell: Spell) => parseTaskHandle(spell('agenttask', 'acme.com:ops:AT0.1')) !== null],
    ['a node URN in a role-task body', (spell: Spell) => bodyNodeUrns(`See ${spell('node', NODE)} for the steps.`).length > 0],
  ])('%s', (_name, accepts) => {
    expect(accepts(current)).toBe(true);
    expect(accepts(legacy)).toBe(false);
  });
});

describe('#7578 the lenient door: parentRel takes the legacy `urn:` as it takes the current scheme', () => {
  it('a prefixed value is accepted under either scheme', () => {
    expect(() => validateParentRel(current('node', NODE))).not.toThrow();
    expect(() => validateParentRel(legacy('node', NODE))).not.toThrow();
  });

  it('an empty value after either prefix is refused as such', () => {
    for (const prefix of [urnPrefix('memory'), 'urn:memory:']) expect(() => validateParentRel(prefix)).toThrow(InvalidParentRelError);
  });
});

describe('#7578 the event code and retired action patterns keep what the hand-written ones matched', () => {
  // The patterns as they were written before they came from the builder: both schemes, case-sensitive, no flags.
  const oldEventCode = /^(?:hrn|urn):eventcode:/;
  const oldAction = /^(?:hrn|urn):action:/;
  const refs = [
    'hrn:eventcode:acme.com:agent:CODE', 'urn:eventcode:acme.com:agent:CODE', 'hrn:eventcode:', 'hrn:eventcode', 'hrn:eventcode:a',
    'HRN:eventcode:a', 'hrn:EVENTCODE:a', ' hrn:eventcode:a', 'xhrn:eventcode:a',
    'hrn:action:acme.com:agent:CODE', 'urn:action:acme.com:agent:CODE', 'hrn:action:', 'hrn:action', 'hrn:actions:a', 'hrn:node:a:b:c', 'a:b', '',
  ];

  it('matches the same refs as the old patterns, with and without a type segment', () => {
    expect(refs.map((r) => EVENT_CODE_REF_RE.test(r))).toEqual(refs.map((r) => oldEventCode.test(r)));
    expect(refs.map((r) => RETIRED_ACTION_REF_RE.test(r))).toEqual(refs.map((r) => oldAction.test(r)));
  });

  it('is case-sensitive and holds no state across calls', () => {
    expect(EVENT_CODE_REF_RE.flags).toBe('');
    expect(RETIRED_ACTION_REF_RE.flags).toBe('');
    expect([EVENT_CODE_REF_RE.test('hrn:eventcode:a'), EVENT_CODE_REF_RE.test('hrn:eventcode:a'), EVENT_CODE_REF_RE.test('HRN:eventcode:a')]).toEqual([true, true, false]);
    expect([RETIRED_ACTION_REF_RE.test('urn:action:a'), RETIRED_ACTION_REF_RE.test('hrn:eventcode:a')]).toEqual([true, false]);
  });
});
