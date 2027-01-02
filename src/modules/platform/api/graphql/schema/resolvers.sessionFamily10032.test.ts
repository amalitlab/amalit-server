/**
 * #10032 — startSession and updateSession accept what they accepted; the session answers whether its family is known.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const S = resolvers.Session as any;

let userId: string;
const ctx = (): Context => ({ db, roles: ['READER'], workerCredential: null, userId } as Context);

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  userId = (await db.user.create({
    data: { id: generateId(), githubId: 100321, githubUsername: `fam-${suffix}`, roles: ['READER'] },
  })).id;
});

async function start(input: Record<string, unknown>) {
  return M.startSession({}, { input: { id: generateId(), tool: 'claude-code', ...input } }, ctx());
}

describe('#10032 the session says whether its family is known', () => {
  it('an unknown family is accepted, stored as given, and marked with a note', async () => {
    const s = await start({ family: 'Kimi' });
    expect(s.family).toBe('kimi');
    expect(S.familyKnown(s)).toBe(false);
    expect(S.familyNote(s)).toContain('claude, codex, gemini, glm');
  });

  it('a typo (claud) is accepted and marked', async () => {
    const s = await start({ family: 'claud' });
    expect(s.family).toBe('claud');
    expect(S.familyKnown(s)).toBe(false);
    expect(S.familyNote(s)).not.toBeNull();
  });

  it('a known family is unmarked, given or derived from the model', async () => {
    const given = await start({ family: 'glm' });
    expect(S.familyKnown(given)).toBe(true);
    expect(S.familyNote(given)).toBeNull();
    const derived = await start({ llmModel: 'claude-opus-5-6' });
    expect(derived.family).toBe('claude');
    expect(S.familyKnown(derived)).toBe(true);
  });

  it('a session with no family is unchanged: null family, not known, no note', async () => {
    const s = await start({ tool: 'claude-code' });
    expect(s.family).toBeNull();
    expect(S.familyKnown(s)).toBe(false);
    expect(S.familyNote(s)).toBeNull();
  });

  it('updateSession (the set-model path) accepts an unknown family too, and still refuses a malformed one', async () => {
    const s = await start({ family: 'claude' });
    const updated = await M.updateSession({}, { id: s.id, family: 'my-custom' }, ctx());
    expect(updated.family).toBe('my-custom');
    expect(S.familyKnown(updated)).toBe(false);
    await expect(M.updateSession({}, { id: s.id, family: 'Not A Token!' }, ctx())).rejects.toBeInstanceOf(GraphQLError);
  });
});
