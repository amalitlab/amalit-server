/**
 * #6114 (slice 2 of #6106): the weight expression and a task's own weight, pure. Draft rule (Proposed, unminted):
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:agt:task-weight-and-worker-limit, rules 2 to 4.
 *
 * What these pin: the expression reads only the task facts named (never `properties`, QWX A; no clock; no computed path;
 * not the whole bag); the edge-condition engine's operator allowlist still holds; a failure or a missing input weighs 1;
 * every result is held to 0.1..100; no expression is slice 1's rule; a task weight is 0.1..100 in hundredths.
 */
import { describe, expect, it } from 'vitest';
import {
  TASK_WEIGHT_INPUTS, WEIGHT_EXPRESSION_MAX_LENGTH, parseTaskWeight, parseWeightExpression, weighTask, weighingRuleOf,
  type TaskWeightFacts, type WeighingRule,
} from './taskWeight.js';
import { validateEdgeCondition } from '../../../core/lib/edge-conditions/index.js';

const facts = (over: Partial<TaskWeightFacts> = {}): TaskWeightFacts => ({
  status: 'started', openChildren: 0, source: 'https://github.com/acme/app/issues/7', references: [{ kind: 'pull_request', target: 'https://github.com/acme/app/pull/9' }],
  requiredRole: 'server-engineer', weightHundredths: 100, ...over,
});
const rule = (expression: unknown, waitingTaskWeightHundredths = 25): WeighingRule =>
  weighingRuleOf({ waitingTaskWeightHundredths, weightExpression: expression === null ? null : JSON.stringify(expression) });
const refused = (expr: unknown) => {
  const r = parseWeightExpression(typeof expr === 'string' ? expr : JSON.stringify(expr));
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.message;
};

describe('writing an expression: only the named task facts, never properties or a clock', () => {
  it('accepts every named input', () => {
    for (const name of TASK_WEIGHT_INPUTS) expect(parseWeightExpression(JSON.stringify({ '==': [{ var: name }, 1] })).ok).toBe(true);
  });
  it('refuses properties, in any spelling (QWX A)', () => {
    expect(refused({ var: 'task.properties.complexity' })).toContain('not an input');
    expect(refused({ var: 'task.properties' })).toContain('not an input');
    expect(refused({ var: 'properties.complexity' })).toContain('not an input');
    expect(refused({ missing: ['task.properties.size'] })).toContain('not an input');
    expect(refused({ missing_some: [1, ['task.properties.size']] })).toContain('not an input');
    // Review P3 (Jack): json-logic also takes one field as a bare string; it is judged, and a computed field list refused.
    expect(refused({ missing: 'task.properties.size' })).toContain('not an input');
    expect(refused({ missing: [{ var: 'task.source' }] })).toContain('literal field names');
    expect(refused({ missing_some: [1, { var: 'task.source' }] })).toContain('literal field names');
  });
  it('reads a field named by the string form of missing', () => {
    const r = parseWeightExpression(JSON.stringify({ or: [{ and: [{ missing: 'task.source' }, 2] }, 1] }));
    expect(r.ok && r.parsed.reads).toEqual(['task.source']);
  });
  it('refuses the clock builtins and every edge scope', () => {
    for (const path of ['now()', 'today()', 'memory.x', 'chat.x', 'agent.x', 'message.data.x', 'task.title', 'task.description', 'task']) {
      expect(refused({ var: path })).toBeTruthy();
    }
  });
  it('refuses a computed var path and the whole data bag, so nothing is read unjudged', () => {
    expect(refused({ var: { var: 'task.source' } })).toContain('literal');
    expect(refused({ var: [{ var: 'task.source' }, 0] })).toContain('literal');
    expect(refused({ var: '' })).toContain('not an input');
    expect(refused({ var: [] })).toContain('whole data bag');
    expect(refused({ var: null })).toContain('whole data bag');
    expect(refused({ var: 3 })).toContain('literal');
  });
  it('keeps the engine allowlist: no if, cat, map, reduce or log', () => {
    for (const op of ['if', 'cat', 'map', 'reduce', 'log', 'substr', 'max']) expect(refused({ [op]: [1, 2] })).toContain('allowlist');
  });
  it('refuses a text over 2,000 characters, non-JSON and a bare value', () => {
    const long = JSON.stringify({ '+': [1, 'x'.repeat(WEIGHT_EXPRESSION_MAX_LENGTH)] });
    expect(refused(long)).toContain('2000');
    expect(refused('{not json')).toContain('not JSON');
    expect(refused('3')).toContain('not a JSONLogic expression');
  });
  it('the edge condition keeps its own rules (memory scope and the clock stay allowed there)', () => {
    expect(validateEdgeCondition({ '<': [{ var: 'now()' }, { var: 'memory.deadline' }] }).ok).toBe(true);
    expect(validateEdgeCondition({ var: { var: 'memory.x' } }).ok).toBe(true);
    // #6332 A3: `task.` in an edge condition is the chatbot's saved task value (read only in a chat's turn), not this
    // file's task facts; a weight expression's other facts stay unknown there.
    expect(validateEdgeCondition({ var: 'task.source' }).ok).toBe(true);
    expect(validateEdgeCondition({ var: 'properties.source' }).ok).toBe(false);
  });
});

