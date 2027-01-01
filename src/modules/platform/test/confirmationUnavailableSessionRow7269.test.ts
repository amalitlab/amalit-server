/**
 * #7269: the third WORKER_SESSION predicate of the passkey confirmation gate, a session row that names a worker, read from the
 * row and never from a client flag. Lives in `platform`'s tests because it builds a worker (`platform`'s table); the rest of the
 * #7269 pins are in `auth` (`actConfirmationUnavailable7269.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey } from '../../auth/test/softPasskey.js';
import { confirmActOrStage } from '../../auth/lib/actConfirmation/requests.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'localhost'); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'http://localhost:4000');
  await cleanDb(db);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#7269 the session-row worker shape', () => {
  it('a session row that names a worker is WORKER_SESSION with no request actor (the row is read, never a client flag)', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Q7269 Org', urn: `q7269-${generateId().slice(0, 8).toLowerCase()}` } });
    const user = (await db.user.create({ data: { email: `${generateId()}@q7269.test`, handle: `u-${generateId().slice(0, 8).toLowerCase()}` } })).id;
    await insertSoftPasskey(db, user, softPasskey(), { rpId: 'localhost' });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'A7269', urn: `q7269-app-${generateId().slice(0, 6).toLowerCase()}` } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'a7269', urn: `a7269-${generateId().slice(0, 6).toLowerCase()}` } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'w7269', slug: `w7269-${generateId().slice(0, 6).toLowerCase()}` } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, workerId: worker.id, agentId: agent.id } as never });
    const e = await db.$transaction((tx) => confirmActOrStage(tx, { db: tx, userId: user, roles: [], sessionId: session.id } as never, 'ACCOUNT_DELETE', {}))
      .then(() => { throw new Error('expected a refusal'); }, (err) => err as Error & { extensions: Record<string, unknown> });
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason: 'WORKER_SESSION' });
    expect(await db.$queryRaw`SELECT id FROM act_confirmation_requests`).toEqual([]);
  });
});
