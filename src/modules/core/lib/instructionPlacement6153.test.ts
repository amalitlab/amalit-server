/**
 * #6153 — the instruction placement judge (`judgeInstructionPlacement` in `instructionRoles.ts`), as a table.
 *
 * The owner's ruling (Holger, #6153): "All instructions must have a valid node role and be placed into a system memory.
 * That should be a core rule." Built for the `prompt` and `chatbot` families; `task` and `process` are a later step.
 *
 * Every kind of the two families, valid and not, against every memory class, in the four situations a write can be in:
 * a NEW node, an existing row left UNCHANGED (role and memory as they were), a ROLE CHANGED in place, and a MEMORY
 * CHANGED (a move). The existing-row promise ("nothing a user already has is refused or changed") is the UNCHANGED
 * column: it admits every row whatever its role and memory.
 */
import { describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import {
  assertInstructionPlacement, instructionPlacementRefusalText, isSystemBoundRole, isValidInstructionRole, judgeInstructionPlacement,
  INSTRUCTION_NOT_IN_SYSTEM_MEMORY_CODE, INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE, INSTRUCTION_ROLE_INVALID_CODE,
  INSTRUCTION_ROLE_INVALID_MESSAGE, taskRoleNotRunnableError,
} from './instructionRoles.js';

const VALID = [
  'prompt', 'prompt.boot.source', 'prompt.boot.rule', 'prompt.boot.rule.house', 'prompt.boot.rule.a.b', 'prompt.boot.compiled',
  'chatbot.conversation', 'chatbot.stage', 'chatbot.prompt',
];
const INVALID = [
  'prompt.other', 'prompt.boot', 'prompt.boot.worker', 'prompt.boot.source.x', 'prompt.boot.compiled.x', 'prompt.template',
  'chatbot', 'chatbot.x', 'chatbot.prompt.x', 'chatbot.conversation.x', 'prompt.', 'chatbot.',
];
/** Outside the two families: never judged (`task`, `process` are a later step; legacy `boot-prompt*` is a stated gap). */
const OUTSIDE = [
  null, '', 'note', 'promptly', 'prompts', 'chatbots', 'task', 'task.role', 'process', 'process.x',
  'boot-prompt', 'boot-prompt.source', 'boot-prompt-rule', 'boot-prompt-rule.house', 'spec', 'question',
];
const CLASSES = ['system', 'knowledge', 'personal', 'private', 'group', 'app'];
const SITUATIONS = ['new', 'unchanged', 'roleChanged', 'memoryChanged'] as const;

const placement = (role: string | null, memoryClass: string, situation: (typeof SITUATIONS)[number]) => {
  const next = { role, memoryId: 'm1', memoryClass };
  switch (situation) {
    case 'new': return { prior: null, next };
    case 'unchanged': return { prior: { role, memoryId: 'm1' }, next };
    case 'roleChanged': return { prior: { role: 'note', memoryId: 'm1' }, next };
    case 'memoryChanged': return { prior: { role, memoryId: 'm0' }, next };
  }
};

describe('#6153 judgeInstructionPlacement: every kind, every class, every situation', () => {
  it('a valid kind: refused outside a system memory unless the row is unchanged; admitted in a system memory', () => {
    for (const role of VALID) for (const cls of CLASSES) for (const sit of SITUATIONS) {
      const want = sit === 'unchanged' || cls === 'system' ? null : INSTRUCTION_NOT_IN_SYSTEM_MEMORY_CODE;
      expect([role, cls, sit, judgeInstructionPlacement(placement(role, cls, sit))]).toEqual([role, cls, sit, want]);
    }
  });

  it('a kind the platform does not know: refused INVALID in every class unless the row is unchanged', () => {
    for (const role of INVALID) for (const cls of CLASSES) for (const sit of SITUATIONS) {
      const want = sit === 'unchanged' ? null : INSTRUCTION_ROLE_INVALID_CODE;
      expect([role, cls, sit, judgeInstructionPlacement(placement(role, cls, sit))]).toEqual([role, cls, sit, want]);
    }
  });

  it('a role outside the two families: never judged', () => {
    for (const role of OUTSIDE) for (const cls of CLASSES) for (const sit of SITUATIONS) {
      expect([role, cls, sit, judgeInstructionPlacement(placement(role, cls, sit))]).toEqual([role, cls, sit, null]);
    }
  });

  it('the existing-row exception needs BOTH the role and the memory unchanged', () => {
    // A row that breaks the rule today, in a knowledge memory.
    const prior = { role: 'prompt.boot.source', memoryId: 'k1' };
    expect(judgeInstructionPlacement({ prior, next: { role: 'prompt.boot.source', memoryId: 'k1', memoryClass: 'knowledge' } })).toBeNull();
    // Same role, another ordinary memory: refused.
    expect(judgeInstructionPlacement({ prior, next: { role: 'prompt.boot.source', memoryId: 'k2', memoryClass: 'knowledge' } }))
      .toBe(INSTRUCTION_NOT_IN_SYSTEM_MEMORY_CODE);
    // Same memory, another bound role: refused.
    expect(judgeInstructionPlacement({ prior, next: { role: 'prompt.boot.rule', memoryId: 'k1', memoryClass: 'knowledge' } }))
      .toBe(INSTRUCTION_NOT_IN_SYSTEM_MEMORY_CODE);
    // Same memory, the role cleared or made ordinary: admitted. Into a system memory: admitted.
    expect(judgeInstructionPlacement({ prior, next: { role: null, memoryId: 'k1', memoryClass: 'knowledge' } })).toBeNull();
    expect(judgeInstructionPlacement({ prior, next: { role: 'note', memoryId: 'k1', memoryClass: 'knowledge' } })).toBeNull();
    expect(judgeInstructionPlacement({ prior, next: { role: 'prompt.boot.source', memoryId: 's1', memoryClass: 'system' } })).toBeNull();
    // An invalid kind already on a row stays; moving it, even into a system memory, is refused as invalid.
    const odd = { role: 'prompt.other', memoryId: 's1' };
    expect(judgeInstructionPlacement({ prior: odd, next: { role: 'prompt.other', memoryId: 's1', memoryClass: 'system' } })).toBeNull();
    expect(judgeInstructionPlacement({ prior: odd, next: { role: 'prompt.other', memoryId: 's2', memoryClass: 'system' } }))
      .toBe(INSTRUCTION_ROLE_INVALID_CODE);
  });

  it('an invalid kind outside a system memory is refused as invalid first', () => {
    expect(judgeInstructionPlacement({ prior: null, next: { role: 'chatbot', memoryId: 'k', memoryClass: 'knowledge' } })).toBe(INSTRUCTION_ROLE_INVALID_CODE);
  });

  it('the two predicates', () => {
    for (const role of [...VALID, ...INVALID]) expect([role, isSystemBoundRole(role)]).toEqual([role, true]);
    for (const role of OUTSIDE) expect([role, isSystemBoundRole(role)]).toEqual([role, false]);
    for (const role of VALID) expect([role, isValidInstructionRole(role)]).toEqual([role, true]);
    for (const role of [...INVALID, ...OUTSIDE]) expect([role, isValidInstructionRole(role)]).toEqual([role, false]);
  });
});

describe('#6153 the refusals', () => {
  const refusal = (role: string, memoryClass: string): GraphQLError => {
    try { assertInstructionPlacement({ prior: null, next: { role, memoryId: 'm', memoryClass } }); } catch (e) { return e as GraphQLError; }
    throw new Error('expected a refusal');
  };

  it('typed GraphQL errors with a fixed message that names no node, memory or person', () => {
    const invalid = refusal('prompt.other', 'system');
    expect(invalid).toBeInstanceOf(GraphQLError);
    expect([invalid.message, invalid.extensions]).toEqual([INSTRUCTION_ROLE_INVALID_MESSAGE, { code: INSTRUCTION_ROLE_INVALID_CODE }]);
    const placed = refusal('prompt', 'knowledge');
    expect([placed.message, placed.extensions]).toEqual([INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE, { code: INSTRUCTION_NOT_IN_SYSTEM_MEMORY_CODE }]);
    // The same message whatever the role: the caller's role is not echoed.
    expect(refusal('prompt.zzz-secret', 'system').message).toBe(INSTRUCTION_ROLE_INVALID_MESSAGE);
    expect(() => assertInstructionPlacement({ prior: null, next: { role: 'prompt', memoryId: 'm', memoryClass: 'system' } })).not.toThrow();
  });

  it('the MCP text of each refusal, and nothing for any other error', () => {
    expect(instructionPlacementRefusalText(refusal('prompt.other', 'system'))).toBe(`[instruction_role_invalid] ${INSTRUCTION_ROLE_INVALID_MESSAGE}`);
    expect(instructionPlacementRefusalText(refusal('prompt', 'group'))).toBe(`[instruction_not_in_system_memory] ${INSTRUCTION_NOT_IN_SYSTEM_MEMORY_MESSAGE}`);
    expect(instructionPlacementRefusalText(taskRoleNotRunnableError())).toBeNull();
    expect(instructionPlacementRefusalText(new Error(INSTRUCTION_ROLE_INVALID_CODE))).toBeNull();
  });
});
