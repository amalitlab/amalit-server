/** #9675: `platform` repeats the worklog loc (it cannot import `team`); the two must stay the same string, or an ask by App and `App.sharedMemory` pick differently. */
import { describe, expect, it } from 'vitest';
import { WORKLOG_LOC } from '../api/graphql/schema/resolvers.teamWork.js';
import { SHARED_MEMORY_WORKLOG_LOC } from '../../platform/api/graphql/schema/resolvers.helpers.app.js';

describe('#9675 the shared-memory pick uses the team module\'s worklog loc', () => {
  it('is the same string', () => {
    expect(SHARED_MEMORY_WORKLOG_LOC).toBe(WORKLOG_LOC);
  });
});
