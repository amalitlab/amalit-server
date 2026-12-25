/**
 * hadron-server#6879 (#6153, slice 15): `platform`'s first register, and `serverInfo` in the composition.
 *
 * `platform` asks the server which run tools it has through the slot `runTools` (`platform/needs.ts`) and no longer
 * imports the composition's tool list; the composition fills the slot (`src/composition/hooks.ts`). The filler is read
 * from an emptied register that only the composition then fills, because in a test the live register was filled first
 * by the setup file (finding `hadron-server:findings:test-setup-fixes-the-order-of-several-fillers`).
 */
import { describe, expect, it } from 'vitest';
import { providePlatformNeeds } from '../hooks.js';
import { resolveRunTools } from '../lib/runner/tools/index.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { serverInfoQueries } from '../api/graphql/schema/resolvers.serverInfo.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { appQueries } from '../../modules/platform/api/graphql/schema/resolvers.query.app.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';

describe("platform's register (hadron-server#6879)", () => {
  it('the composition fills runTools under its own name, and leaves no slot of the register empty', () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(platformNeeds.unfilled()).toContain('platform.runTools');
      providePlatformNeeds();
      expect(platformNeeds.providers().runTools).toEqual(['composition']);
      expect(platformNeeds.unfilled()).toEqual([]);
    } finally {
      restore();
    }
  });

  it("the composition's filler answers what resolveRunTools answers: known, unknown, repeated and no names", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      providePlatformNeeds();
      for (const names of [
        [],
        ['amalit_read_node'],
        ['amalit_read_node', 'no_such_tool', 'amalit_read_node', 'amalit_log'],
        ['no_such_tool', 'another_unknown'],
      ]) {
        const direct = resolveRunTools(names);
        const asked = await platformNeeds.use('runTools')(names);
        expect(asked.unknown).toEqual(direct.unknown);
        // The same definitions, in the same order, and the same objects (a run executes the definition it is given).
        expect(asked.tools.map((t) => t.name)).toEqual(direct.tools.map((t) => t.name));
        asked.tools.forEach((t, i) => expect(t).toBe(direct.tools[i]));
      }
      expect((await platformNeeds.use('runTools')(['amalit_read_node'])).tools.map((t) => t.name)).toContain('amalit_read_node');
      expect((await platformNeeds.use('runTools')(['no_such_tool'])).unknown).toEqual(['no_such_tool']);
    } finally {
      restore();
    }
  });

  it('an empty slot refuses and stops the server from starting, and a process that has not loaded the composition is refused', () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(() => platformNeeds.use('runTools')).toThrow(NeedsUnfilledError);
      // What `createServer` asks before it serves (`src/composition/server.ts`).
      expect(unfilledRequiredNeeds()).toContain('platform.runTools');
      expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
      providePlatformNeeds();
      expect(unfilledRequiredNeeds()).not.toContain('platform.runTools');
    } finally {
      restore();
    }
    const recompose = uncomposeNeedsForTests();
    try {
      expect(() => platformNeeds.use('runTools')).toThrow(NeedsNotComposedError);
    } finally {
      recompose();
    }
    expect(typeof platformNeeds.use('runTools')).toBe('function');
  });
});

describe('Query.serverInfo lives in the composition (hadron-server#6879)', () => {
  it("the composed map serves the composition's resolver, and platform's App queries no longer hold the field", () => {
    expect(resolvers.Query.serverInfo).toBe(serverInfoQueries.serverInfo);
    expect(Object.keys(appQueries)).not.toContain('serverInfo');
  });
});
