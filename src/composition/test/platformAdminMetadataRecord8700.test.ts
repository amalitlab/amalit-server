/**
 * #8700 (QAES = a, Holger 2026-12-26; hrn:node:hadronmemory.com:specs:cor:acl:060:01 as amended by Vera, cor:acl:010:01 R2):
 * a platform ADMIN with no other claim opens a person's knowledge or group memory, and a person's App, as a METADATA-ONLY
 * record: `memory(ref)` and `app(ref)`, by id and by URN, return it; every field outside the metadata list answers nothing
 * (the #552 class: a nested field does not re-check the parent's gate, so the record must not carry them). A personal or
 * private memory of another person, a missing one, and a caller without the stored platform role stay null, the same
 * answer as a missing reference. `effectiveAccess`, `effectiveAccesses` and `resolveUrn` agree. The list queries are
 * unchanged (not decided, item 5 of the gate).
 *
 * The field list is read from the schema itself, so a field added later is judged here: it answers nothing on a
 * metadata record until someone adds it to the list on purpose.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { randomBytes } from 'node:crypto';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { isMetadataOnlyRecord, markedForGuardPins, METADATA_COLUMNS } from '../../modules/core/lib/auth/metadataOnlyRecord.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, orgAdmin: Row, org: Row;
let app: Row, agentId: string, K: Row, G: Row, P: Row, V: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);

/**
 * The metadata a role-only admin sees (Vera's FIT, issuecomment-8087709450: name, class, owner, and what the caller may
 * do). `id`/`urn`/`portalUrl` address it; `createdAt`/`updatedAt` date it; `shareable` is the class restated; `appType` is
 * an App's class. The `can*`/`viewer*` fields are the caller's own capabilities, each judged by its own gate.
 */
const MEMORY_METADATA = [
  'id', 'urn', 'portalUrl', 'name', 'class', 'shareable', 'ownerUserId', 'organizationId', 'organization',
  'createdAt', 'updatedAt', 'canDelete', 'canWrite', 'canSeeShares',
];
const APP_METADATA = [
  'id', 'urn', 'portalUrl', 'name', 'appType', 'ownerUserId', 'organizationId', 'organization',
  'createdAt', 'updatedAt', 'canDelete', 'viewerManages', 'viewerManageSources',
];

const api = new ApolloServer<Context>({ typeDefs, resolvers });
afterAll(() => api.stop());
async function ask(query: string, c: Context): Promise<any> {
  const { body } = await api.executeOperation({ query }, { contextValue: c });
  if (body.kind !== 'single') throw new Error('unexpected incremental response');
  return JSON.parse(JSON.stringify(body.singleResult));
}

type TypeRef = { kind: string; name: string | null; ofType: TypeRef | null };
type Field = { name: string; type: TypeRef; args: Array<{ name: string; type: TypeRef }> };
async function fieldsOf(type: string): Promise<Field[]> {
  const ref = 'kind name ofType { kind name ofType { kind name ofType { kind name } } }';
  const out = await ask(`{ __type(name: "${type}") { fields { name type { ${ref} } args { name type { ${ref} } } } } }`, { db, roles: [] } as unknown as Context);
  return out.data.__type.fields;
}
const named = (t: TypeRef): TypeRef => (t.ofType ? named(t.ofType) : t);
/** #9342: the page types of a list (`{ items, total, hasMore }` and nothing else), whose empty form is an empty page. */
const PAGE_TYPES: Set<string> = await (async () => {
  const out = await ask('{ __schema { types { name kind fields { name } } } }', { db, roles: [] } as unknown as Context);
  return new Set((out.data.__schema.types as Array<{ name: string; kind: string; fields: Array<{ name: string }> | null }>)
    .filter((t) => t.kind === 'OBJECT' && (t.fields ?? []).map((f) => f.name).sort().join() === 'hasMore,items,total').map((t) => t.name));
})();
const EMPTY_PAGE = { items: [], total: 0, hasMore: false };
/**
 * What a metadata record answers for a field it does not carry: null, an empty list, an empty page with total 0 (a non-null
 * page of a list, #9342: the page form of the empty list), or (another non-null object or scalar) a refusal.
 */
