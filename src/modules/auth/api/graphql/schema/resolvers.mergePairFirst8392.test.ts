import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { approveUserMergeConsent } from '../../../lib/userMergeConsent.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

// amalit-server#8392 (cor:api:010:02, delta Proposed): `mergeUsers` compares the resolved refs with the proof's own
// pair before it judges anything else about them. A starter holding a live proof for (A,B) who names two refs outside
// that pair learns nothing about the accounts behind them: not whether two refs name one account, and never an id.
// Every such pair answers MERGE_CONSENT_REQUIRED, the answer an unknown ref already gets.

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const consentRequired = { extensions: { code: 'MERGE_CONSENT_REQUIRED' } };

/** An ordinary person's unbound sign-in JWT context: no platform role. */
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true, ...extra });
const freshLogin = async (proof: string, userId: string): Promise<AuthRequest> => {
  const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  return person(userId, { login: { at: c.createdAt.getTime(), method: 'email' } });
};
const execute = (ctx: AuthRequest, source: string, target: string, consentProof?: string) =>
  orgMutations.mergeUsers({}, { input: { source, target, ...(consentProof === undefined ? {} : { consentProof }) } }, ctx);

/** A (source) started the merge of A into B, and both accounts approved it. C and D are accounts the proof does not name. */
async function fixture() {
  const a = await db.user.create({ data: { handle: 'm8392-a' } });
  const b = await db.user.create({ data: { handle: 'm8392-b' } });
  const c = await db.user.create({ data: { handle: 'm8392-c' } });
  const d = await db.user.create({ data: { handle: 'm8392-d' } });
  const { proof } = await orgMutations.beginMergeUsersConsent({}, { source: a.id, target: b.id }, person(a.id));
  await approveUserMergeConsent(await freshLogin(proof, a.id), proof, a.id, b.id);
  await approveUserMergeConsent(await freshLogin(proof, b.id), proof, a.id, b.id);
  return { a, b, c, d, proof };
}

/** The refusal as a caller sees it: its message and every extension, as one string. */
async function refusal(call: Promise<unknown>): Promise<{ code: unknown; text: string }> {
  const e = await call.then(() => { throw new Error('expected a refusal'); }, (err: unknown) => err as { message: string; extensions?: Record<string, unknown> });
  return { code: e.extensions?.code, text: JSON.stringify({ message: e.message, extensions: e.extensions ?? {} }) };
}

/** What a pair of refs that name no account answers: the refusal every other pair outside the proof must equal. */
const unknownRefRefusal = (f: Awaited<ReturnType<typeof fixture>>) =>
  refusal(execute(person(f.a.id), 'hrn:user:m8392-nobody', 'hrn:user:m8392-nobody-either', f.proof));

async function nothingMoved(f: Awaited<ReturnType<typeof fixture>>) {
  for (const u of [f.a, f.b, f.c, f.d]) expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).deletedAt).toBeNull();
  expect(await db.userMerge.count()).toBe(0);
  expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(f.proof) } })).consumedAt).toBeNull();
}

