/**
 * amalit-server#9898: `organizationRenamePreview`, a read-only preview of an organization rename (gate items (1)-(7)).
 * The preview and the rename choose their rows with one plan builder; these tests run the preview, then the rename, and
 * compare. The counts of item 6 (stored fields and pins) wait for #9897's slice C: until then they answer "not counted".
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey } from '../../../../../composition/rateClassTable.js';
import { OLD_ADDRESS_NOT_COUNTED, previewOrganizationRename, RENAME_PREVIEW_NOTICE, RENAME_PREVIEW_STATEMENT_TIMEOUT_MS, type OrganizationRenamePreview } from '../../../lib/org/organizationRenamePreview.js';

const ORG = 'rp9898.example';
const NEW = 'rp9898-new.example';
let orgId: string;
let admin: { id: string };
let contributor: { id: string };
let outsider: { id: string };
let handleUser: { id: string };

const as = (userId: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<OrganizationRenamePreview>>;
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ urn: string }>>;
const preview = (urn: string, userId = admin.id) => Q.organizationRenamePreview(null, { ref: orgId, urn }, as(userId));
const rename = (urn: string, userId = admin.id) => M.updateOrganization(null, { ref: orgId, urn }, as(userId));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).name; }
};

/** Every row a preview could write, by table: it must leave each exactly as it was. */
async function everything() {
  const [principals, aliases, memories, agents, apps, orgs] = await Promise.all([
    db.principal.findMany({ orderBy: { id: 'asc' }, select: { id: true, name: true, status: true } }),
    db.urnAlias.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true, replacedByUrn: true } }),
    db.memory.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.agent.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.app.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true } }),
    db.organization.findMany({ orderBy: { id: 'asc' }, select: { id: true, urn: true, principalId: true } }),
  ]);
  return { principals, aliases, memories, agents, apps, orgs };
}

beforeEach(async () => {
  await cleanDb(db);
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 989800 + n, githubUsername: `rp-${name}`, handle: `rp-${name}` } });
  admin = await mk(1, 'admin'); contributor = await mk(2, 'contributor'); outsider = await mk(3, 'outsider');
  // A user who holds their handle in the principal pool: a private memory rooted under it stays where it is.
  handleUser = await mk(4, 'handle');
  const principal = await db.principal.create({ data: { name: 'rp-handle', kind: 'user', status: 'active' } });
  await db.user.update({ where: { id: handleUser.id }, data: { principalId: principal.id } });

  const org = await M.createOrganization(null, { name: 'Rename preview', urn: ORG }, as(admin.id)) as unknown as { id: string };
  orgId = org.id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: contributor.id, role: 'CONTRIBUTOR' },
    { organizationId: orgId, userId: handleUser.id, role: 'CONTRIBUTOR' },
  ] });
  const memory = (urn: string, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { id: generateId(), name: urn, urn, class: 'knowledge', organizationId: orgId, ...extra } as never });
  const m1 = await memory(`${ORG}::m1`);
  await memory(`${ORG}::m2`);
  // A drifted prefix (an old rename that predated the cascade): the rename heals it, so it moves too.
  await memory('rp9898-older.example::drifted');
  await memory('rp-handle::notes', { class: 'private', userId: handleUser.id });
  // An older alias of m1: the rename writes a new one for its current address and leaves this one.
  await db.urnAlias.create({ data: { urn: 'rp9898-ancient.example:m1', entityType: 'MEMORY', entityId: m1.id, reason: 'RENAME', replacedByUrn: `${ORG}:m1` } });
  const agent = await db.agent.create({ data: { name: 'A1', urn: `${ORG}::a1`, organizationId: orgId } });
  await db.agent.create({ data: { name: 'A2', urn: `${ORG}::a2`, organizationId: orgId } });
  const app = await db.app.create({ data: { name: 'App', urn: `${ORG}::app`, organizationId: orgId } });
  // Stored addresses under the old root, in two schemes: the rename leaves them, and they resolve through the alias.
  for (const entryNodeUrn of [`ama:node:${ORG}:m1:flow`, `${ORG}::m2::flow:start`]) {
    await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn, status: 'RUNNING' } as never });
  }
  // Another organization's run: its address is not under the old root.
  await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: 'ama:node:elsewhere.example:m1:flow', status: 'RUNNING' } as never });
});

