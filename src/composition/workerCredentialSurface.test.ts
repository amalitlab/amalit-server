/**
 * #1880 (S3): the closed table against the real schema, so a rename or a new door cannot slip past it. Its tools are held
 * against a running server's own list in `test/workerCredentialAccepted1880.test.ts`.
 */
import { buildSchema, getNamedType, isInputObjectType, type GraphQLInputType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { typeDefs } from './api/graphql/schema/typeDefs.js';
import { WORKER_CREDENTIAL_SURFACE, workerCredentialToolRefusal } from './workerCredentialSurface.js';

const schema = buildSchema(typeDefs);
const roots = { query: schema.getQueryType()!.getFields(), mutation: schema.getMutationType()!.getFields() };
const table = WORKER_CREDENTIAL_SURFACE as Record<'query' | 'mutation' | 'tool', Record<string, { own?: string }>>;

/** Every argument path of a field, input objects opened. */
const paths = (args: ReadonlyArray<{ name: string; type: GraphQLInputType }>, prefix = '', depth = 0): string[] =>
  args.flatMap(({ name, type }) => {
    const named = getNamedType(type);
    return [prefix + name, ...(isInputObjectType(named) && depth < 4 ? paths(Object.values(named.getFields()), `${prefix}${name}.`, depth + 1) : [])];
  });

describe('#1880 S3: the closed table', () => {
  it('names only doors that exist', () => {
    for (const kind of ['query', 'mutation'] as const) {
      expect(Object.keys(table[kind]).filter((f) => !f.startsWith('__') && !(f in roots[kind])), kind).toEqual([]);
    }
  });

  it('holds every mutation that takes an instruction claim (cor:dmo:050:12)', () => {
    const instructed = Object.values(roots.mutation).filter((f) => f.args.some((x) => x.name === 'instruction')).map((f) => f.name);
    expect(instructed.length).toBeGreaterThan(50);
    expect(instructed.filter((f) => !(f in table.mutation))).toEqual([]);
  });

  it('holds none of a person\'s acts', () => {
    const never = [
      'createUserApiKey', 'revokeUserApiKey', 'createAppKey', 'regenerateAppKey', 'grantAppKeyScope', 'createGrant', 'updateMemory', 'transferMemoryOwnership',
      'createMemoryShare', 'updateMemoryShareRole', 'deleteMemoryShare', 'addMemoryMember', 'updateMemoryMemberRole', 'removeMemoryMember',
      'addOrgMember', 'updateOrgMember', 'removeOrgMember', 'updateUserRoles', 'createSecret', 'updateSecret', 'deleteSecret', 'revealSecret', 'issueSecretReadClient',
      'startImpersonation', 'mergeUsers', 'deleteUser', 'startSession', 'resumeSession', 'createResumeClaim', 'answerQuestion', 'updateMyProfile', 'rotateAgentWebhook',
    ];
    expect(never.filter((f) => !(f in roots.mutation))).toEqual([]);
    expect(never.filter((f) => f in table.mutation)).toEqual([]);
  });

  it('judges every argument of a listed door that names the caller\'s session', () => {
    const reads = ['teamWorkItems.sessionRef']; // a filter over the team's recorded work, not who is calling
    const open: string[] = [];
    for (const kind of ['query', 'mutation'] as const) {
      for (const [name, rule] of Object.entries(table[kind])) {
        for (const path of name.startsWith('__') ? [] : paths(roots[kind][name].args)) {
          if (/(^|\.)session(Id|Ref)?$/i.test(path) && rule.own !== path) open.push(`${name}.${path}`);
        }
      }
    }
    expect(open).toEqual(reads);
  });

  it('judges the session argument on a listed tool', () => {
    const auth = { workerCredential: { id: 'c', sessionId: 'own', workerId: 'w' } };
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', { session: 'own' })).toBeNull();
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', {})).toBeNull();
    expect(workerCredentialToolRefusal(auth, 'amalit_create_node', { session: 'other' })?.content[0].text).toContain('[worker_credential_other_session]');
  });

  it('leaves every other caller alone', () => {
    expect(workerCredentialToolRefusal({}, 'amalit_start_session', {})).toBeNull();
  });
});
