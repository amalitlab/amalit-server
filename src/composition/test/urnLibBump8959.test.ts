/**
 * #8959 + #8534 + #8836: the pin of `@amalit/urn-lib-js` moves to 0.2.0, and the server keeps what it read and held.
 *
 * - #8534 (urn-lib-js#75): the library's gate refuses a scheme in any case but lower. `resolveSecretRef` lower-cases the
 *   scheme of a secret URN before the gate, so the any-case reads of #7579 keep resolving; the root and name keep their case.
 * - #8836 (urn-lib-js#80, QAGD = b): the library refuses white space at the very end of a URN. `splitNodeUrnTolerant`'s
 *   retry on the text before an unregistered `#fragment` gives that white space back to the loc, so a stored `foo #bar` keeps
 *   decomposing as it did, and `foo#bar` is unchanged.
 * - #8959 (urn-lib-js#91, hrn:node:hadronmemory.com:specs:cor:urn:010:01): `validateOrgSlug` and `validateUserHandle`
 *   refuse a `tmp-` root. A name the caller already holds is not refused for its prefix; a new claim is.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { UrnNotQualifiedError, UrnParseError, validateOrgSlug, validateUserHandle } from '../../shared/lib/urn.js';
import { splitNodeUrnTolerant } from '../../modules/core/lib/splitNodeUrnTolerant.js';
import { resolveSecretRef } from '../../modules/platform/lib/entityRef/secretRef.js';
import { SecretNotFoundError } from '../../shared/lib/entityRef/errors.js';
import { normalizeHandle, userHandleRoot } from '../../modules/auth/lib/userHandle.js';
import { validateOrgRoot } from '../../modules/auth/lib/org/orgRoot.js';
import { validateKeepingHeldTmp } from '../../modules/auth/lib/principal/heldTmpRoot.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { encryptToken } from '../../shared/lib/tokenCrypto.js';

const failureOf = (fn: () => unknown): unknown => { try { fn(); } catch (e) { return e; } return null; };

describe('#8836 the tolerant split decomposes a stored loc with trailing white space before a "#"', () => {
  const memory = 'acme.example:mem';
  const base = 'hrn:node:acme.example:mem:';
  const WS: Array<[string, string]> = [
    ['space', ' '], ['two spaces', '  '], ['tab', '\t'], ['no-break space', '\u00a0'], ['next line', '\u0085'],
    ['ideographic space', '\u3000'], ['byte order mark', '\ufeff'], ['mixed run', ' \t '],
  ];

  it('`foo #bar` and `foo#bar` come back unchanged (QAGD = b)', () => {
    expect(splitNodeUrnTolerant(`${base}foo #bar`)).toEqual({ memoryUrn: memory, loc: 'foo #bar', corruptFragment: true });
    expect(splitNodeUrnTolerant(`${base}foo#bar`)).toEqual({ memoryUrn: memory, loc: 'foo#bar', corruptFragment: true });
  });

  for (const [label, run] of WS) {
    it(`a run of ${label} before the "#" goes back onto the loc`, () => {
      expect(splitNodeUrnTolerant(`${base}foo${run}#bar`)).toEqual({ memoryUrn: memory, loc: `foo${run}#bar`, corruptFragment: true });
    });
  }

  it('an inner space stays, with and without the fragment, and `foo #data` keeps the library\'s own reading', () => {
    expect(splitNodeUrnTolerant(`${base}foo bar #x`)).toEqual({ memoryUrn: memory, loc: 'foo bar #x', corruptFragment: true });
    expect(splitNodeUrnTolerant(`${base}foo bar`)).toEqual({ memoryUrn: memory, loc: 'foo bar' });
    expect(splitNodeUrnTolerant(`${base}foo #data`)).toMatchObject({ loc: 'foo ', fragment: 'data', literalLoc: 'foo #data' });
  });

  it('only the stored-loc recovery is tolerant: a URN that ends in white space with no "#" is still refused', () => {
    // After the "#" the retry has always taken the rest as part of the loc, so a stored `foo #bar ` stays readable.
    expect(splitNodeUrnTolerant(`${base}foo #bar `)).toEqual({ memoryUrn: memory, loc: 'foo #bar ', corruptFragment: true });
    expect(failureOf(() => splitNodeUrnTolerant(`${base}foo `))).toBeInstanceOf(UrnNotQualifiedError);
    // A URN the library refuses for another reason still escapes, with the library's answer.
    expect(failureOf(() => splitNodeUrnTolerant('hrn:node:acme.example #bar'))).toBeInstanceOf(UrnNotQualifiedError);
  });
});

describe('#8534 resolveSecretRef reads the scheme of a secret URN in any letter case', () => {
  let orgId: string;
  let secretId: string;
  beforeEach(async () => {
    process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: 'bump8534.test' } });
    orgId = org.id;
    const row = await db.secret.create({
      data: { ownerType: 'org', ownerId: orgId, name: 'Key_1', kind: 'generic', metadata: {}, valueEncrypted: encryptToken(JSON.stringify('v')) },
    });
    secretId = row.id;
  });

  it('every letter case of hrn, ama and urn resolves, and the name keeps its case', async () => {
    for (const scheme of ['hrn', 'HRN', 'Hrn', 'hRn', 'ama', 'AMA', 'Ama', 'urn', 'URN', 'Urn']) {
      expect(await resolveSecretRef(db, `${scheme}:secret:bump8534.test:Key_1`), scheme).toEqual({ id: secretId });
    }
    expect(await resolveSecretRef(db, 'HRN:secret:bump8534.test::Key_1')).toEqual({ id: secretId });
  });

  it('the root keeps its case: only the scheme is lowered, so a differently cased root is still not that organization', async () => {
    await expect(resolveSecretRef(db, 'HRN:secret:BUMP8534.test:Key_1')).rejects.toBeInstanceOf(Error);
  });

  it('a mixed-case scheme with another type is the masked not-found, as before the bump', async () => {
    for (const ref of ['HRN:memory:bump8534.test:k', 'Urn:node:bump8534.test:k', 'Ama:agent:bump8534.test:k']) {
      await expect(resolveSecretRef(db, ref), ref).rejects.toBeInstanceOf(SecretNotFoundError);
    }
  });

  it('a lower-case ref is still judged by the library gate: a malformed secret URN is refused as it was', async () => {
    await expect(resolveSecretRef(db, 'hrn:secret:x')).rejects.toBeInstanceOf(UrnNotQualifiedError);
  });
});

describe('#8959 a held tmp- name', () => {
  beforeEach(async () => {
    await cleanDb(db);
  });

  async function holder(handle: string, opts: { principal?: boolean } = {}) {
    const user = await db.user.create({ data: { id: generateId(), handle, roles: ['READER'] } });
    if (opts.principal === false) return user;
    const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
    return db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
  }

  it('the library refuses the prefix for a new claim (what the bump brings)', () => {
    for (const fn of [validateOrgSlug, validateUserHandle]) {
      const err = failureOf(() => fn('tmp-x')) as UrnParseError;
      expect(err).toBeInstanceOf(UrnParseError);
      expect(err.reason).toBe('reserved-word-slug');
    }
  });

  it('userHandleRoot answers the held tmp- handle as the root, and null when the user does not hold it', async () => {
    const user = await holder('tmp-old');
    expect(await userHandleRoot(db, { handle: user.handle, principalId: user.principalId })).toBe('tmp-old');
    // Another user's principal does not make the name this user's.
    const other = await holder('plain');
    expect(await userHandleRoot(db, { handle: 'tmp-old', principalId: other.principalId })).toBeNull();
    // No principal row: null, for any handle (unchanged by the bump).
    const bare = await holder('tmp-bare', { principal: false });
    expect(await userHandleRoot(db, { handle: bare.handle, principalId: null })).toBeNull();
    const plainBare = await holder('plain-bare', { principal: false });
    expect(await userHandleRoot(db, { handle: plainBare.handle, principalId: null })).toBeNull();
  });

  it('userHandleRoot still answers a plain handle and still refuses a reserved word', async () => {
    const user = await holder('plain-user');
    expect(await userHandleRoot(db, { handle: 'plain-user', principalId: user.principalId })).toBe('plain-user');
    expect(await userHandleRoot(db, { handle: 'hrn', principalId: user.principalId })).toBeNull();
  });

  it('normalizeHandle: the held handle passes in any case; another tmp- name and a new claim are refused', () => {
    expect(normalizeHandle('tmp-old', 'tmp-old')).toBe('tmp-old');
    expect(normalizeHandle(' TMP-Old ', 'tmp-old')).toBe('tmp-old');
    for (const held of [undefined, null, 'plain', 'tmp-other']) {
      const err = failureOf(() => normalizeHandle('tmp-old', held)) as UrnParseError;
      expect(err, String(held)).toBeInstanceOf(UrnParseError);
      expect(err.reason).toBe('reserved-word-slug');
    }
  });

  it('validateOrgRoot: the held root passes; another tmp- root and a new claim are refused', () => {
    expect(() => validateOrgRoot('tmp-old.com', 'tmp-old.com')).not.toThrow();
    for (const held of [undefined, null, 'plain.com', 'tmp-other.com']) {
      expect(failureOf(() => validateOrgRoot('tmp-old.com', held)), String(held)).toBeInstanceOf(UrnParseError);
    }
  });

  it('letter case is not the held name: TMP-old.com against a held tmp-old.com is a new claim and is refused (BLIND P2-1)', () => {
    for (const name of ['TMP-old.com', 'Tmp-old.com', 'tmp-Old.com']) {
      expect(failureOf(() => validateOrgRoot(name, 'tmp-old.com')), name).toBeInstanceOf(UrnParseError);
    }
    expect(() => validateOrgRoot('tmp-old.com', 'TMP-OLD.com')).not.toThrow(); // a held row stored in another case still matches its lower-case form
  });

  it('only the prefix is skipped: a held name that breaks another rule is still refused, and so is a non-tmp name', () => {
    // A dot in a handle (dot-free rule) and an upper-case org root keep their own refusals.
    expect(failureOf(() => normalizeHandle('tmp-a.b', 'tmp-a.b'))).toBeInstanceOf(UrnParseError);
    expect(failureOf(() => validateKeepingHeldTmp(validateOrgSlug, 'TMP-Old.com', 'TMP-Old.com'))).toBeInstanceOf(UrnParseError);
    expect(failureOf(() => validateKeepingHeldTmp(validateOrgSlug, 'hrn', 'hrn'))).toBeInstanceOf(UrnParseError);
    expect(failureOf(() => validateKeepingHeldTmp(validateOrgSlug, 'tmp-', 'tmp-'))).toBeInstanceOf(UrnParseError);
  });
});

describe('#8959 QANX = no: query.user(ref) still accepts a padded reference', () => {
  beforeEach(async () => { await cleanDb(db); });

  it('a handle or user URN padded with white space resolves, as before the bump; a padded unknown handle is still null', async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: 'padded-one', roles: ['READER'] } });
    const ctx = { db, userId: user.id, roles: ['ADMIN'] } as never;
    const Q = resolvers.Query as unknown as Record<string, (...a: unknown[]) => Promise<{ id: string } | null>>;
    for (const ref of ['  padded-one  ', 'padded-one ', '\tpadded-one\n', '  hrn:user:padded-one  ', `  ${user.id}  `]) {
      expect((await Q.user!({}, { ref }, ctx))?.id, JSON.stringify(ref)).toBe(user.id);
    }
    expect(await Q.user!({}, { ref: '  nobody-here  ' }, ctx)).toBeNull();
  });
});