describe('#9898 (2) the preview counts what the rename then changes', () => {
  it('memories, Agents, Apps, aliases written; the private memory under a handle stays; stored addresses keep the old root', async () => {
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([]);
    expect(seen.notice).toBe(RENAME_PREVIEW_NOTICE);
    expect(seen.privateMemoriesLeftUnderHandle).toBe(1);

    const before = await everything();
    await rename(NEW);
    const after = await everything();
    const moved = <T extends { id: string; urn: string }>(a: T[], b: T[]) => b.filter((r) => a.find((x) => x.id === r.id)?.urn !== r.urn).length;
    const written = after.aliases.filter((a) => a.replacedByUrn === NEW || a.replacedByUrn?.startsWith(`${NEW}:`)).length;
    expect({ memories: seen.memories, agents: seen.agents, apps: seen.apps, aliasesWritten: seen.aliasesWritten }).toEqual({
      memories: moved(before.memories, after.memories), agents: moved(before.agents, after.agents), apps: moved(before.apps, after.apps),
      aliasesWritten: written,
    });
    // The fixture's own numbers, so the comparison is not of two zeros.
    expect([seen.memories, seen.agents, seen.apps, seen.aliasesWritten]).toEqual([3, 2, 1, 7]);
    expect(after.memories.find((m) => m.urn === 'rp-handle::notes')).toBeDefined();
    // The older alias is left as it was.
    expect(after.aliases.filter((a) => a.urn === 'rp9898-ancient.example:m1')).toEqual(before.aliases.filter((a) => a.urn === 'rp9898-ancient.example:m1'));
    // What still holds the old address afterwards: as the preview said.
    const stillOld = await db.appRun.count({ where: { OR: [{ entryNodeUrn: { startsWith: `ama:node:${ORG}:` } }, { entryNodeUrn: { startsWith: `${ORG}:` } }] } });
    expect(stillOld).toBe(2);
  });

  it('the same name: no rename of any address, no blocker', async () => {
    const seen = await preview(ORG);
    expect(seen).toMatchObject({ blockers: [], memories: 0, agents: 0, apps: 0, aliasesWritten: 0 });
  });
});

describe('#9898 (6) what still holds the old address: not counted until #9897 slice C, never 0', () => {
  it('with stored addresses planted under the old root, the preview answers not counted (null and a reason), not 0', async () => {
    // The fixture's two runs hold an address under the old root: there is something to count.
    expect(await db.appRun.count({ where: { OR: [{ entryNodeUrn: { startsWith: `ama:node:${ORG}:` } }, { entryNodeUrn: { startsWith: `${ORG}:` } }] } })).toBe(2);
    for (const urn of [NEW, ORG, 'bad:name']) {
      const seen = await preview(urn);
      expect(seen).toMatchObject({ storedAddresses: null, pinsChanged: null, oldAddressNotCountedReason: OLD_ADDRESS_NOT_COUNTED });
      expect(seen.storedAddresses).not.toEqual([]);
      expect(seen.pinsChanged).not.toBe(0);
    }
    expect(OLD_ADDRESS_NOT_COUNTED).toBe('NOT_YET_COUNTED');
  });
});