describe('judging an expression (S2): plain string tests on raw facts', () => {
  const tracker = { or: [{ and: [{ in: ['github.com/acme', { var: 'task.source' }] }, 3] }, 1] };
  it('a source naming the tracker counts 3; another counts 1', () => {
    expect(weighTask(facts(), rule(tracker))).toMatchObject({ weightHundredths: 300, basis: 'EXPRESSION', expressionResult: 3 });
    expect(weighTask(facts({ source: 'hrn:node:x' }), rule(tracker))).toMatchObject({ weightHundredths: 100, basis: 'EXPRESSION' });
  });
  it('reads reference kinds as the API spells them, and urls raw', () => {
    const e = { or: [{ and: [{ in: ['PULL_REQUEST', { var: 'task.referenceKinds' }] }, 2] }, 1] };
    expect(weighTask(facts(), rule(e)).weightHundredths).toBe(200);
    const u = { or: [{ and: [{ in: ['https://github.com/acme/app/pull/9', { var: 'task.referenceUrls' }] }, 0.5] }, 1] };
    expect(weighTask(facts(), rule(u)).weightHundredths).toBe(50);
  });
  it('reads open children, status (API spelling), required role and the task weight', () => {
    const e = { '*': [{ var: 'task.weight' }, { or: [{ and: [{ '==': [{ var: 'task.status' }, 'STARTED'] }, { '>': [{ var: 'task.openChildren' }, 0] }, 0.25] }, 1] }] };
    expect(weighTask(facts({ openChildren: 2, weightHundredths: 200 }), rule(e)).weightHundredths).toBe(50);
    expect(weighTask(facts({ openChildren: 0, weightHundredths: 200 }), rule(e)).weightHundredths).toBe(200);
    // a pending task with an open child is not waiting, by this expression's own test
    expect(weighTask(facts({ status: 'pending', openChildren: 1, weightHundredths: 200 }), rule(e)).weightHundredths).toBe(200);
    expect(weighTask(facts(), rule({ or: [{ and: [{ '==': [{ var: 'task.requiredRole' }, 'server-engineer'] }, 4] }, 1] })).weightHundredths).toBe(400);
  });
  it('lists each input it read with the value given, in the inputs order', () => {
    const w = weighTask(facts(), rule({ '+': [{ var: 'task.weight' }, { var: 'task.openChildren' }] }));
    expect(w.inputs).toEqual([{ name: 'task.openChildren', value: 0 }, { name: 'task.weight', value: 1 }]);
  });
  it('a task whose facts carry a weight in properties is not read: there is no input for it (S3)', () => {
    // The facts type has no properties at all; an expression that tries is refused at write (above) and weighs 1 if stored.
    expect(weighTask(facts(), weighingRuleOf({ waitingTaskWeightHundredths: 25, weightExpression: JSON.stringify({ var: 'task.properties.weight' }) })))
      .toMatchObject({ weightHundredths: 100, basis: 'FALLBACK', fallbackReason: 'the stored expression is not valid' });
  });
});

