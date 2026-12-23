/**
 * #8090 (option 1 of #7869 item 3, cleared T1): decryption stays strict, and the remedy for a plaintext row that LOOKS like an
 * envelope (`enc:v1:` text, a lone `__enc` key) in a private memory is to run `encryptMemory` again, which judges by authentication
 * (#7551) and seals it like any other text. Rows like it can only date from before #1436 (2026-09-28). This pins the remedy so no
 * one relies on it unproven: a lookalike row fails the read before the conversion and reads back exactly as stored after it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey, isAuthenticatedDataEnvelope, isAuthenticatedStringEnvelope } from '../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { encryptWithSecret } from '../encryptMemoryWithSecret.js';

const LOOKALIKE = { abstract: 'enc:v1:not-an-abstract-envelope', content: 'enc:v1:AAAA:BBBB:CCCC', data: { __enc: 'plaintext-that-only-looks-sealed' } };

let userId: string, memoryId: string, lookalikeId: string, plainId: string, ctx: Context;

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'lookalike8090', urn: `lookalike8090-${generateId()}` } });
  userId = (await db.user.create({ data: { id: generateId(), handle: `lookalike8090-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'lookalike', urn: `lookalike8090:${generateId()}` } });
  ctx = { db, userId, roles: ['ADMIN'], portalHumanUserId: userId } as Context;
  // A private memory (the only encryptable class), written the way a pre-#1436 platform left it: a lookalike beside a plain row.
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `lookalike8090:${generateId()}`, name: 'lookalike', class: 'private', userId, createdBy: userId, userMemoryOfAgentId: agent.id } });
  memoryId = memory.id;
  lookalikeId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'rows:lookalike', name: 'lookalike', nodeType: 'record', createdBy: userId, ...LOOKALIKE } })).id;
  plainId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'rows:plain', name: 'plain', nodeType: 'record', createdBy: userId, abstract: 'plain abstract', content: 'plain content', data: { k: 'v' } } })).id;
});

describe('#8090 encryptMemory seals a plaintext enc:v1: lookalike row, and the read then succeeds', () => {
  it('decryption stays strict: a lookalike row fails to decrypt as stored (no change to the decrypt functions)', () => {
    const key = generateDataKey();
    expect(() => decryptNodeFieldsWithKey({ content: LOOKALIKE.content }, key)).toThrow();
    expect(() => decryptNodeFieldsWithKey({ abstract: LOOKALIKE.abstract }, key)).toThrow();
    expect(() => decryptNodeFieldsWithKey({ data: LOOKALIKE.data }, key)).toThrow();
  });

  it('encryptMemory seals every lookalike field under the key, and the node reads back exactly as stored', async () => {
    const key = generateDataKey();
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey: key.raw.toString('base64') }, ctx);

    const raw = await db.node.findUniqueOrThrow({ where: { id: lookalikeId } });
    expect(isAuthenticatedStringEnvelope(raw.abstract, key)).toBe(true);
    expect(isAuthenticatedStringEnvelope(raw.content, key)).toBe(true);
    expect(isAuthenticatedDataEnvelope(raw.data, key)).toBe(true);
    expect(raw.content).not.toBe(LOOKALIKE.content); // wrapped, not left as the lookalike

    sessionKeyCache.set(generateId(), memoryId, key); // the memory is unlocked
    const read = await resolvers.Query.node({}, { ref: lookalikeId, memoryRef: memoryId }, ctx) as { abstract: string; content: string; data: unknown };
    expect(read).toMatchObject(LOOKALIKE);
    const plain = await resolvers.Query.node({}, { ref: plainId, memoryRef: memoryId }, ctx) as { content: string };
    expect(plain.content).toBe('plain content'); // the ordinary row converts and reads as before
  });

  it('a second encryptMemory with the same key leaves the sealed rows as they are (idempotent)', async () => {
    const key = generateDataKey();
    const k = key.raw.toString('base64');
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey: k }, ctx);
    const first = await db.node.findUniqueOrThrow({ where: { id: lookalikeId } });
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey: k }, ctx);
    const second = await db.node.findUniqueOrThrow({ where: { id: lookalikeId } });
    expect({ a: second.abstract, c: second.content, d: second.data }).toEqual({ a: first.abstract, c: first.content, d: first.data });
  });
});
