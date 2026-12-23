/**
 * plan-tools phase 1 — always-on tools + registry resolution. Pure units,
 * no LLM, no DB.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  amalitLog,
  amalitFail,
  resolveRunTools,
  ALWAYS_ON_TOOLS,
  AuthorFailError,
} from '../../../../../composition/lib/runner/tools/index.js';

const stubCtx = (log = vi.fn()) => ({ log, db: {} as never, run: {} as never, principal: {} as never });

describe('amalit_log', () => {
  it('writes to the hop trail sink and reports success', async () => {
    const log = vi.fn();
    const out = await amalitLog.execute(stubCtx(log), { message: 'branching on urgency' });
    expect(log).toHaveBeenCalledWith('branching on urgency');
    expect(out).toEqual({ logged: true });
    expect(amalitLog.cost).toBe(0);
  });
});

describe('amalit_fail', () => {
  it('throws AuthorFailError carrying the author reason (D-TL-6: intent, not malfunction)', async () => {
    await expect(
      amalitFail.execute(stubCtx(), { reason: 'note lacks a recipient' }),
    ).rejects.toThrowError(new AuthorFailError('note lacks a recipient'));
  });

  it('a missing reason still fails, with a stand-in message', async () => {
    await expect(amalitFail.execute(stubCtx(), {})).rejects.toBeInstanceOf(AuthorFailError);
  });
});

describe('resolveRunTools', () => {
  it('always-on set is present exactly once, even when redundantly declared', () => {
    const { tools, unknown } = resolveRunTools(['amalit_log']);
    expect(unknown).toEqual([]);
    expect(tools.filter((t) => t.name === 'amalit_log')).toHaveLength(1);
    expect(tools.map((t) => t.name).sort()).toEqual(['amalit_fail', 'amalit_log']);
  });

  it('reports unknown names for the loud NODE_LOAD_FAILED path (D-TL-6)', () => {
    const { unknown } = resolveRunTools(['hadron_teleport', 'amalit_log']);
    expect(unknown).toEqual(['hadron_teleport']);
  });

  it('empty declaration still yields the always-on pair', () => {
    const { tools } = resolveRunTools([]);
    expect(tools).toHaveLength(ALWAYS_ON_TOOLS.length);
  });
});
