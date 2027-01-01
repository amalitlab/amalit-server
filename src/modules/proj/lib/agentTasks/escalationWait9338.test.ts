/**
 * #9338 (cor:agt:060:06, Holger QAOA): the escalation wait's pure bound and its migration pair. The matcher and the setter are
 * pinned in src/modules/team/test/integration/matcher.escalationWait9338.test.ts.
 */
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { effectiveEscalationWaitMinutes, maxEscalationWaitMinutes } from './stall.js';

describe('#9338 the wait the matcher applies', () => {
  it('null, unset and 0 are no wait', () => {
    expect(effectiveEscalationWaitMinutes(null)).toBe(0);
    expect(effectiveEscalationWaitMinutes({})).toBe(0);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: null, assignmentMinutes: 5 })).toBe(0);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 0 })).toBe(0);
  });

  it('is limited to the alarm window less two minutes, never below 0, the default window being 30', () => {
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 10 })).toBe(10);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 10_080 })).toBe(28);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 10, assignmentMinutes: 8 })).toBe(6);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 10, assignmentMinutes: 2 })).toBe(0);
    expect(effectiveEscalationWaitMinutes({ escalationWaitMinutes: 10, assignmentMinutes: 1 })).toBe(0);
    expect([maxEscalationWaitMinutes(30), maxEscalationWaitMinutes(3), maxEscalationWaitMinutes(1)]).toEqual([28, 1, 0]);
  });
});

describe('#9338 the migration', () => {
  const file = (rel: string) => readFileSync(new URL(`../../../../../prisma/${rel}`, import.meta.url), 'utf8');

  it('carries the invariants file with the CHECK NOT VALID, adds one nullable column and touches no other constraint', () => {
    const migration = file('migrations/20261229110000_agent_task_escalation_wait/migration.sql');
    const source = file('agent-task-escalation-wait-invariants.sql');
    expect(migration).toContain(source.replace(/(ADD CONSTRAINT chk_[a-z_]+ CHECK \([\s\S]*?\n\));/g, '$1 NOT VALID;'));
    expect(migration.match(/ADD CONSTRAINT/g)).toHaveLength(1);
    expect(migration.match(/\) NOT VALID;/g)).toHaveLength(1);
    const statements = migration.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    expect(statements).not.toMatch(/chk_agent_task_stall_schedule_range|chk_agent_task_stall_schedule_waiting_max|agent_tasks\b/);
    const adds = migration.match(/ADD COLUMN[^;]*;/g) ?? [];
    expect(adds).toHaveLength(1);
    expect(adds[0]).toContain('"escalation_wait_minutes" INTEGER');
    expect(adds[0]).not.toMatch(/NOT NULL|DEFAULT/);
    expect(file('post-push.sql')).toContain('\\ir agent-task-escalation-wait-invariants.sql');
  });

  it('a separate migration validates the CHECK, alone', () => {
    const validate = file('migrations/20261229110100_agent_task_escalation_wait_validate/migration.sql');
    expect(validate.split('\n').filter((l) => l.trim() && !l.startsWith('--'))).toEqual([
      'ALTER TABLE "agent_task_stall_schedule" VALIDATE CONSTRAINT "chk_agent_task_stall_schedule_escalation_wait";',
    ]);
  });
});
