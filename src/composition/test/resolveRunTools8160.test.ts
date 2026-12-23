/**
 * #8160 F4 (BLIND seat on #8158): the grant run tools exist only while signing is on (#3753), read per call. Their
 * former names `hadron_create_grant` / `hadron_withdraw_grant` are translated by the node loader before the registry
 * is asked (runToolNames.ts), so the registry is asked for the current name, with signing on and off.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRunTools } from '../lib/runner/tools/index.js';
import { currentRunToolName } from '../../modules/platform/lib/runner/runToolNames.js';

const GRANT_TOOLS = ['amalit_create_grant', 'amalit_withdraw_grant'] as const;

describe('#8160 the grant run tools follow the signing switch', () => {
  afterEach(() => vi.unstubAllEnvs());

  for (const tool of GRANT_TOOLS) {
    it(`PASSKEY_SIGNING_ENABLED=true: ${tool} loads, declared under either name`, () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
      const former = tool.replace('amalit_', 'hadron_'); // rename:keep
      expect(currentRunToolName(former)).toBe(tool);
      for (const declared of [tool, former]) {
        const { tools, unknown } = resolveRunTools([currentRunToolName(declared)]);
        expect(unknown).toEqual([]);
        expect(tools.map((t) => t.name)).toContain(tool);
      }
    });

    it(`PASSKEY_SIGNING_ENABLED=false: ${tool} is unknown and is not offered`, () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      const { tools, unknown } = resolveRunTools([tool]);
      expect(unknown).toEqual([tool]);
      expect(tools.map((t) => t.name)).not.toContain(tool);
    });
  }

  it('signing off leaves the other run tools of the same declaration loading', () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    const { tools, unknown } = resolveRunTools(['amalit_create_node', ...GRANT_TOOLS]);
    expect(unknown).toEqual([...GRANT_TOOLS]);
    expect(tools.map((t) => t.name)).toContain('amalit_create_node');
  });
});
