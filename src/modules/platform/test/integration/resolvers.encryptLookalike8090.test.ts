/**
 * #8090 (option 1 of #7869 item 3, cleared T1): decryption stays strict, and the remedy for a plaintext row that LOOKS like an
 * envelope (`enc:v1:` text, a lone `__enc` key) in an ALREADY ENCRYPTED private memory is to run `encryptMemory` again, which judges by
 * authentication (#7551) and seals it like any other text. Rows like it can only date from before #1436 (2026-09-28), when the prefix
 * alone counted as proof of encryption. This pins the remedy so no one relies on it unproven: such a row fails the read as stored,
 * and after the rerun it reads back exactly as stored.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey, isAuthenticatedDataEnvelope, isAuthenticatedStringEnvelope } from '../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { encryptWithSecret } from '../encryptMemoryWithSecret.js';

const PLAIN = { abstract: 'plain abstract', content: 'plain content', data: { k: 'v' } };
const LOOKALIKE = { abstract: 'enc:v1:not-an-abstract-envelope', content: 'enc:v1:AAAA:BBBB:CCCC', data: { __enc: 'plaintext-that-only-looks-sealed' } };

/** What `decryptString` throws for text that is not an envelope (too short to hold the version, IV and tag). */
const DECRYPT_FAILURE = /Invalid ciphertext/;

let userId: string, memoryId: string, lookalikeId: string, plainId: string, ctx: Context;

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'lookalike8090', urn: `lookalike8090-${generateId()}` } });
  userId = (await db.user.create({ data: { id: generateId(), handle: `lookalike8090-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'lookalike', urn: `lookalike8090:${generateId()}` } });
  ctx = { db, userId, roles: ['ADMIN'], portalHumanUserId: userId } as Context;
  // A private memory (the only encryptable class) with a lookalike row beside a plain one. Not yet encrypted: each case encrypts it.
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `lookalike8090:${generateId()}`, name: 'lookalike', class: 'private', userId, createdBy: userId, userMemoryOfAgentId: agent.id } });
  memoryId = memory.id;
  lookalikeId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'rows:lookalike', name: 'lookalike', nodeType: 'record', createdBy: userId, ...LOOKALIKE } })).id;
  plainId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'rows:plain', name: 'plain', nodeType: 'record', createdBy: userId, ...PLAIN } })).id;
});

describe('#8090 encryptMemory seals a plaintext enc:v1: lookalike row, and the read then succeeds', () => {
  it('decryption stays strict: a lookalike row fails to decrypt as stored, a validly sealed one does not (no change to the decrypt functions)', () => {
    const key = generateDataKey();
    expect(() => decryptNodeFieldsWithKey({ content: LOOKALIKE.content }, key)).toThrow(DECRYPT_FAILURE);
    expect(() => decryptNodeFieldsWithKey({ abstract: LOOKALIKE.abstract }, key)).toThrow(DECRYPT_FAILURE);
    expect(() => decryptNodeFieldsWithKey({ data: LOOKALIKE.data }, key)).toThrow(DECRYPT_FAILURE);
    // The positive control: the same call, with the same key, on a value the encryptor really sealed, succeeds.
    const sealed = encryptNodeFieldsWithKey({ abstract: 'a', content: 'c', data: { k: 'v' } }, key);
    expect(decryptNodeFieldsWithKey({ ...sealed }, key)).toEqual({ abstract: 'a', content: 'c', data: { k: 'v' } });
  });

  it('an already encrypted memory holding a lookalike: the read fails as stored, the rerun seals it, and the read then succeeds exactly as stored', async () => {
    const key = generateDataKey();
    const dataKey = key.raw.toString('base64');
    // Encrypt the memory first, with the lookalike row emptied, then put the lookalike back as a pre-#1436 write left it.
    await db.node.update({ where: { id: lookalikeId }, data: { abstract: null, content: null, data: {} } });
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).isEncrypted).toBe(true);
    await db.node.update({ where: { id: lookalikeId }, data: LOOKALIKE });
    sessionKeyCache.set(generateId(), memoryId, key, { memoryClass: 'private' }); // the memory is unlocked
    await expect(resolvers.Query.node({}, { ref: lookalikeId, memoryRef: memoryId }, ctx)).rejects.toThrow(DECRYPT_FAILURE);

    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);

    const raw = await db.node.findUniqueOrThrow({ where: { id: lookalikeId } });
    expect(isAuthenticatedStringEnvelope(raw.abstract, key)).toBe(true);
    expect(isAuthenticatedStringEnvelope(raw.content, key)).toBe(true);
    expect(isAuthenticatedDataEnvelope(raw.data, key)).toBe(true);
    expect(raw.content).not.toBe(LOOKALIKE.content); // wrapped, not left as the lookalike
    const read = await resolvers.Query.node({}, { ref: lookalikeId, memoryRef: memoryId }, ctx) as { abstract: string; content: string; data: unknown };
    expect({ abstract: read.abstract, content: read.content, data: read.data }).toEqual(LOOKALIKE); // exactly as stored, nothing more or less
    const plain = await resolvers.Query.node({}, { ref: plainId, memoryRef: memoryId }, ctx) as { abstract: string; content: string; data: unknown };
    expect({ abstract: plain.abstract, content: plain.content, data: plain.data }).toEqual(PLAIN); // the ordinary row reads as before
  });

  it('a second encryptMemory with the same key changes no stored row and both rows still read back as before', async () => {
    const key = generateDataKey();
    const dataKey = key.raw.toString('base64');
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);
    const stored = async () => (await db.node.findMany({ where: { memoryId }, orderBy: { loc: 'asc' }, select: { loc: true, abstract: true, content: true, data: true } }));
    const afterFirst = await stored();
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);
    expect(await stored()).toEqual(afterFirst); // the lookalike row and the plain row, byte for byte

    sessionKeyCache.set(generateId(), memoryId, key, { memoryClass: 'private' });
    for (const [id, expected] of [[lookalikeId, LOOKALIKE], [plainId, PLAIN]] as const) {
      const read = await resolvers.Query.node({}, { ref: id, memoryRef: memoryId }, ctx) as { abstract: string; content: string; data: unknown };
      expect({ abstract: read.abstract, content: read.content, data: read.data }).toEqual(expected);
    }
  });
});
