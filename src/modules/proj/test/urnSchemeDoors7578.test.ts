/**
 * hadron-server#7578 (F9; refs #4534): which doors take the legacy `urn:` and which refuse it. The two sets differ by that
 * scheme alone (`src/shared/lib/urnScheme.ts`), and moving a door from one to the other changes what it accepts, so each
 * door is pinned on both spellings. When the canonical scheme changes (step 2 of #4534) this file shows which doors the
 * change touches.
 */
import { describe, expect, it } from 'vitest';
import { parseIncludeTags } from '../../core/lib/includes/parseIncludeTags.js';
import { InvalidParentRelError, validateParentRel } from '../../core/lib/parentRel.js';
import { bodyNodeUrns } from '../../platform/lib/roleTaskLint.js';
import { isNodeUrn } from '../../platform/lib/skilldoc/parse.js';
import { parseTaskHandle } from '../lib/agentTasks/handle.js';
import { urnPrefix } from '../../../shared/lib/urnScheme.js';

const NODE = 'acme.com:notes:a:b';
const current = (type: string, rest: string) => `${urnPrefix(type)}${rest}`;
const legacy = (type: string, rest: string) => `urn:${type}:${rest}`;

describe('#7578 the strict doors: the current scheme is read, the legacy `urn:` is not', () => {
  it('an include tag: a current node URN is a URN target, a legacy one is read as a loc, never as a URN', () => {
    expect(parseIncludeTags(`{{> ${current('node', NODE)}}}`).map((t) => t.kind)).toEqual(['urn']);
    expect(parseIncludeTags(`{{> ${legacy('node', NODE)}}}`).map((t) => t.kind)).toEqual(['loc']);
  });

  it.each([
    ['a skill-file header (isNodeUrn)', (urn: string) => isNodeUrn(urn)],
    ['a task handle', (urn: string) => parseTaskHandle(urn.replace(':node:', ':agenttask:').replace(NODE, 'acme.com:ops:AT0.1')) !== null],
    ['a node URN in a role-task body', (urn: string) => bodyNodeUrns(`See ${urn} for the steps.`).length > 0],
  ])('%s', (_name, accepts) => {
    expect(accepts(current('node', NODE))).toBe(true);
    expect(accepts(legacy('node', NODE))).toBe(false);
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