describe('#9898 (1) it writes nothing, in a read-only transaction', () => {
  it('the transaction is READ ONLY, and no row changes', async () => {
    let readOnly: string | undefined;
    const watched = new Proxy(db, { get: (t, p) => p === '$transaction'
      ? (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => t.$transaction(async (tx) => {
        const out = await fn(tx);
        readOnly = (await tx.$queryRaw<{ transaction_read_only: string }[]>`SHOW transaction_read_only`)[0]?.transaction_read_only;
        return out;
      }, opts as never)
      : (t as unknown as Record<string | symbol, unknown>)[p] }) as PrismaClient;
    const before = await everything();
    await previewOrganizationRename(watched, orgId, NEW);
    expect(readOnly).toBe('on');
    expect(await everything()).toEqual(before);
  });
});

describe('#9898 (1) every statement of the preview runs under its time limit', () => {
  it('the statement_timeout is set right after READ ONLY, before the first plan query, and holds to the end', async () => {
    const statements: string[] = [];
    let timeoutAtEnd: string | undefined;
    const record = (tx: object) => new Proxy(tx, { get: (t, p) => {
      const v = (t as Record<string | symbol, unknown>)[p];
      if ((p === '$queryRaw' || p === '$executeRaw') && typeof v === 'function') {
        return (strings: TemplateStringsArray, ...values: unknown[]) => {
          statements.push(strings.join('?').replace(/\s+/g, ' ').trim());
          return (v as (...a: unknown[]) => unknown).call(t, strings, ...values);
        };
      }
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    } });
    const watched = new Proxy(db, { get: (t, p) => p === '$transaction'
      ? (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => t.$transaction(async (tx) => {
        const out = await fn(record(tx));
        timeoutAtEnd = (await tx.$queryRaw<{ statement_timeout: string }[]>`SHOW statement_timeout`)[0]?.statement_timeout;
        return out;
      }, opts as never)
      : (t as unknown as Record<string | symbol, unknown>)[p] }) as PrismaClient;
    await previewOrganizationRename(watched, orgId, NEW);
    expect(statements[0]).toBe('SET TRANSACTION READ ONLY');
    expect(statements[1]).toMatch(/^SELECT set_config\('statement_timeout', \?, true\)$/);
    // The plan queries (memories, Agents, Apps) all come after it, and there are some.
    const firstPlan = statements.findIndex((q) => /\bFROM (memories|agents|apps)\b/.test(q));
    expect(firstPlan).toBeGreaterThan(1);
    expect(timeoutAtEnd).toBe(`${RENAME_PREVIEW_STATEMENT_TIMEOUT_MS / 1000}s`);
  });
});

describe('#9898 (4) what stops the rename: taken, never reserved and never whose; not valid', () => {
  it('an invalid name is INVALID, with nothing planned', async () => {
    const before = await everything();
    const seen = await preview('bad:name');
    expect(seen.blockers).toEqual([{ reason: 'INVALID', subject: 'NAME', count: 1 }]);
    expect([seen.memories, seen.agents, seen.apps]).toEqual([0, 0, 0]);
    expect(await everything()).toEqual(before);
    expect(await codeOf(rename('bad:name'))).not.toBe('NO_ERROR');
  });

  it('a fixed word (platform) is not a valid name, for the preview as for the rename', async () => {
    expect((await preview('platform')).blockers).toEqual([{ reason: 'INVALID', subject: 'NAME', count: 1 }]);
    expect(await codeOf(rename('platform'))).not.toBe('NO_ERROR');
  });

  it('a reserved name and another owner\'s name both read TAKEN, with the same answer', async () => {
    const other = await M.createOrganization(null, { name: 'Someone Else Co', urn: 'rp9898-other.example' }, as(outsider.id)) as unknown as { id: string; urn: string };
    expect(other.urn).toBe('rp9898-other.example');
    const before = await everything();
    // A word the server's list reserves (the fixed words, `platform` among them, are not valid names at all: see below).
    const reserved = await preview('staging');
    const held = await preview('rp9898-other.example');
    expect(reserved.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(held.blockers).toEqual(reserved.blockers);
    // Never which rule, nor whose: no "reserved", and nothing of the other owner (their handle, id, organization or its name).
    const said = JSON.stringify([reserved, held]);
    for (const secret of ['reserved', 'rp-outsider', outsider.id, other.id, 'Someone Else']) expect(said).not.toContain(secret);
    expect(await everything()).toEqual(before);
    expect(await codeOf(rename('rp9898-other.example'))).not.toBe('NO_ERROR');
  });

  it('a name only another organization\'s urn holds (no principal) is TAKEN, as the rename then refuses it', async () => {
    // An organization that never got a principal: its root is held by organizations.urn alone, not by the principal pool.
    await db.organization.create({ data: { name: 'No principal', urn: 'rp9898-noprincipal.example' } });
    expect(await db.principal.count({ where: { name: 'rp9898-noprincipal.example' } })).toBe(0);
    const before = await everything();
    const seen = await preview('rp9898-noprincipal.example');
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(JSON.stringify(seen)).not.toContain('No principal');
    expect(await codeOf(rename('rp9898-noprincipal.example'))).toBe('CONFLICT');
    expect(await everything()).toEqual(before);
  });

  it('a name another owner holds says nothing about that owner\'s rows: the same answer whether a slug exists there or not', async () => {
    // Two other organizations; only the first has a memory and an Agent under the slugs this organization moves (m1, a1).
    const present = await db.organization.create({ data: { name: 'Has slugs', urn: 'rp9898-present.example' } });
    await db.organization.create({ data: { name: 'No slugs', urn: 'rp9898-absent.example' } });
    await db.memory.create({ data: { id: generateId(), name: 'secret', urn: 'rp9898-present.example::m1', class: 'knowledge', organizationId: present.id } as never });
    await db.agent.create({ data: { name: 'Secret', urn: 'rp9898-present.example::a1', organizationId: present.id } });
    const withSlugs = await preview('rp9898-present.example');
    const without = await preview('rp9898-absent.example');
    expect(withSlugs.blockers).toEqual([{ reason: 'TAKEN', subject: 'NAME', count: 1 }]);
    expect(withSlugs.blockers).toEqual(without.blockers);
    expect({ ...withSlugs, newUrn: '' }).toEqual({ ...without, newUrn: '' });
  });

  it('two moving rows given the same new address are TAKEN (ADDRESS), and the rename then refuses and changes nothing', async () => {
    // The drifted memory moves to `${NEW}::drifted`; so would this one: two moving rows, one new address.
    await db.memory.create({ data: { id: generateId(), name: 'twin', urn: `${ORG}::drifted`, class: 'knowledge', organizationId: orgId } as never });
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'ADDRESS', count: 1 }]);
    const before = await everything();
    expect(await codeOf(rename(NEW))).not.toBe('NO_ERROR');
    expect(await everything()).toEqual(before);
  });

  it('a new address another row already holds is TAKEN (ADDRESS), and the rename then refuses and changes nothing', async () => {
    const elsewhere = await M.createOrganization(null, { name: 'Elsewhere', urn: 'rp9898-elsewhere.example' }, as(outsider.id)) as unknown as { id: string };
    await db.memory.create({ data: { id: generateId(), name: 'squatter', urn: `${NEW}::m1`, class: 'knowledge', organizationId: elsewhere.id } as never });
    const seen = await preview(NEW);
    expect(seen.blockers).toEqual([{ reason: 'TAKEN', subject: 'ADDRESS', count: 1 }]);
    const before = await everything();
    expect(await codeOf(rename(NEW))).not.toBe('NO_ERROR');
    expect(await everything()).toEqual(before);
  });
});

describe('#9898 (3) only someone who may rename the organization sees it, with the rename\'s refusal', () => {
  it('a contributor and an outsider get exactly the refusal updateOrganization gives them', async () => {
    for (const userId of [contributor.id, outsider.id]) {
      const refused = await codeOf(rename(NEW, userId));
      expect(refused).not.toBe('NO_ERROR');
      expect(await codeOf(preview(NEW, userId))).toBe(refused);
    }
  });
});

describe('#9898 (7) its rate class', () => {
  it('is a charged FAN_OUT_READS query (count-only)', () => {
    expect(RATE_CLASS_TABLE.get(rateKey('Query', 'organizationRenamePreview'))).toMatchObject({ status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true });
  });
});