const shapeOf = (t: TypeRef): 'null' | 'empty' | 'page' | 'refused' =>
  t.kind !== 'NON_NULL' ? 'null' : t.ofType?.kind === 'LIST' ? 'empty' : PAGE_TYPES.has(named(t).name ?? '') ? 'page' : 'refused';
const selection = (f: Field, extraArgs: Record<string, string>): string => {
  const required = f.args.filter((a) => a.type.kind === 'NON_NULL').map((a) => `${a.name}: ${extraArgs[a.name] ?? '"x"'}`);
  const args = required.length ? `(${required.join(', ')})` : '';
  const kind = named(f.type).kind;
  return `${f.name}${args}${kind === 'OBJECT' || kind === 'INTERFACE' || kind === 'UNION' ? ' { __typename }' : ''}`;
};

async function memory(cls: string, slug: string): Promise<Row> {
  const strict = cls === 'personal' || cls === 'private';
  return db.memory.create({
    data: {
      name: slug, urn: `lee8700:${slug}`, class: cls as never, ownerUserId: lee.id, userId: strict ? lee.id : null,
      visibility: cls === 'knowledge' ? 'ORGANIZATION' : cls === 'group' ? 'GROUP' : null, createdBy: lee.id,
      description: `about ${slug}`, tags: ['t'], data: { secret: slug },
    } as never,
    select: { id: true },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const user = (k: number, name: string, roles: string[]) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `${name}-${n}`, handle: `${name}8700`, roles: roles as never }, select: { id: true } });
  lee = await user(91, 'lee', ['READER']);
  pat = await user(92, 'pat', ['ADMIN']);
  kim = await user(93, 'kim', ['READER']);
  orgAdmin = await user(94, 'orgadmin', ['READER']);
  org = await db.organization.create({ data: { name: 'Vendor', urn: `vendor-${n}.example` }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', visibility: 'PUBLIC' }, as(orgAdmin))).id;
  app = await db.app.create({
    data: { ownerUserId: lee.id, name: 'L', urn: 'lee8700:l', description: 'lee app', policy: { p: 1 }, properties: { q: 2 } } as never,
    select: { id: true },
  });
  await db.appMember.create({ data: { appId: app.id, userId: lee.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: app.id, userId: kim.id, role: 'member' } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) } as never });
  K = await memory('knowledge', 'k');
  G = await memory('group', 'g');
  await db.memoryMember.create({ data: { memoryId: G.id, userId: lee.id, role: 'owner' } });
  P = await memory('personal', 'p');
  V = await memory('private', 'v');
  await db.node.create({ data: { memoryId: K.id, loc: 'a', name: 'A', content: 'secret of K', createdBy: lee.id } as never });
});

describe('#8700 a role-only admin opens a person\'s memory as its metadata record', () => {
  it.each([['knowledge', () => K, 'k'], ['group', () => G, 'g']] as const)('%s memory, by id and by URN', async (_cls, row, slug) => {
    for (const ref of [row().id, `hrn:mem:lee8700:${slug}`]) {
      const out = await ask(`{ memory(ref: "${ref}") { ${MEMORY_METADATA.map((f) => (f === 'organization' ? 'organization { id }' : f)).join(' ')} } }`, asPat());
      expect(out.errors, ref).toBeUndefined();
      expect(out.data.memory, ref).toMatchObject({
        id: row().id, name: slug, class: _cls, ownerUserId: lee.id, organizationId: null, organization: null,
        canDelete: true, canWrite: false, canSeeShares: false,
      });
    }
  });

  it('the owner still opens the whole record', async () => {
    const out = await ask(`{ memory(ref: "${K.id}") { description tags data } }`, as(lee));
    expect(out.data.memory).toEqual({ description: 'about k', tags: ['t'], data: { secret: 'k' } });
  });
});

