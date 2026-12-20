/**
 * #6972 — `updateNodes` follow-ups from the #6801 seats. Three of them are pins on guards no `updateNodes332` test kills:
 *  - item 2: the `seq` screen holds both 32-bit bounds, so -2147483648 (the GraphQL `Int` minimum) is accepted and one
 *    below it refused (Blind delta F2, Local delta F3);
 *  - item 3: a dry run's own preflight (`nodeDoorWritePreflight`) refuses a caller with no access before any authority
 *    lock is asked (Local delta F1);
 *  - item 4: the write-beyond-read concealment covers an App's install memory, not only a user-owned Agent's system
 *    memory, so a check narrowed to `isWriteBeyondRead` alone reopens it (Security delta F4).
 * The access-rules record is swapped in `core`'s register (no module is mocked), as `access-control.sessionArmOrder3401`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from './resolvers.helpers.js';
import { nodeMutations } from './resolvers.mutation.node.js';
import { coreNeeds } from '../../../needs.js';

const M = nodeMutations as any;
let orgId: string, writerId: string;
let memoryId: string, hiddenMemoryId: string;

const as = (userId: string, roles: string[] = ['CONTRIBUTOR']): Context => ({ db, userId, roles } as Context);
const batch = (input: Record<string, unknown>, ctx: Context) => M.updateNodes(null, { input: { reason: 'retype', ...input } }, ctx);
const makeNode = (loc: string, mem: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, content: `body ${loc}`, nodeType: 'note', ...extra } as never });
const errorOf = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'upd6972', urn: 'upd6972' } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'upd6972-other', urn: 'upd6972-other' } });
  orgId = org.id;
  const mk = (n: string) => db.user.create({ data: { handle: `upd6972-${n}`, email: `upd6972-${n}@example.test` } });
  writerId = (await mk('writer')).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: writerId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'upd6972:mem', name: 'mem', class: 'knowledge' } })).id;
  hiddenMemoryId = (await db.memory.create({ data: { id: generateId(), organizationId: other.id, urn: 'upd6972-other:hidden', name: 'hidden', class: 'knowledge' } })).id;
});

describe('#6972 item 2: seq takes the whole 32-bit range, both bounds', () => {
  it('-2147483648, the GraphQL Int minimum, is written', async () => {
    const n = await makeNode('a', memoryId);
    const out = await batch({ nodes: [n.id], patch: { seq: -2147483648 } }, as(writerId));
    expect(out.results[0].status).toBe('UPDATED');
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).seq).toBe(-2147483648);
  });

  it('2147483647, the maximum, is written', async () => {
    const n = await makeNode('a', memoryId);
    const out = await batch({ nodes: [n.id], patch: { seq: 2147483647 } }, as(writerId));
    expect(out.results[0].status).toBe('UPDATED');
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).seq).toBe(2147483647);
  });

  it.each([[-2147483649], [2147483648]])('%d, just outside, is refused before any read', async (seq) => {
    const poisoned = { userId: writerId, roles: ['CONTRIBUTOR'], db: new Proxy({}, { get: () => { throw new Error('a database read happened'); } }) } as unknown as Context;
    const e = await errorOf(batch({ nodes: [generateId()], patch: { seq } }, poisoned));
    expect(e.extensions).toMatchObject({ code: 'BAD_USER_INPUT', field: 'seq' });
  });
});

describe('#6972 item 3: a dry run by a caller with no access asks no authority lock', () => {
  let asked: string[] = [];
  let restore: (() => void) | null = null;
  beforeEach(() => {
    asked = [];
    const was = coreNeeds.use('memoryAccessRules');
    const rules = was();
    coreNeeds.provide('memoryAccessRules', 'platform', () => ({
      ...rules,
      writeAuthorityLocks: {
        ...rules.writeAuthorityLocks,
        first: (ask) => { asked.push(ask.memoryId); return rules.writeAuthorityLocks.first(ask); },
      },
    }));
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
  });
  afterEach(() => { restore?.(); restore = null; });

  it('a node in another organization\'s memory is UNAVAILABLE and that memory\'s authority is never asked for; the writer\'s own dry run does ask', async () => {
    const hidden = await makeNode('secret', hiddenMemoryId);
    const out = await batch({ nodes: [hidden.id], patch: { nodeType: 'info' }, dryRun: true }, as(writerId));
    expect(out.results[0]).toMatchObject({ status: 'UNAVAILABLE' });
    expect(asked).toEqual([]);
    // Control: a dry run the writer may make takes the real write's prefix, so the spy above can see a lock.
    const own = await makeNode('mine', memoryId);
    const mine = await batch({ nodes: [own.id], patch: { nodeType: 'info' }, dryRun: true }, as(writerId));
    expect(mine.results[0].status).toBe('WOULD_UPDATE');
    expect(asked).toEqual([memoryId]);
  });
});

// The user-owned Agent's system memory half of this concealment is pinned in `resolvers.updateNodes332.test.ts`.
describe('#6972 item 4: an App\'s install memory is concealed from a manager who may write but not read it (#2064 §10, #2206)', () => {
  it('a platform admin outside the organization: a matching and a differing value answer alike, real run and dry run', async () => {
    // The install memory's nonparticipant manager (installMemory.lifecycle, Ruth P2): may write it, may not read it.
    const admin = (await db.user.create({ data: { handle: 'upd6972-padmin', email: 'upd6972-padmin@example.test', roles: ['ADMIN'] } })).id;
    const app = await db.app.create({ data: { organizationId: orgId, name: 'App 6972', urn: 'upd6972:app' } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: 'upd6972:installed', name: 'Installed 6972' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const install = await db.memory.create({
      data: { organizationId: orgId, appId: app.id, installOfAgentId: agent.id, isInstallMemory: true, class: 'system', name: 'Install 6972', urn: 'upd6972:install' },
    });
    const same = await makeNode('same', install.id, { nodeType: 'info', tags: ['x'] });
    const differs = await makeNode('differs', install.id, { nodeType: 'note', tags: ['y'] });
    const ctx = as(admin, ['ADMIN']);
    for (const dryRun of [true, false]) {
      const out = await batch({ nodes: [same.id, differs.id], patch: { nodeType: 'info', tags: ['x'] }, dryRun }, ctx);
      expect(out.results.map((r: any) => ({ status: r.status, reason: r.reason ?? null, revision: r.revision ?? null })), `dryRun=${dryRun}`)
        .toEqual([{ status: 'UNAVAILABLE', reason: null, revision: null }, { status: 'UNAVAILABLE', reason: null, revision: null }]);
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: differs.id } })).nodeType).toBe('note');
  });
});
