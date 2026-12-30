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

describe('a person holder who does not take part in the App (hadron-internal#248, #8848)', () => {
  const asked = row({ requested_by_worker_id: 'w1', user_id: 'u1', action: 'secret.reveal' });
  const byPerson = row({ user_id: 'u1', action: 'secret.reveal' });

  it('says so, with or without a sentence (an unreadable grant of such a holder names the holder, not the text)', () => {
    expect(unsignableReasonOf(byPerson, 'Reveal the secret.', true)).toBe(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP);
    expect(unsignableReasonOf(byPerson, null, true)).toBe(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP);
  });

  it('WORKER_ASKED is given first when both hold', () => {
    expect(unsignableReasonOf(asked, null, true)).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
    expect(unsignableReasonOf(asked, 'Reveal the secret.', true)).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
  });

  it('is not given when the holder takes part (the default)', () => {
    expect(unsignableReasonOf(byPerson, 'Reveal the secret.')).toBeNull();
    expect(unsignableReasonOf(byPerson, 'Reveal the secret.', false)).toBeNull();
  });

  it('names revokeGrant, like the other grants that stay pending', () => {
    expect(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP).toContain('revokeGrant');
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

describe('the wording is pinned, word for word (a change of sentence is a change of this file)', () => {
  it('WORKER_ASKED', () => { expect(UNSIGNABLE_REASON.WORKER_ASKED).toBe('A worker session asked for this grant for a person, and such a grant is never signed; someone who manages the App can clear it with revokeGrant.'); });
  it('HOLDER_NOT_IN_APP', () => { expect(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP).toBe('The person this grant is held by does not take part in the App, and such a grant is never signed; someone who manages the App can clear it with revokeGrant.'); });
  it('UNREADABLE', () => { expect(UNSIGNABLE_REASON.UNREADABLE).toBe('You cannot sign this grant: you cannot read everything it refers to, or its text cannot be written from its values; someone who can may sign it, or someone who manages the App can clear it with revokeGrant.'); });
  it('COMPLETED', () => { expect(ENDED_REASON.COMPLETED).toBe('This grant was already signed through this request, so there is nothing more to sign.'); });
  it('DECLINED', () => { expect(ENDED_REASON.DECLINED).toBe('This request was declined, so it can no longer be signed; if the grant is still pending, a new signature request can be asked.'); });
  it('EXPIRED', () => { expect(ENDED_REASON.EXPIRED).toBe('This request or the grant itself has expired, so it can no longer be signed through it; if the grant is still pending, a new signature request can be asked.'); });
  it('STALE', () => { expect(ENDED_REASON.STALE).toBe('The grant changed, ended or was revoked after this was requested, so it can no longer be signed through this request; if it is still pending, a new signature request can be asked.'); });
  it('WITHDRAWN', () => { expect(ENDED_REASON.WITHDRAWN).toBe('The person who asked withdrew this request, so it can no longer be signed; if the grant is still pending, a new signature request can be asked.'); });

  it('none names a node, an id or a URN', () => {
    for (const x of [...Object.values(UNSIGNABLE_REASON), ...Object.values(ENDED_REASON)]) expect(x).not.toMatch(/hrn:|urn:|[0-9a-f]{16,}/i);
  });
});
