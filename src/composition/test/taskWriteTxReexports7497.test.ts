/**
 * hadron-server#7497, tie A: the old paths of `inTaskWriteTx`, `lockTaskGraph` and `lockWakeBudget` re-export
 * `platform`'s functions, so no caller of `proj` or `team` changed. Here, not in `platform/test/`, because it imports
 * `proj` and `team`.
 */
import { describe, expect, it } from 'vitest';
import { lockTaskGraph, lockWakeBudget } from '../../modules/platform/lib/agentTasks/appLocks.js';
import { inTaskWriteTx } from '../../modules/platform/api/graphql/schema/taskWriteTx.js';
import * as projBlockers from '../../modules/proj/lib/agentTasks/blockers.js';
import * as teamWakes from '../../modules/team/lib/tickers/dueWakes.js';
import * as projTask from '../../modules/proj/api/graphql/schema/resolvers.agentTask.js';

describe('the old paths re-export the same functions', () => {
  it('lockTaskGraph, lockWakeBudget and inTaskWriteTx', () => {
    expect(projBlockers.lockTaskGraph).toBe(lockTaskGraph);
    expect(teamWakes.lockWakeBudget).toBe(lockWakeBudget);
    expect(projTask.inTaskWriteTx).toBe(inTaskWriteTx);
  });
});