describe('fail closed: a failure or a missing input weighs 1, never less', () => {
  it('a missing (null) input gives 1 and names it', () => {
    expect(weighTask(facts({ source: null }), rule({ or: [{ and: [{ in: ['x', { var: 'task.source' }] }, 0.1] }, 0.1] })))
      .toMatchObject({ weightHundredths: 100, basis: 'FALLBACK', fallbackReason: 'missing input task.source' });
    expect(weighTask(facts({ requiredRole: null }), rule({ var: 'task.requiredRole' }))).toMatchObject({ weightHundredths: 100, basis: 'FALLBACK' });
  });
  it('a result that is not a finite number gives 1', () => {
    for (const e of [{ '==': [1, 1] }, { var: 'task.source' }, { '/': [1, 0] }, { '-': [{ var: 'task.source' }, 1] }, { var: 'task.referenceKinds' }]) {
      expect(weighTask(facts(), rule(e))).toMatchObject({ weightHundredths: 100, basis: 'FALLBACK', fallbackReason: 'the expression gave no number' });
    }
  });
  it('a stored text that no longer parses weighs every task 1, not the lighter waiting weight', () => {
    const r = weighingRuleOf({ waitingTaskWeightHundredths: 10, weightExpression: '{broken' });
    expect(weighTask(facts({ openChildren: 3 }), r)).toMatchObject({ weightHundredths: 100, basis: 'FALLBACK' });
  });
});

describe('floor and ceiling hold every result', () => {
  it('0 and negatives become 0.1; 5000 becomes 100; a fraction rounds to hundredths', () => {
    expect(weighTask(facts(), rule({ '-': [0, 0] })).weightHundredths).toBe(10);
    expect(weighTask(facts(), rule({ '-': [0, 7] })).weightHundredths).toBe(10);
    expect(weighTask(facts(), rule({ '*': [50, 100] })).weightHundredths).toBe(10_000);
    expect(weighTask(facts(), rule({ '/': [1, 3] })).weightHundredths).toBe(33);
  });
});

describe('no expression: slice 1 rule unchanged', () => {
  it('a started task with an open child weighs the waiting weight; any other 1; the task weight is not applied', () => {
    expect(weighTask(facts({ openChildren: 1, weightHundredths: 900 }), rule(null))).toMatchObject({ weightHundredths: 25, basis: 'WAITING', inputs: [] });
    expect(weighTask(facts({ openChildren: 0, weightHundredths: 900 }), rule(null))).toMatchObject({ weightHundredths: 100, basis: 'DEFAULT' });
    expect(weighTask(facts({ status: 'pending', openChildren: 2 }), rule(null))).toMatchObject({ weightHundredths: 100, basis: 'DEFAULT' });
  });
});

describe('a task weight as sent (setAgentTaskWeight)', () => {
  it('0.1 to 100 with at most two decimals, in hundredths', () => {
    expect(parseTaskWeight(0.1)).toBe(10);
    expect(parseTaskWeight(1)).toBe(100);
    expect(parseTaskWeight(2.75)).toBe(275);
    expect(parseTaskWeight(100)).toBe(10_000);
  });
  it('anything else is null (refused), nothing rounded into range', () => {
    for (const v of [0, 0.09, 0.001, 100.01, 101, -1, 1.234, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) expect(parseTaskWeight(v)).toBeNull();
  });
});
