/**
 * #8160 F5 (BLIND seat on #8158): `runToolPolicyAllows` / `explainRunToolPolicy` decide a run-tool action exactly as the
 * package's `evaluatePolicyChain` / `explainPolicyChain` do, except for a renamed tool, where a link listing EITHER name
 * allows it under both (cor:agt:010:03), a present link listing neither denies it under both, and an absent link
 * restricts nothing (cor:acl:040:01, :02, :04). The renamed-tool rows are written out, with the values main's copy of the
 * chain (7449918939) decides; the other rows compare with the package, so they fail if the two ever part.
 */
import { describe, it, expect } from 'vitest';
import { evaluatePolicyChain, explainPolicyChain, type PolicyAction, type PolicyLink } from '@hadron-memory/access-control';
import { explainRunToolPolicy, runToolPolicyAllows } from './runToolNames.js';

type Chain = ReadonlyArray<PolicyLink | null | undefined>;
const link = (...allow: string[]): PolicyLink => ({ allow });

/** Actions no rename touches: other tool names, other verbs, a tool name that only looks renamed. */
const PLAIN_ACTIONS: PolicyAction[] = [
  'tool.web_request', 'tool.web_search', 'tool.mcp__srv__tool', 'tool.amalit_not_a_run_tool', 'tool.hadron_not_a_run_tool',
  'tool.send_sms', 'tool.', 'run.execute', 'llm.invoke', 'comm.outbound', 'memory.read', 'memory.write',
];

/** Chains for an action: link absent, an allow list with the name, without it, empty, a wildcard, a prefix, a deny. */
function chainsFor(action: PolicyAction): Array<[string, Chain]> {
  const prefix = action.includes('.') ? `${action.split('.')[0]}.*` : '*';
  return [
    ['no links', []],
    ['only absent links', [null, undefined]],
    ['a link with the name', [link(action)]],
    ['a link without the name', [link('memory.clone')]],
    ['an empty link', [link()]],
    ['a link with *', [link('*')]],
    ['a link with the prefix', [link(prefix)]],
    ['absent, then the name', [null, link(action)]],
    ['the name, then a link without it (a deny)', [link(action), link('memory.clone')]],
    ['a link without it, then the name (a deny)', [link('memory.clone'), link(action)]],
    ['an empty link among allowing ones', [link(action), link(), link('*')]],
    ['two allowing links', [link(action), link(prefix)]],
  ];
}

describe('#8160 an action that is not a renamed run tool is decided by the package', () => {
  for (const action of PLAIN_ACTIONS) {
    for (const [label, chain] of chainsFor(action)) {
      it(`${action}: ${label}`, () => {
        expect(runToolPolicyAllows(action, chain)).toBe(evaluatePolicyChain(action, [...chain]));
        const layers = chain.map((l, i) => ({ layer: `layer${i}`, link: l }));
        expect(explainRunToolPolicy(action, layers)).toEqual(explainPolicyChain(action, layers));
      });
    }
  }
});

describe('#8160 a renamed run tool: a link listing either name allows both, one listing neither denies both', () => {
  // [chain, allowed], for the action under each of its two names.
  const rows: Array<[string, Chain, boolean]> = [
    ['no links', [], true],
    ['only absent links', [null, undefined], true],
    ['the former name only', [link('tool.hadron_send_sms')], true],
    ['the new name only', [link('tool.amalit_send_sms')], true],
    ['both names', [link('tool.hadron_send_sms', 'tool.amalit_send_sms')], true],
    ['* ', [link('*')], true],
    ['the prefix tool.*', [link('tool.*')], true],
    ['neither name', [link('tool.web_request')], false],
    ['an empty link', [link()], false],
    ['a different renamed tool', [link('tool.hadron_send_email', 'tool.amalit_send_email')], false],
    ['absent, then the former name', [null, link('tool.hadron_send_sms')], true],
    ['the former name, then the new name (each allows)', [link('tool.hadron_send_sms'), link('tool.amalit_send_sms')], true],
    ['the former name, then a link listing neither', [link('tool.hadron_send_sms'), link('tool.web_request')], false],
    ['a link listing neither, then the new name', [link('tool.web_request'), link('tool.amalit_send_sms')], false],
    ['an empty link among allowing ones', [link('tool.amalit_send_sms'), link(), link('*')], false],
  ];
  for (const action of ['tool.amalit_send_sms', 'tool.hadron_send_sms'] as const) {
    for (const [label, chain, allowed] of rows) {
      it(`${action}: ${label} → ${allowed ? 'allowed' : 'denied'}`, () => {
        expect(runToolPolicyAllows(action, chain)).toBe(allowed);
        const layers = chain.map((l, i) => ({ layer: `layer${i}`, link: l }));
        expect(explainRunToolPolicy(action, layers)).toEqual({
          allowed,
          layers: chain.map((l, i) => ({
            layer: `layer${i}`,
            present: l != null,
            allowed: l == null || l.allow.some((a) => a === '*' || a === 'tool.*' || a === 'tool.hadron_send_sms' || a === 'tool.amalit_send_sms'),
            allow: l?.allow ?? null,
          })),
        });
      });
    }
  }

  it('the same holds for every renamed run tool, not only send_sms', () => {
    for (const tool of ['child_runs', 'create_grant', 'send_email', 'withdraw_grant', 'update_node']) {
      for (const action of [`tool.hadron_${tool}`, `tool.amalit_${tool}`] as const) {
        expect(runToolPolicyAllows(action, [link(`tool.hadron_${tool}`)])).toBe(true);
        expect(runToolPolicyAllows(action, [link(`tool.amalit_${tool}`)])).toBe(true);
        expect(runToolPolicyAllows(action, [link('tool.web_request')])).toBe(false);
        expect(runToolPolicyAllows(action, [null])).toBe(true);
      }
    }
  });

  it('a renamed tool differs from the package: the package alone would deny a link listing the other name', () => {
    expect(evaluatePolicyChain('tool.amalit_send_sms', [link('tool.hadron_send_sms')])).toBe(false);
    expect(runToolPolicyAllows('tool.amalit_send_sms', [link('tool.hadron_send_sms')])).toBe(true);
  });
});
