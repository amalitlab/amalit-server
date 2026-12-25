import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { beginUserMergeConsent } from '../../../lib/userMergeConsent.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import type { ImpersonationContext } from '../../../lib/auth/impersonation.js';

// amalit-server#8299 (hrn:node:hadronmemory.com:specs:cor:api:010:02, 'Who May Call It': "Never an App key, an App, an
// impersonated session, or a session bound to a worker"): approving a merge consent is a person-only act, so its door is
// the shared person gate (requirePersonAsThemselves), as begin's is since #8292, not a hand-written list. A caller who may
// not approve is refused FORBIDDEN before the proof is read; MERGE_CONSENT_REQUIRED stays the answer for a problem with
// the proof or the fresh login. Each non-person shape below carries signed login evidence for a party of the consent,
// so only the gate stands between it and an approval.

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const forbidden = { extensions: { code: 'FORBIDDEN' } };
const consentRequired = { extensions: { code: 'MERGE_CONSENT_REQUIRED' } };

/** Two accounts and an admin-started consent between them; `party` is the source holder with a fresh login. */
async function consent() {
  const admin = await db.user.create({ data: { handle: 'm8299-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'm8299-source' } });
  const target = await db.user.create({ data: { handle: 'm8299-target' } });
  const { proof } = await beginUserMergeConsent(db, source.id, target.id, admin.id, transportRateIdentity({ workerCredential: null, userId: admin.id }));
  const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  const party = (extra: Partial<AuthRequest> = {}): AuthRequest =>
    ({ workerCredential: null, db, userId: source.id, roles: ['READER'], login: { at: row.createdAt.getTime(), method: 'email' }, ...extra });
  const approve = (ctx: AuthRequest, p: string = proof) =>
    orgMutations.approveMergeUsersConsent({}, { proof: p, source: source.id, target: target.id }, ctx);
  const untouched = async () => expect(await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
  return { source, target, proof, row, party, approve, untouched };
}

/** A db whose merge-consent table throws on any read: the call must be refused before it looks at a proof. */
const noProofReads = new Proxy(db, {
  get(t, k, r) {
    if (k === 'userMergeConsent') throw new Error('#8299: the proof was read before the caller was judged');
    return Reflect.get(t, k, r);
  },
}) as typeof db;

/** Runs a call in the request-actor scope a shape needs; most need none. */
type Scope = <T>(fn: () => Promise<T>) => Promise<T>;
const plain: Scope = (fn) => fn();
interface Shape { label: string; extra: Partial<AuthRequest>; scope?: Scope }

/** Each non-person shape the shared gate names, as the party with signed login evidence. */
const NON_PERSON: Shape[] = [
  { label: 'a refused session binding', extra: { sessionBindingRefused: true } },
  { label: 'a worker credential', extra: { workerCredential: { id: 'cred', sessionId: 'sess', workerId: 'worker' } } as Partial<AuthRequest> },
  { label: 'a bound MCP worker', extra: {}, scope: (fn) => runAsActor({ workerId: 'm8299-worker', agentId: 'm8299-agent' }, fn) },
  { label: 'an ambiguous MCP actor', extra: {}, scope: (fn) => runAsActor({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] }, fn) },
  { label: 'a run principal', extra: { clientId: 'run:m8299-run' } },
];

const impersonation: ImpersonationContext = { sessionId: 'imp', actorUserId: 'admin', orgId: 'org', expiresAt: new Date(Date.now() + 60_000) };
/** The credential classes approve refused by its own list before #8299 (with MERGE_CONSENT_REQUIRED); now FORBIDDEN, as begin. */
const CREDENTIAL_CLASSES: Shape[] = [
  { label: 'a user API key', extra: { apiKeyId: 'key' } },
  { label: 'an App key', extra: { appId: 'app', appKeyId: 'app-key' } as Partial<AuthRequest> },
  { label: 'a session-bound credential', extra: { sessionId: 'session' } },
  { label: 'an impersonation', extra: { impersonation } },
  { label: 'no user', extra: { userId: undefined } },
];

describe('#8299 only a person acting as themselves approves a merge consent', () => {
  it.each(NON_PERSON)('a party through $label, with signed login evidence, is refused FORBIDDEN and the consent is untouched', async ({ extra, scope = plain }) => {
    const c = await consent();
    await expect(scope(() => c.approve(c.party(extra)))).rejects.toMatchObject(forbidden);
    await c.untouched();
  });

  it.each(CREDENTIAL_CLASSES)('a party through $label is refused FORBIDDEN, the code begin gives, and the consent is untouched', async ({ extra }) => {
    const c = await consent();
    await expect(c.approve(c.party(extra))).rejects.toMatchObject(forbidden);
    await c.untouched();
  });

  it.each([...NON_PERSON, ...CREDENTIAL_CLASSES])('$label is refused before the proof is read: a db that throws on the consent table answers FORBIDDEN', async ({ extra, scope = plain }) => {
    const c = await consent();
    await expect(scope(() => c.approve(c.party({ ...extra, db: noProofReads })))).rejects.toMatchObject(forbidden);
    await expect(scope(() => c.approve(c.party({ ...extra, db: noProofReads }), 'no-such-proof'))).rejects.toMatchObject(forbidden);
  });

  it('a person with signed login evidence still approves, and the approval is sealed on the row', async () => {
    const c = await consent();
    await expect(c.approve(c.party())).resolves.toBe(true);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { id: c.row.id } })).sourceLoginAt).toEqual(new Date(c.row.createdAt.getTime()));
  });

  it('a person keeps MERGE_CONSENT_REQUIRED for a proof or login problem: no login, a stale login, an unknown proof', async () => {
    const c = await consent();
    await expect(c.approve(c.party({ login: undefined }))).rejects.toMatchObject(consentRequired);
    await expect(c.approve(c.party({ login: { at: c.row.createdAt.getTime() - 1, method: 'email' } }))).rejects.toMatchObject(consentRequired);
    await expect(c.approve(c.party(), 'no-such-proof')).rejects.toMatchObject(consentRequired);
    await c.untouched();
  });
});
