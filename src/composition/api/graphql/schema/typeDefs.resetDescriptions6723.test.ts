/**
 * #6723 (hrn:node:hadronmemory.com:specs:cor:agt:050:27): the descriptions of `Agent.contextCap` and
 * `Agent.resetContextAfterTask` must not promise a reset no host performs. Each names the condition (a host that
 * declares `worker.reset-context`) and its own no-host outcome. Wording stays free; the facts are pinned.
 */
import { describe, expect, it } from 'vitest';
import { typeDefs } from './typeDefs.js';

const flat = (value: string) => value.replace(/\s+/g, ' ');

/** The description (a `"..."` or `"""..."""` block) directly above `    <field>: <type>` in `type Agent`. */
function fieldDescription(field: string): string {
  const typeAt = typeDefs.indexOf('\ntype Agent ');
  const at = typeDefs.indexOf(`\n    ${field}: `, typeAt);
  expect(at, `${field} must exist on Agent`).toBeGreaterThan(0);
  const before = typeDefs.slice(0, at);
  if (before.endsWith('"""')) {
    const open = before.lastIndexOf('"""', before.length - 4);
    return flat(before.slice(open));
  }
  return flat(before.slice(before.lastIndexOf('\n    "')));
}

/** The description of the argument `<arg>` of `<mutation>`, the string literal just before `<arg>:`. */
function argDescription(mutation: string, arg: string): string {
  const at = typeDefs.indexOf(`    ${mutation}(`);
  expect(at, `${mutation} must exist`).toBeGreaterThan(0);
  const sig = typeDefs.slice(at, typeDefs.indexOf('): Agent!', at));
  const argAt = sig.indexOf(` ${arg}:`);
  expect(argAt, `${mutation} takes ${arg}`).toBeGreaterThan(0);
  const head = sig.slice(0, argAt).trimEnd();
  if (!head.endsWith('"')) return '';
  return head.slice(head.lastIndexOf('"', head.length - 2));
}

describe('#6723 Agent.resetContextAfterTask', () => {
  const d = fieldDescription('resetContextAfterTask');
  it('names the need for a host that declares worker.reset-context', () => {
    expect(d).toMatch(/only on a host that declares `?worker\.reset-context`?/);
  });
  it('states its no-host outcome: the reset is recorded as failed at once, nothing is issued', () => {
    expect(d).toMatch(/recorded as failed/);
    expect(d).toMatch(/nothing is issued/);
  });
  it('keeps what the setting is, its default and who sets it', () => {
    expect(d).toMatch(/holds no other started task/);
    expect(d).toMatch(/Default false/);
    expect(d).toMatch(/Set by whoever manages the Agent/);
  });
});

describe('#6723 Agent.contextCap', () => {
  const d = fieldDescription('contextCap');
  it('names the need for a host that declares worker.reset-context', () => {
    expect(d).toMatch(/only on a host that declares `?worker\.reset-context`?/);
  });
  it('states its no-host outcome: nothing is issued and nothing is recorded', () => {
    expect(d).toMatch(/nothing is issued and nothing is recorded/);
  });
  it('keeps the idle and empty-prompt condition, the one-an-hour limit, who sets it and the SHORT_LIVED exception', () => {
    expect(d).toMatch(/idle at an empty prompt/);
    expect(d).toMatch(/at most one an hour per worker/);
    expect(d).toMatch(/SHORT_LIVED Agent's workers ignore it/);
    expect(d).toMatch(/Set by whoever manages the Agent/);
  });
});

describe('#6723 the same fields on createAgent and updateAgent (acceptance 3)', () => {
  it.each(['createAgent', 'updateAgent'])('%s: the contextCap argument describes the number only', (m) => {
    expect(argDescription(m, 'contextCap')).not.toMatch(/reset/i);
  });
  it.each(['createAgent', 'updateAgent'])('%s: the resetContextAfterTask argument promises no reset', (m) => {
    expect(argDescription(m, 'resetContextAfterTask')).not.toMatch(/\bresets?\b/i);
  });
});
