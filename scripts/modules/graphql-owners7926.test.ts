/**
 * #7926 (follow-up of #7910): the owner table fails where it used to guess or say nothing. An unknown module is not
 * the lowest rank, a type declared twice or named in a description has no home it can be given by luck, a claim made
 * through an object two modules share is seen, a type with no home must be on the list, and a table-owners file whose
 * columns moved is refused.
 */
import { describe, expect, it, vi } from 'vitest';
import '../../src/composition/hooks.js';
import { collectOwners, HOMELESS_TYPES, parseTableOwners } from './graphql-owners.js';

// The first call of a run imports every resolver file: about 2 s here, over 5 s on a loaded runner (#8065).
vi.setConfig({ testTimeout: 120_000 });

/** A resolver function is found by identity, so each field gets a function of its own. */
const mk = () => () => 'x';

describe('#7926 a module that is not in MODULE_ORDER is refused, not ranked lowest', () => {
  it('names the module', async () => {
    const [planted, a] = [mk(), mk()];
    await expect(collectOwners({
      typeDefs: 'type Query { planted: Planted }\ntype Planted { a: String }',
      homeless: [],
      resolvers: { Query: { planted }, Planted: { a } },
      manifests: [
        { name: 'core', graphql: { typeDefs: '', resolvers: { Query: { planted } } } },
        { name: 'nonesuch', composedResolvers: { Planted: { a } } },
      ],
    })).rejects.toThrow('The module "nonesuch" is not in MODULE_ORDER');
  });
});

describe('#7926 the schema text that states a type', () => {
  const base = (planted: string, other: string) => {
    const query = { Query: { planted: mk(), other: mk() } };
    const b = mk();
    return {
      typeDefs: 'type Query { planted: Planted other: Other }\ntype Planted { a: String }\ntype Other { b: String }',
      homeless: [] as readonly string[],
      resolvers: { ...query, Other: { b } },
      manifests: [
        { name: 'core', graphql: { typeDefs: planted, resolvers: query } },
        { name: 'auth', graphql: { typeDefs: other, resolvers: {} } },
        { name: 'platform', composedResolvers: { Other: { b } } },
      ],
    };
  };

  it('a type declared in the schema text of two modules fails, naming both', async () => {
    await expect(collectOwners(base('type Planted { a: String }\ntype Other { b: String }', 'type Other { b: String }')))
      .rejects.toThrow('The type Other is declared in the schema text of more than one place (core and auth)');
  });

  it('a line of a description or a comment that starts with "type X" does not state X', async () => {
    const text = '"""\nWhat Planted is.\ntype Other { in a description }\n"""\ntype Planted { a: String }\n# type Other { in a comment }';
    const owners = await collectOwners(base(text, ''));
    // Other is stated by no text, so its home is the module of its one field with a resolver.
    expect(owners.inventory.types.Other).toMatchObject({ home: 'platform', homeBy: 'fields', schemaText: 'composition' });
    expect(owners.inventory.types.Planted).toMatchObject({ home: 'core', homeBy: 'schema-text' });
  });
});

describe('#7926 a claim made through an object two modules share is seen', () => {
  it('fails, naming both modules', async () => {
    const shared = { plantedShared7926: mk() };
    await expect(collectOwners({
      typeDefs: 'type Query { plantedShared7926: String }',
      homeless: [],
      resolvers: { Query: shared },
      manifests: [
        { name: 'proj', graphql: { typeDefs: '', resolvers: { Query: shared } } },
        { name: 'team', graphql: { typeDefs: '', resolvers: { Query: shared } } },
      ],
    })).rejects.toThrow('The field Query.plantedShared7926 is answered by more than one module (proj, team)');
  });
});

describe('#7926 a type with no home', () => {
  const input = (homeless?: readonly string[]) => {
    const resolvers = { Query: { a: mk() }, Other: { z: mk() } };
    return {
      typeDefs: 'type Query { a: String }\ntype Orphan { x: String }\ntype Homed { y: String }\ntype Other { z: Homed }',
      resolvers,
      manifests: [{ name: 'core', graphql: { typeDefs: '', resolvers } }],
      ...(homeless ? { homeless } : {}),
    };
  };

  it('fails unless it is on the list', async () => {
    await expect(collectOwners(input([]))).rejects.toThrow('No home for Orphan');
    const ok = await collectOwners(input(['Orphan']));
    expect(ok.inventory.types.Orphan).toMatchObject({ home: null, homeBy: 'none' });
  });

  it('a listed type that has found a home fails, so the list cannot go stale', async () => {
    await expect(collectOwners(input(['Orphan', 'Other']))).rejects.toThrow('HOMELESS_TYPES lists Other, which now has a home');
  });

  it("is exactly the listed types, on the real schema", async () => {
    const { typeDefs } = await import('../../src/composition/api/graphql/schema/typeDefs.js');
    const { resolvers } = await import('../../src/composition/api/graphql/schema/resolvers.js');
    const { modules } = await import('../../src/composition/modules.js');
    const real = await collectOwners({ typeDefs, resolvers, manifests: modules });
    expect(Object.entries(real.inventory.types).filter(([, entry]) => !entry.home).map(([name]) => name).sort()).toEqual([...HOMELESS_TYPES].sort());
  }, 120_000);
});

describe('#7926 table-owners.tsv is read by column, so its header is checked', () => {
  it('reads the model and the owner', () => {
    expect(parseTableOwners('model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\n').get('User')).toBe('auth');
  });

  it('refuses a layout whose columns moved', () => {
    expect(() => parseTableOwners('model\towner\ttable\nUser\tauth\tusers\n')).toThrow('must have "model" as its first column and "owner" as its third');
  });
});
