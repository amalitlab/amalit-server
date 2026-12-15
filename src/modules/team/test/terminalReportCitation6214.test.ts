import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * #6214: the worker terminal report is specified by cor:agt:070:01 (Entity: Host registration), not by
 * cor:agt:070:09 (Entity: Host sweep run). A terminal-report site must not cite 070:09 as "proposed".
 * prisma/schema.prisma's "Entity spec: ...070:09" line is the host-sweep entity and stays.
 */
// resolvers.hostOperation.ts and workerTerminal.ts are repointed by #6306 (PR #6589), not here.
const SITES = [
  'src/composition/api/graphql/schema/typeDefs.ts',
  'src/modules/platform/api/graphql/schema/resolvers.worker.ts',
  'src/modules/team/api/graphql/schema/resolvers.hostOperation.terminal.test.ts',
  'prisma/schema.prisma',
];

describe('terminal-report citation (#6214)', () => {
  for (const file of SITES) {
    it(`${file} cites 070:01, not "proposed ... 070:09", for the terminal report`, () => {
      const lines = readFileSync(file, 'utf8').split('\n');
      const stale = lines.filter((l) => /#2771 \(.*proposed.*cor:agt:070:09/.test(l) || /Validate a whole batch \(cor:agt:070:09\)/.test(l));
      expect(stale).toEqual([]);
    });
  }
});
