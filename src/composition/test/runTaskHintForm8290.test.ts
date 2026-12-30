/**
 * #8290 item 11 (BLIND on amalit-server#9448): `amalit_run_task` ranks a memory hint in the current form with the
 * whitespace around it kept. The lead and trail come off by length, so a hint with a long whitespace run inside it
 * stays linear (the regex this replaced backtracked quadratically: 1.5 s at 50,000 spaces).
 */
import { describe, expect, it } from 'vitest';
import { hintInCurrentForm } from '../mcp/runTools.js';
import { CURRENT_ORG_ROOT, FORMER_ORG_ROOTS } from '../../shared/lib/urnScheme.js';

const OLD = [...FORMER_ORG_ROOTS.keys()][0]!;
const NEW = CURRENT_ORG_ROOT;

describe('#8290 item 11 hintInCurrentForm', () => {
  it.each([
    [`${OLD}:dev`, `${NEW}:dev`],
    [`  ${OLD}:dev\t`, `  ${NEW}:dev\t`],
    ['\n coder  ', '\n coder  '],
    ['   ', '   '],
    ['', ''],
    [`x${OLD}:dev`, `x${OLD}:dev`],
  ])('%j reads as %j', (hint, expected) => {
    expect(hintInCurrentForm(hint)).toBe(expected);
  });

  it('a long whitespace run inside the hint stays linear', () => {
    const hint = `a${' '.repeat(100_000)}b`;
    const started = performance.now();
    expect(hintInCurrentForm(hint)).toBe(hint);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
