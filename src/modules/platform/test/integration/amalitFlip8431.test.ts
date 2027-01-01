/**
 * #8431 (cor:dmo:130:01, cor:acl:140:07, :09; Holger, QYE B): new signature, grant and selection requests pin the `amalit-*`
 * payload tag and the terms tag of the same prefix; a request opened before the flip keeps its `hadron-*` pin and stays valid;
 * a pin that mixes the two prefixes is refused. Real request creators against a real database; the pre-flip rows are written
 * straight into the tables, in the shape the earlier image wrote.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { newSigningRequestId } from '../../../core/lib/signing/requests.js';
import { dropTestActions, insertGrant, seedWorld, type World } from '../grantFixtures3668.js';
import { grantTermsFromRow, grantTermsHash, GRANT_TERMS_V1, GRANT_TERMS_V1_AMALIT, type GrantTerms } from '../../lib/grants/terms.js';
import { createGrantSigningRequestInTransaction } from '../../lib/signing/grantRequests.js';
import { createGrantSelectionInTransaction } from '../../lib/signing/grantSelectionRequests.js';
import { grantEnded, readGrant } from '../../lib/signing/grantCeremony.js';

let w: World;
beforeEach(async () => { await cleanDb(db); w = await seedWorld(); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const requester = () => ({ userId: w.userId, appId: null, workerId: null, sessionId: null });
const termsOfGrant = async (id: string): Promise<GrantTerms> => {
  const g = (await readGrant(db as never, id, w.appId))!;
  return grantTermsFromRow({
    appId: g.app_id, userId: g.user_id, agentId: g.agent_id, workerId: g.worker_id, granteeAppId: g.grantee_app_id,
    action: g.action, values: g.action_values, startsAt: g.starts_at, expiresAt: g.expires_at, maxUses: g.max_uses, reason: g.reason,
  });
};
const now = () => new Date();

describe('a new one-grant request pins amalit-grant-signature-v2 (#8365; v1 under #8431) and the amalit terms hash', () => {
  it('the payload tag and the terms hash are of one prefix, and the hadron hash of the same terms differs', async () => {
    const g = await insertGrant(w);
    const req = await db.$transaction((tx) => createGrantSigningRequestInTransaction(tx, g, { appId: w.appId, requester: requester() }));
    const terms = await termsOfGrant(g);
    expect(req.payloadVersion).toBe('amalit-grant-signature-v2');
    expect(req.termsHash).toBe(grantTermsHash(terms, GRANT_TERMS_V1_AMALIT));
    expect(req.termsHash).not.toBe(grantTermsHash(terms, GRANT_TERMS_V1));
    // The ceremony's stale check agrees with the pin the creator wrote: the fresh request is current, not STALE.
    const row = (await readGrant(db as never, g, w.appId))!;
    expect(grantEnded(row, { id: req.id, grantId: g, version: req.version, termsHash: req.termsHash, payloadVersion: req.payloadVersion }, now())).toBeNull();
  });
});

describe('a new selection and every item pin amalit-grant-selection-signature-v1 and the amalit terms hash', () => {
  it('the selection and each item carry the one tag, each item the amalit hash of its own grant\'s terms', async () => {
    const [a, b] = [await insertGrant(w), await insertGrant(w)];
    const sel = await db.$transaction((tx) => createGrantSelectionInTransaction(tx, [a, b], { appId: w.appId, requester: requester() }));
    expect(sel.payloadVersion).toBe('amalit-grant-selection-signature-v1');
    expect(sel.items).toHaveLength(2);
    for (const item of sel.items) {
      expect(item.payloadVersion).toBe('amalit-grant-selection-signature-v1');
      const terms = await termsOfGrant(item.grantId);
      expect(item.termsHash).toBe(grantTermsHash(terms, GRANT_TERMS_V1_AMALIT));
      const row = (await readGrant(db as never, item.grantId, w.appId))!;
      expect(grantEnded(row, { id: item.id, grantId: item.grantId, version: item.version, termsHash: item.termsHash, payloadVersion: item.payloadVersion }, now())).toBeNull();
    }
  });

  it('an item whose payload tag differs from its selection\'s is REFUSED by the database (the terms hash against its tag is judged by the ceremony: grantEnded, below)', async () => {
    const a = await insertGrant(w);
    const sel = await db.$transaction((tx) => createGrantSelectionInTransaction(tx, [a], { appId: w.appId, requester: requester() }));
    const b = await insertGrant(w);
    const terms = await termsOfGrant(b);
    await expect(db.$executeRaw`INSERT INTO grant_signing_requests
      (id, grant_id, version, terms_hash, payload_version, requester_user_id, created_at, expires_at, selection_id, position_in_selection)
      SELECT ${newSigningRequestId()}, ${b}, 1, ${grantTermsHash(terms, GRANT_TERMS_V1)}, 'hadron-grant-selection-signature-v1', ${w.userId},
             hadron_signing_now(), hadron_signing_now() + interval '1 hour', ${sel.id}, 1`).rejects.toThrow(/must carry its selection's payload version/);
  });
});

describe('a request opened before the flip keeps its hadron-* pin and stays valid', () => {
  it('a hadron-pinned one-grant request with the hadron terms hash is current, and the same pin under the amalit tag is STALE', async () => {
    const g = await insertGrant(w);
    const terms = await termsOfGrant(g);
    const id = newSigningRequestId();
    await db.$executeRaw`INSERT INTO grant_signing_requests (id, grant_id, version, terms_hash, payload_version, requester_user_id, created_at, expires_at)
      SELECT ${id}, ${g}, 1, ${grantTermsHash(terms, GRANT_TERMS_V1)}, 'hadron-grant-signature-v1', ${w.userId}, hadron_signing_now(), hadron_signing_now() + interval '1 hour'`;
    const kept = await db.grantSigningRequest.findUniqueOrThrow({ where: { id } });
    expect(kept.payloadVersion).toBe('hadron-grant-signature-v1');
    const row = (await readGrant(db as never, g, w.appId))!;
    const pins = { id, grantId: g, version: kept.version, termsHash: kept.termsHash, payloadVersion: kept.payloadVersion };
    expect(grantEnded(row, pins, now())).toBeNull();
    // A mixed pair is refused: the hadron hash under the amalit tag, and the amalit hash under the hadron tag.
    expect(grantEnded(row, { ...pins, payloadVersion: 'amalit-grant-signature-v1' }, now())).toBe('STALE');
    expect(grantEnded(row, { ...pins, termsHash: grantTermsHash(terms, GRANT_TERMS_V1_AMALIT) }, now())).toBe('STALE');
  });
});
