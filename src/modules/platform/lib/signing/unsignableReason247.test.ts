/**
 * hadron-internal#247: `unsignableReasonOf` is the one judgement of whether a grant that is open for signing can be signed by this
 * viewer, and `UNSIGNABLE_REASON` has a sentence for every ended state. The pages that use it are pinned in
 * `grantSigningCeremony3649.test.ts`, `grantSelectionSigning5001.test.ts` and `grantWorkerPersonHolder121.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { UNSIGNABLE_REASON, unsignableReasonOf } from './grantCeremony.js';

const row = (o: Partial<{ requested_by_worker_id: string | null; user_id: string | null; action: string }> = {}) =>
  ({ requested_by_worker_id: null, user_id: null, action: 'schedule.create', ...o });

describe('unsignableReasonOf', () => {
  it('a readable grant nobody refused has no reason', () => {
    expect(unsignableReasonOf(row(), 'Allow the schedule.')).toBeNull();
  });

  it('an unreadable grant (no sentence) says so', () => {
    expect(unsignableReasonOf(row(), null)).toBe(UNSIGNABLE_REASON.UNREADABLE);
  });

  it('a secret.reveal grant a worker session asked for a person says so, with or without a sentence', () => {
    const asked = row({ requested_by_worker_id: 'w1', user_id: 'u1', action: 'secret.reveal' });
    expect(unsignableReasonOf(asked, 'Reveal the secret.')).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
    expect(unsignableReasonOf(asked, null)).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
  });

  it('the worker case is only secret.reveal for a person: another action, or a worker\'s own grant, is not it', () => {
    expect(unsignableReasonOf(row({ requested_by_worker_id: 'w1', user_id: 'u1', action: 'schedule.create' }), 'x')).toBeNull();
    expect(unsignableReasonOf(row({ requested_by_worker_id: 'w1', user_id: null, action: 'secret.reveal' }), 'x')).toBeNull();
    expect(unsignableReasonOf(row({ requested_by_worker_id: null, user_id: 'u1', action: 'secret.reveal' }), 'x')).toBeNull();
  });
});

describe('UNSIGNABLE_REASON', () => {
  it('every sentence is one non-empty line, and only the two grants that stay pending name revokeGrant', () => {
    for (const s of Object.values(UNSIGNABLE_REASON)) expect(s).toMatch(/^[^\n]+\.$/);
    expect(UNSIGNABLE_REASON.WORKER_ASKED).toContain('revokeGrant');
    expect(UNSIGNABLE_REASON.UNREADABLE).toContain('revokeGrant');
    expect(UNSIGNABLE_REASON.EXPIRED).not.toContain('revokeGrant');
    expect(UNSIGNABLE_REASON.STALE).not.toContain('revokeGrant');
  });
});