describe('#8392 the proof\'s pair is judged before anything else about the refs', () => {
  it('acceptance 1: two refs to one account outside the proof answer MERGE_CONSENT_REQUIRED, with no id, and nothing moves', async () => {
    const f = await fixture();
    const unknown = await unknownRefRefusal(f);
    for (const [source, target] of [[f.c.id, 'hrn:user:m8392-c'], ['hrn:user:m8392-c', f.c.id], [f.c.id, f.c.id]]) {
      const r = await refusal(execute(person(f.a.id), source, target, f.proof));
      expect(r.code).toBe('MERGE_CONSENT_REQUIRED');
      expect(r.text).toBe(unknown.text); // the same code, message and extensions as a pair of unknown refs
      expect(r.text).not.toContain(f.c.id);
    }
    await nothingMoved(f);
  });

  it('acceptance 2: two different live accounts outside the proof answer MERGE_CONSENT_REQUIRED (unchanged)', async () => {
    const f = await fixture();
    await expect(execute(person(f.a.id), f.c.id, f.d.id, f.proof)).rejects.toMatchObject(consentRequired);
    await nothingMoved(f);
  });

  it('a proof-named account paired with itself answers MERGE_CONSENT_REQUIRED too, not a same-account refusal', async () => {
    const f = await fixture();
    const unknown = await unknownRefRefusal(f);
    for (const [source, target] of [[f.a.id, 'hrn:user:m8392-a'], [f.b.id, f.b.id]]) {
      const r = await refusal(execute(person(f.a.id), source, target, f.proof));
      expect(r.code).toBe('MERGE_CONSENT_REQUIRED');
      expect(r.text).toBe(unknown.text);
      expect(r.text).not.toMatch(/"userId"/);
    }
    await nothingMoved(f);
  });

  it('acceptance 3: the proof\'s own pair still merges, and the proof is spent once', async () => {
    const f = await fixture();
    await expect(execute(person(f.a.id), 'hrn:user:m8392-a', f.b.id, f.proof)).resolves.toMatchObject({ id: f.b.id });
    expect((await db.user.findUniqueOrThrow({ where: { id: f.a.id } })).deletedAt).not.toBeNull();
    expect(await db.userMerge.count()).toBe(1);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(f.proof) } })).consumedAt).not.toBeNull();
    await expect(execute(person(f.a.id), f.a.id, f.b.id, f.proof)).rejects.toMatchObject(consentRequired);
    expect(await db.userMerge.count()).toBe(1);
  });

  it('acceptance 4: no refusal of mergeUsers carries the id of an account the caller\'s proof does not name', async () => {
    const f = await fixture();
    const outsider = person(f.d.id);
    // [label, call, refs]: a call whose refusal turns on the refs (the proof is the caller's own) must equal the
    // unknown-ref refusal; a call refused for its proof (none, unknown, another requester's) is refused before any
    // ref is read, with its own message, and is held to the code and the no-id rule only.
    const calls: Array<[string, () => Promise<unknown>, boolean]> = [
      ['no proof', () => execute(person(f.a.id), f.c.id, f.c.id), false],
      ['an unknown proof', () => execute(person(f.a.id), f.c.id, f.c.id, 'no-such-proof'), false],
      ['another requester\'s proof', () => execute(outsider, f.c.id, 'hrn:user:m8392-c', f.proof), false],
      ['C and a second ref to C', () => execute(person(f.a.id), f.c.id, 'hrn:user:m8392-c', f.proof), true],
      ['C and D', () => execute(person(f.a.id), f.c.id, f.d.id, f.proof), true],
      ['the proof\'s source and C', () => execute(person(f.a.id), f.a.id, f.c.id, f.proof), true],
      ['C and the proof\'s target', () => execute(person(f.a.id), f.c.id, f.b.id, f.proof), true],
      ['the pair swapped', () => execute(person(f.a.id), f.b.id, f.a.id, f.proof), true],
      ['a ref that names no account and C', () => execute(person(f.a.id), 'hrn:user:m8392-nobody', f.c.id, f.proof), true],
    ];
    const unknown = await unknownRefRefusal(f);
    for (const [label, call, byRefs] of calls) {
      const r = await refusal(call());
      expect({ label, code: r.code }).toEqual({ label, code: 'MERGE_CONSENT_REQUIRED' });
      if (byRefs) expect({ label, refusal: r.text }).toEqual({ label, refusal: unknown.text }); // code, message and extensions, not only the absence of an id
      for (const id of [f.c.id, f.d.id]) expect({ label, leaks: r.text.includes(id) }).toEqual({ label, leaks: false });
    }
    await nothingMoved(f);
  });

  // #8414 item 4: the resolver no longer checks same-user, because no proof can name such a pair, and that holds only
  // while beginUserMergeConsent refuses one. Pinned through the begin resolver, as a holder of the account.
  it('begin refuses a same-account pair the same way however it is named, with no id, and writes no proof', async () => {
    const f = await fixture();
    const before = await db.userMergeConsent.count();
    const holder = person(f.c.id);
    const begin = (source: string, target: string) => refusal(orgMutations.beginMergeUsersConsent({}, { source, target }, holder));
    const same = await begin(f.c.id, f.c.id);
    expect(same.code).toBe('MERGE_CONSENT_REQUIRED');
    expect(same.text).not.toContain(f.c.id);
    for (const [source, target] of [[f.c.id, 'hrn:user:m8392-c'], ['hrn:user:m8392-c', f.c.id]]) {
      expect(await begin(source, target)).toEqual(same);
    }
    expect(await db.userMergeConsent.count()).toBe(before);
  });
});
