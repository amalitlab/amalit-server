/**
 * #6153 S6: the own-right reader of `platform`'s App-link and read-grant judges (`platform/lib/appMemoryLinks.ts`,
 * `readsInOwnRight` and `judgeAppLinks`) is registered by the composition (`registerLinkReader` in
 * `src/composition/hooks.ts`, at its load) and by the test setup (`test/registerHooks.ts`), no longer by `core`'s GraphQL
 * helpers when they load. With none registered, a person reads nothing in their own right here (fail closed).
 *
 * The first test runs before this file loads the composition or `core`'s helpers (the file imports neither at its top),
 * so what answers it is the test setup's registration alone. No module is mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { readsInOwnRight, registerOwnRightReader } from '../../modules/platform/lib/appMemoryLinks.js';

const tag = `linkreader6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const name of ['reader', 'outsider']) {
    w[name] = (await db.user.create({ data: { handle: `${tag}-${name}`, email: `${tag}-${name}@example.test`, roles: ['READER'] } })).id;
  }
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.reader!, role: 'READER' } });
  w.kb = generateId();
  await db.memory.create({ data: { id: w.kb, name: 'kb', urn: `${tag}-o:kb`, class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION' } as never });
});

afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

const reads = (user: string) => readsInOwnRight(db, w[user]!, ['READER'], w.kb!);

describe('#6153 S6: who registers the own-right reader', () => {
  it('the test setup: with neither the composition nor the GraphQL helpers loaded, a member reads in their own right', async () => {
    expect(await reads('reader')).toBe(true);
    expect(await reads('outsider')).toBe(false);
  });

  it('with none registered, nobody does (fail closed)', async () => {
    registerOwnRightReader(null);
    expect(await reads('reader')).toBe(false);
  });

  it('the composition: loading it registers the reader, and `registerLinkReader` registers it again', async () => {
    registerOwnRightReader(null);
    const hooks = await import('../hooks.js');
    expect(await reads('reader')).toBe(true);
    registerOwnRightReader(null);
    expect(await reads('reader')).toBe(false);
    hooks.registerLinkReader();
    expect(await reads('reader')).toBe(true);
    expect(await reads('outsider')).toBe(false);
  }, 60_000); // loading the composition loads most of the tree: seconds on a loaded machine
});