describe('#8700 every other Memory field answers nothing on the metadata record (#552)', async () => {
  const fields = (await fieldsOf('Memory')).filter((f) => !MEMORY_METADATA.includes(f.name));
  it('the schema has fields to judge', () => expect(fields.length).toBeGreaterThan(30));
  it.each(fields.map((f) => [f.name, f] as const))('Memory.%s', async (_name, f) => {
    const out = await ask(`{ memory(ref: "${K.id}") { id ${selection(f, {})} } }`, asPat());
    const shape = shapeOf(f.type);
    if (shape === 'refused') {
      expect(out.data.memory).toBeNull();
      expect(out.errors?.map((e: any) => [e.path, e.extensions?.code])).toEqual([[['memory', f.name], 'FORBIDDEN']]);
    } else {
      expect(out.errors).toBeUndefined();
      expect(out.data.memory).toEqual({ id: K.id, [f.name]: shape === 'empty' ? [] : shape === 'page' ? { __typename: named(f.type).name } : null });
      if (shape === 'page') {
        const page = await ask(`{ memory(ref: "${K.id}") { ${f.name} { items { __typename } total hasMore } } }`, asPat());
        expect(page.data.memory[f.name]).toEqual(EMPTY_PAGE);
      }
    }
  });
});

describe('#8700 a role-only admin opens a person\'s App as its metadata record', () => {
  it('by id and by URN', async () => {
    for (const ref of [app.id, 'hrn:app:lee8700:l']) {
      const out = await ask(`{ app(ref: "${ref}") { ${APP_METADATA.map((f) => (f === 'organization' ? 'organization { id }' : f === 'viewerManageSources' ? 'viewerManageSources { source }' : f)).join(' ')} } }`, asPat());
      expect(out.errors, ref).toBeUndefined();
      expect(out.data.app, ref).toMatchObject({
        id: app.id, name: 'L', ownerUserId: lee.id, organizationId: null, organization: null, canDelete: true, viewerManages: true,
        viewerManageSources: [{ source: 'PLATFORM_ROLE' }],
      });
    }
  });

  it('the owner still opens the whole App', async () => {
    const out = await ask(`{ app(ref: "${app.id}") { description policy members { userId } } }`, as(lee));
    expect(out.data.app).toMatchObject({ description: 'lee app', policy: { p: 1 } });
    expect(out.data.app.members).toHaveLength(2);
  });
});

describe('#8700 every other App field answers nothing on the metadata record (#552)', async () => {
  const fields = (await fieldsOf('App')).filter((f) => !APP_METADATA.includes(f.name));
  it('the schema has fields to judge', () => expect(fields.length).toBeGreaterThan(30));
  it.each(fields.map((f) => [f.name, f] as const))('App.%s', async (_name, f) => {
    const out = await ask(`{ app(ref: "${app.id}") { id ${selection(f, { agentRef: `"${agentId}"` })} } }`, asPat());
    const shape = shapeOf(f.type);
    if (shape === 'refused') {
      expect(out.data.app).toBeNull();
      expect(out.errors?.map((e: any) => [e.path, e.extensions?.code])).toEqual([[['app', f.name], 'FORBIDDEN']]);
    } else {
      expect(out.errors).toBeUndefined();
      expect(out.data.app).toEqual({ id: app.id, [f.name]: shape === 'empty' ? [] : null });
    }
  });
});

describe('#8700 stays null, the same answer as a missing reference (cor:acl:010:02, cor:acl:060:01)', () => {
  const missing = '01a2b0000000700000000000000000ff';
  const q = (ref: string) => `{ memory(ref: "${ref}") { id name } }`;
  const qa = (ref: string) => `{ app(ref: "${ref}") { id name } }`;

  it('a personal or private memory of another person', async () => {
    const absent = await ask(q(missing), asPat());
    expect(absent).toEqual({ data: { memory: null } });
    for (const ref of [P.id, V.id, 'hrn:mem:lee8700:p', 'hrn:mem:lee8700:v']) expect(await ask(q(ref), asPat()), ref).toEqual(absent);
  });

  it('a caller without the platform role, or with it only on a stale token', async () => {
    expect(await ask(q(K.id), as(kim))).toEqual({ data: { memory: null } });
    expect(await ask(qa(app.id), as(orgAdmin))).toEqual({ data: { app: null } });
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    expect(await ask(q(K.id), asPat())).toEqual({ data: { memory: null } });
    expect(await ask(qa(app.id), asPat())).toEqual({ data: { app: null } });
  });

  it('the admin under impersonation, or through an App key', async () => {
    const imp = asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never });
    expect(await ask(q(K.id), imp)).toEqual({ data: { memory: null } });
    expect(await ask(qa(app.id), imp)).toEqual({ data: { app: null } });
    const keyed = asPat({ appId: app.id, appKeyId: 'k' } as never);
    expect(await ask(q(K.id), keyed)).toEqual({ data: { memory: null } });
  });
});

