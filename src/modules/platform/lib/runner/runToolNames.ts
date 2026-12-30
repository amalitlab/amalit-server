/**
 * #4534 step 4, pull request 2: the run tools are named `amalit_*`. Each one that had a `hadron_*` name keeps it as a
 * former name for good, because stored content names it: flow nodes (`data.tools`, `data.script.call.tool`) and the
 * action-policy links of organizations, users, Apps and run snapshots (`tool.hadron_*`). That content is not rewritten,
 * and automation pins hash it (Holger, 2026-12-20: https://github.com/amalitlab/amalit-server/issues/4534#issuecomment-7893214630).
 *
 * Two translations, both here and nowhere else:
 * - A NAME: a flow node's declared name becomes the current one when the node is loaded ({@link currentRunToolName}), so
 *   the organization-only refusal, the registry, the tool loop, the script call, the policy action, the action budget and
 *   the hop trail only ever see `amalit_*`. A node that declares both names gets the tool once.
 * - A POLICY: links are allow-only with default deny (hrn:node:hadronmemory.com:specs:cor:acl:040:01), so a link that
 *   lists EITHER name allows the tool under both, and a link that lists neither denies it under both. The chain stays a
 *   conjunction (cor:acl:040:02): one present link that lists neither name denies the call, whatever the others list
 *   ({@link runToolPolicyAllows}).
 *
 * Quotas and ActionTickets count by their own action (`sms.send`, `email.send`, `comm.outbound`), never by tool name, and
 * a call is admitted once under its current name, so a call counts once under either name.
 *
 * The table is closed: a run tool added after the rename has no former name. `src/composition/test/runToolRename4534.test.ts` holds it
 * against the registry, and fails if a registered run tool still has a `hadron_*` name; `src/modules/platform/jobs/runToolRename4534.test.ts`
 * holds the policy and the load; `runToolPolicyChain8160.test.ts` here holds the chain against the package.
 */
import { allows, evaluatePolicyChain, explainPolicyChain, type PolicyAction, type PolicyLayerVerdict, type PolicyLink } from '@hadron-memory/access-control';

/** The run tools that had a `hadron_*` name, without their prefix. */
const RENAMED_RUN_TOOLS = [
  'child_runs', 'create_grant', 'create_node', 'fail', 'find_nodes', 'list_grants', 'log', 'read_node', 'read_secret',
  'record_content_validation', 'send_email', 'send_sms', 'spawn', 'store_file', 'task_create', 'team_snapshot',
  'update_node', 'withdraw_grant',
] as const;

const CURRENT_BY_FORMER: ReadonlyMap<string, string> = new Map(RENAMED_RUN_TOOLS.map((tool) => [`hadron_${tool}`, `amalit_${tool}`]));
const FORMER_BY_CURRENT: ReadonlyMap<string, string> = new Map([...CURRENT_BY_FORMER].map(([former, current]) => [current, former]));

/** Every former run-tool name, for the tests that hold the table against the registry. */
export const FORMER_RUN_TOOL_NAMES: readonly string[] = [...CURRENT_BY_FORMER.keys()];

/** The name a declared run tool is resolved, judged and recorded under: `amalit_x` for a former `hadron_x`, else as given. */
export function currentRunToolName(name: string): string {
  return CURRENT_BY_FORMER.get(name) ?? name;
}

/** The policy action a run-tool action is judged as: `tool.amalit_x` for `tool.hadron_x`, every other action as given. */
function currentAction(action: PolicyAction): PolicyAction {
  if (!action.startsWith('tool.')) return action;
  return `tool.${currentRunToolName(action.slice('tool.'.length))}`;
}

/** The actions a link may list to allow `action`: the current one, and the former one for a renamed run tool. */
export function runToolPolicyActions(action: PolicyAction): PolicyAction[] {
  const current = currentAction(action);
  const former = current.startsWith('tool.') ? FORMER_BY_CURRENT.get(current.slice('tool.'.length)) : undefined;
  return former ? [current, `tool.${former}`] : [current];
}

/** The former name of a renamed run-tool action (`tool.hadron_x` for `tool.amalit_x`), else undefined. */
function formerAction(action: PolicyAction): PolicyAction | undefined {
  return runToolPolicyActions(action)[1];
}

/**
 * `evaluatePolicyChain` with the former run-tool names: every present link must allow the action under one of its names.
 * Absent links restrict nothing. For any action that is not a renamed run tool this IS `evaluatePolicyChain` (#8160: one
 * copy of the chain, the package's); the copy below is for a renamed tool only.
 */
export function runToolPolicyAllows(action: PolicyAction, links: ReadonlyArray<PolicyLink | null | undefined>): boolean {
  const current = currentAction(action);
  const former = formerAction(current);
  if (!former) return evaluatePolicyChain(current, [...links]);
  return links.every((link) => link == null || allows(link, current) || allows(link, former));
}

/** `explainPolicyChain` with the same reading as {@link runToolPolicyAllows}, for the `effectiveActionPolicy` query. */
export function explainRunToolPolicy(
  action: PolicyAction,
  layers: ReadonlyArray<{ layer: string; link: PolicyLink | null | undefined }>,
): { allowed: boolean; layers: PolicyLayerVerdict[] } {
  const current = currentAction(action);
  const former = formerAction(current);
  if (!former) return explainPolicyChain(current, [...layers]);
  const verdicts = layers.map(({ layer, link }): PolicyLayerVerdict => ({
    layer,
    present: link != null,
    allowed: link == null || allows(link, current) || allows(link, former),
    allow: link?.allow ?? null,
  }));
  return { allowed: verdicts.every((v) => v.allowed), layers: verdicts };
}
