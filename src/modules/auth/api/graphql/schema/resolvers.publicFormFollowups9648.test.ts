/**
 * #9648 (follow-ups to #9619, PR 1): the invitation lookup counts in its own bucket class; the shared-address setting is parsed once per value.
 * The real HTTP path is src/composition/test/publicFormRealPath9648.test.ts. Addresses here are in 198.19.0.0/24 (RFC 2544), outside the ranges the other public-form tests use.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import {
  admitInvitationLookupRate, admitWaitingListRate, INVITATION_LOOKUP_CLASS, sharedFormAddresses, WAITING_LIST_FORM_CLASS,
} from '../../../lib/rateLimit/index.js';

beforeEach(async () => {
  await cleanDb(db);
  await db.waitingListItem.deleteMany({});
});

describe('the invitation lookup counts in its own bucket class', () => {
  it('a lookup writes INVITATION_LOOKUP rows and no WAITING_LIST_FORM row; a waiting-list write the reverse', async () => {
    const ident = { ip: '198.19.0.30', internal: false } as const;
    await admitInvitationLookupRate(db, ident, {});
    expect(await db.rateLimitBucket.count({ where: { fieldClass: INVITATION_LOOKUP_CLASS } })).toBeGreaterThan(0);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: WAITING_LIST_FORM_CLASS } })).toBe(0);
    await db.rateLimitBucket.deleteMany({});
    await admitWaitingListRate(db, ident, {});
    expect(await db.rateLimitBucket.count({ where: { fieldClass: WAITING_LIST_FORM_CLASS } })).toBeGreaterThan(0);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: INVITATION_LOOKUP_CLASS } })).toBe(0);
  });
});

describe('the shared-address setting is parsed once per value', () => {
  it('the same value answers the same set; a new value is parsed again; a bad value is never kept', () => {
    const first = sharedFormAddresses('198.19.0.40, 198.19.0.41');
    expect(sharedFormAddresses('198.19.0.40, 198.19.0.41')).toBe(first);
    expect([...first]).toEqual(['198.19.0.40', '198.19.0.41']);
    const other = sharedFormAddresses('198.19.0.42');
    expect(other).not.toBe(first);
    expect(() => sharedFormAddresses('nope')).toThrow(/"nope"/);
    expect(() => sharedFormAddresses('nope')).toThrow(/"nope"/);
    expect(sharedFormAddresses('198.19.0.42')).toBe(other);
  });
});