describe('#8799 BLIND P2-1: the record holds only the metadata columns, so a copy that loses the mark holds no content', () => {
  const CONTENT = ['description', 'data', 'schema', 'tags', 'policy', 'properties', 'config', 'source', 'organization', 'members', 'keys'];

  it.each([['memory', () => Q.memory({}, { ref: K.id }, asPat()), 'Memory'], ['App', () => Q.app({}, { ref: app.id }, asPat()), 'App']] as const)(
    'the %s record', async (_what, read, kind) => {
      const record = await read();
      expect(isMetadataOnlyRecord(record)).toBe(true);
      expect(Object.keys(record).every((k) => METADATA_COLUMNS[kind].includes(k)), Object.keys(record).join(',')).toBe(true);
      for (const c of CONTENT) expect(record, c).not.toHaveProperty(c);
      const copy = { ...record };
      expect(isMetadataOnlyRecord(copy)).toBe(false);
      for (const c of CONTENT) expect(copy, c).not.toHaveProperty(c);
    },
  );
});

describe('#8799 BLIND P2-5: a run, a worker credential and an App key open nothing on any door', () => {
  const callers = (): Array<[string, Context]> => [
    ['a run', asPat({ clientId: 'run:01a2b0000000000000000000000000aa' } as never)],
    ['a worker credential', asPat({ workerCredential: { id: '01a2b0000000000000000000000000cc' } } as never)],
    ['an App key', asPat({ appId: app.id, appKeyId: 'k' } as never)],
  ];

  it('memory(ref) and app(ref), by id and URN', async () => {
    for (const [who, c] of callers()) {
      for (const ref of [K.id, 'hrn:mem:lee8700:k']) expect(await ask(`{ memory(ref: "${ref}") { id } }`, c), `${who} ${ref}`).toEqual({ data: { memory: null } });
      for (const ref of [app.id, 'hrn:app:lee8700:l']) expect(await ask(`{ app(ref: "${ref}") { id } }`, c), `${who} ${ref}`).toEqual({ data: { app: null } });
    }
  });

  it('resolveUrn', async () => {
    for (const [who, c] of callers()) {
      expect(await Q.resolveUrn({}, { urn: 'hrn:mem:lee8700:k' }, c), who).toBeNull();
      expect(await Q.resolveUrn({}, { urn: 'hrn:app:lee8700:l' }, c), who).toBeNull();
    }
  });

  it('effectiveAccess and effectiveAccesses: the self-audit stays NOT_FOUND for them, impersonation and a stale role (LOCAL P3)', async () => {
    // Impersonation meets the audit's impersonation-scope gate first (#875, FORBIDDEN, before any open check); the others
    // the open check, which the metadata opening no longer passes for them (NOT_FOUND).
    const refused: Array<[string, Context, string]> = [
      ...callers().map(([who, c]) => [who, c, 'NOT_FOUND'] as [string, Context, string]),
      ['impersonation', asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never }), 'FORBIDDEN'],
    ];
    const code = async (fn: () => Promise<unknown>) => { try { await fn(); return 'answered'; } catch (e: any) { return e?.extensions?.code ?? String(e); } };
    for (const [who, c, refusal] of refused) {
      expect(await code(() => Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:mem:lee8700:k' }, c)), who).toBe(refusal);
      // effectiveAccesses answers a resource the caller cannot open with a null entry (or refuses the call outright).
      const many = await Q.effectiveAccesses({}, { user: pat.id, resources: ['hrn:mem:lee8700:g'] }, c).catch((e: any) => e?.extensions?.code);
      expect(many === refusal || (Array.isArray(many) && many.length === 1 && many[0] === null), `${who}: ${JSON.stringify(many)}`).toBe(true);
    }
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    expect(await code(() => Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:mem:lee8700:k' }, asPat()))).toBe('NOT_FOUND');
  });

  it('the predicates refuse them before reading the stored role', async () => {
    const { storedRolesOfDirectAdmin } = await import('../../modules/core/lib/auth/platformAdminMetadata.js');
    const noRead = { user: { findUnique: () => { throw new Error('read the stored role'); } } };
    for (const [who, c] of callers()) expect(await storedRolesOfDirectAdmin({ ...c, db: noRead } as never), who).toEqual([]);
  });
});

describe('#8799 BLIND P3-3: the stored role alone decides, whatever the token says', () => {
  it('a token older than the promotion opens the record; one older than the demotion does not', async () => {
    expect(isMetadataOnlyRecord(await Q.memory({}, { ref: K.id }, as(pat, ['READER'])))).toBe(true);
    expect(isMetadataOnlyRecord(await Q.app({}, { ref: app.id }, as(pat, ['READER'])))).toBe(true);
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    expect(await Q.memory({}, { ref: K.id }, asPat())).toBeNull();
  });
});

describe('#8799 BLIND P2-4: an ambiguous URN never resolves to the metadata record (ruling 0221)', () => {
  const LEGACY = 'amb8799:two';
  const read = (c: Context) => ask(`{ memory(ref: "${LEGACY}") { id } }`, c);

  it('a person\'s memory beside the admin\'s own: the ambiguity refusal, as before #8700', async () => {
    const own = await db.memory.create({ data: { name: 'own', urn: `pat8700:own`, class: 'knowledge', ownerUserId: pat.id, visibility: 'ORGANIZATION', createdBy: pat.id } as never, select: { id: true } });
    for (const id of [K.id, own.id]) await db.memory.update({ where: { id }, data: { legacyUrn: LEGACY } });
    const out = await read(asPat());
    expect(out.data?.memory ?? null).toBeNull();
    expect(JSON.stringify(out.errors)).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
  });

  it('two people\'s memories: the ambiguity refusal to the admin (who may open them), the missing answer to anyone else', async () => {
    const other = await memory('knowledge', 'k2');
    for (const id of [K.id, other.id]) await db.memory.update({ where: { id }, data: { legacyUrn: LEGACY } });
    const out = await read(asPat());
    expect(out.data?.memory ?? null).toBeNull();
    expect(JSON.stringify(out.errors)).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
    expect(await read(as(kim))).toEqual({ data: { memory: null } });
  });
});

describe('#8700 parity: effectiveAccess, effectiveAccesses and resolveUrn agree with memory(ref)/app(ref)', () => {
  const MANAGE_ONLY = { canRead: false, canWrite: false, canManage: true };

  it('the admin audits themselves on the memory and the App', async () => {
    expect(await Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:mem:lee8700:k' }, asPat())).toMatchObject(MANAGE_ONLY);
    expect(await Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:app:lee8700:l' }, asPat())).toMatchObject(MANAGE_ONLY);
    const many = await Q.effectiveAccesses({}, { user: pat.id, resources: ['hrn:mem:lee8700:g', 'hrn:app:lee8700:l'] }, asPat());
    expect(many.map((r: any) => r.access ?? r)).toEqual([expect.objectContaining(MANAGE_ONLY), expect.objectContaining(MANAGE_ONLY)]);
    // #8799 BLIND P3-2: carried by the platform role, nothing else.
    for (const resource of ['hrn:mem:lee8700:k', 'hrn:app:lee8700:l']) {
      const seen = await Q.effectiveAccess({}, { user: pat.id, resource }, asPat());
      expect(seen.grants.map((g: { source: string }) => g.source), resource).toEqual(['PLATFORM_ROLE']);
    }
  });

  it('about another person, the metadata opening does not count: the memory stays NOT_FOUND, the App answers as before #8700', async () => {
    const code = async (resource: string) => {
      try { await Q.effectiveAccess({}, { user: kim.id, resource }, asPat()); return 'answered'; }
      catch (e: any) { return e?.extensions?.code ?? String(e); }
    };
    expect(await code('hrn:mem:lee8700:k')).toBe('NOT_FOUND');
    // An App is not concealed in the audit: the audit gate answers it, the same with this change's file swapped for main's
    // (checked at b7b0bd94's merge base): the metadata opening is never asked about another person.
    expect(await code('hrn:app:lee8700:l')).toBe('answered');
  });

  it('resolveUrn names the memory and the App, and not a personal memory', async () => {
    expect(await Q.resolveUrn({}, { urn: 'hrn:mem:lee8700:k' }, asPat())).toMatchObject({ kind: 'memory', id: K.id });
    expect(await Q.resolveUrn({}, { urn: 'hrn:app:lee8700:l' }, asPat())).toMatchObject({ kind: 'app', id: app.id });
    expect(await Q.resolveUrn({}, { urn: 'hrn:mem:lee8700:p' }, asPat())).toBeNull();
  });

  it('the list queries are unchanged: neither lists the person\'s memory or App for the admin (item 5, not decided)', async () => {
    const mems = await Q.memories({}, {}, asPat());
    expect(mems.items.map((m: Row) => m.id)).not.toEqual(expect.arrayContaining([K.id]));
    const apps = await Q.apps({}, {}, asPat());
    expect(apps.items.map((a: Row) => a.id)).not.toContain(app.id);
  });
});

describe('#8700 the guard answers before any field\'s own resolver, whatever the row holds (#552)', async () => {
  /** A context that fails the test if a guarded field's own resolver touches it: the guard must answer first. */
  const untouchable = new Proxy({}, { get: (_t, key) => { throw new Error(`a guarded field read ctx.${String(key)}`); } });
  const marked = (row: Record<string, unknown>) => markedForGuardPins(row);
  for (const [type, allowed] of [['Memory', MEMORY_METADATA], ['App', APP_METADATA]] as const) {
    const fields = (await fieldsOf(type)).filter((f) => !allowed.includes(f.name));
    it.each(fields.map((f) => [f.name, f] as const))(`${type}.%s`, async (name, f) => {
      const resolve = (resolvers as any)[type][name];
      expect(typeof resolve, `${type}.${name} has no guarded resolver`).toBe('function');
      // Every column filled, so a default resolver that ran would return a value.
      const row = marked({ id: 'x', [name]: 'LEAK', keys: [{ id: 'k' }], subscriptions: [{ id: 's' }] });
      const shape = shapeOf(f.type);
      if (shape === 'refused') {
        let code: unknown;
        try { await resolve(row, {}, untouchable, {}); } catch (e: any) { code = e?.extensions?.code; }
        expect(code).toBe('FORBIDDEN');
      } else {
        expect(await resolve(row, {}, untouchable, {})).toEqual(shape === 'empty' ? [] : shape === 'page' ? EMPTY_PAGE : null);
      }
    });
  }
});

describe('#8700 the memory-only deployment serves the same guard (the core module\'s own resolvers)', () => {
  it('every Memory field outside the metadata list is guarded in the core module\'s map', async () => {
    const { coreModule } = await import('../../modules/core/module.js');
    const { typeDefs: coreDefs, resolvers: coreMap } = coreModule.graphql as unknown as { typeDefs: string; resolvers: any };
    const { parse, Kind } = await import('graphql');
    const declared = parse(coreDefs).definitions.flatMap((d: any) =>
      (d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION) && d.name.value === 'Memory' ? d.fields.map((f: any) => f.name.value) : []);
    const guarded = declared.filter((f: string) => !MEMORY_METADATA.includes(f));
    expect(guarded.length).toBeGreaterThan(30);
    const untouchable = new Proxy({}, { get: (_t, key) => { throw new Error(`a guarded field read ctx.${String(key)}`); } });
    for (const f of guarded) {
      const row = markedForGuardPins({ id: 'x', [f]: 'LEAK' });
      let answer: unknown;
      try { answer = await coreMap.Memory[f](row, {}, untouchable, {}); } catch (e: any) { answer = e?.extensions?.code; }
      // #9342: an empty page with total 0 is the page form of the empty list.
      const empty = (Array.isArray(answer) && answer.length === 0) || JSON.stringify(answer) === JSON.stringify(EMPTY_PAGE);
      expect([null, 'FORBIDDEN'], f).toContainEqual(empty ? null : answer);
    }
  });
});
