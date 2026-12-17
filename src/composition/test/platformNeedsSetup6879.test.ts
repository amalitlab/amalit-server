/**
 * hadron-server#6879: the test setup fills `platform`'s slot `runTools` as the composition does
 * (`src/composition/test/registerHooks.ts`).
 *
 * This file loads nothing of the composition's hooks, so what it reads is what the setup provided: a test that starts a
 * run without loading the server still learns which tools exist. The setup's filler loads the tool list when it is
 * first asked, not when the setup file is imported, which is why the slot answers with a promise.
 */
import { describe, expect, it } from 'vitest';
import { platformNeeds } from '../../modules/platform/needs.js';

describe("the test setup fills platform's slot runTools", () => {
  it("under the composition's name", () => {
    expect(platformNeeds.providers().runTools).toEqual(['composition']);
    expect(platformNeeds.unfilled()).toEqual([]);
  });

  it("and platform's slot usageActivity under analytics' name, with analytics' bucket-size guard (hadron-server#6873)", () => {
    expect(platformNeeds.providers().usageActivity).toEqual(['analytics']);
    const { isBucketSize } = platformNeeds.use('usageActivity')();
    expect(['DAY', 'WEEK', 'MONTH'].map((v) => isBucketSize(v))).toEqual([true, true, true]);
    expect(['day', 'DROP TABLE nodes', '__proto__', 7, null].map((v) => isBucketSize(v))).toEqual([false, false, false, false, false]);
  });

  it("with the server's tool list: the always-on tools, a known name's definition, and the unknown names", async () => {
    const { resolveRunTools, ALWAYS_ON_TOOLS } = await import('../lib/runner/tools/index.js');
    const names = ['hadron_read_node', 'no_such_tool'];
    const asked = await platformNeeds.use('runTools')(names);
    const direct = resolveRunTools(names);
    expect(asked.unknown).toEqual(['no_such_tool']);
    expect(asked.tools.map((t) => t.name)).toEqual([...ALWAYS_ON_TOOLS.map((t) => t.name), 'hadron_read_node']);
    asked.tools.forEach((t, i) => expect(t).toBe(direct.tools[i]));
  });
});
