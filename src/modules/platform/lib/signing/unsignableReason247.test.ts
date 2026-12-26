/**
 * hadron-internal#247: `unsignableReasonOf` is the one judgement of whether a grant that is open for signing can be signed by this
 * viewer, and `UNSIGNABLE_REASON` has a sentence for every ended state. The pages that use it are pinned in
 * `grantSigningCeremony3649.test.ts`, `grantSelectionSigning5001.test.ts` and `grantWorkerPersonHolder121.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { ENDED_REASON, UNSIGNABLE_REASON, endedAnswer, unsignableReasonOf } from './grantCeremony.js';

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

describe('the sentences', () => {
  it('every one is a single line, and only the two grants that stay pending name revokeGrant', () => {
    for (const x of [...Object.values(UNSIGNABLE_REASON), ...Object.values(ENDED_REASON)]) expect(x).toMatch(/^[^\n]+\.$/);
    expect(UNSIGNABLE_REASON.WORKER_ASKED).toContain('revokeGrant');
    expect(UNSIGNABLE_REASON.UNREADABLE).toContain('revokeGrant');
    for (const x of Object.values(ENDED_REASON)) expect(x).not.toContain('revokeGrant');
  });

  it('an ended request answers with the sentence for its state, and an unknown state with none', () => {
    for (const state of ['COMPLETED', 'DECLINED', 'EXPIRED', 'STALE', 'WITHDRAWN'] as const) {
      expect(endedAnswer(state)).toEqual({ outcome: 'ended', state, unsignableReason: ENDED_REASON[state] });
    }
    expect(endedAnswer('NOPE')).toEqual({ outcome: 'ended', state: 'NOPE', unsignableReason: null });
  });

  it('no ended sentence promises a new request will work: each is conditional on the grant still being pending', () => {
    for (const [state, x] of Object.entries(ENDED_REASON)) {
      if (state !== 'COMPLETED') expect(x, state).toMatch(/if (the grant|it) is still pending/);
    }
  });
});
