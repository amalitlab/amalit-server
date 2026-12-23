/**
 * #8065 (follow-up of #8058, part of #7906): the P3s of the owner table's seats. The schema text that states a type is
 * read with graphql's parser, not a regex (a `#` inside a one-line description, several declarations on one line); a
 * type on `HOMELESS_TYPES` that is no longer in the schema fails; a `table-owners.tsv` row shorter than the header and a
 * CRLF file are read exactly; the composition cache can be reset.
 */
import { describe, expect, it, vi } from 'vitest';
import '../../src/composition/hooks.js';
import { collectOwners, compositionCacheSize, parseTableOwners, resetCompositionCaches } from './graphql-owners.js';

// The first call of a run imports every resolver file: about 2 s here, over 5 s on a loaded runner.
vi.setConfig({ testTimeout: 120_000 });

const mk = () => () => 'x';

describe('#8065 the schema text is read with the parser', () => {
  const run = (text: string) => {
    const query = { Query: { planted: mk() } };
    const b = mk();
    return collectOwners({
      typeDefs: 'type Query { planted: Planted }\ntype Planted { a: String }\ntype Other { b: String }',
      homeless: [] as readonly string[],
      resolvers: { ...query, Other: { b } },
      manifests: [
        { name: 'core', graphql: { typeDefs: text, resolvers: query } },
        { name: 'platform', composedResolvers: { Other: { b } } },
      ],
    });
  };

  it('two declarations on one line state both types', async () => {
    const owners = await run('type Planted { a: String } type Other { b: String }');
    expect(owners.inventory.types.Planted).toMatchObject({ schemaText: 'core' });
    expect(owners.inventory.types.Other).toMatchObject({ schemaText: 'core', home: 'core', homeBy: 'schema-text' });
  });

  it('a "#" inside a one-line description does not hide the declaration after it', async () => {
    const owners = await run('type Planted { a: String }\n"Other, see # 12" type Other { b: String }');
    expect(owners.inventory.types.Other).toMatchObject({ schemaText: 'core', homeBy: 'schema-text' });
  });

  it('a type declared twice on one line is declared twice', async () => {
    await expect(run('type Planted { a: String } type Planted { a: String }')).rejects.toThrow('The type Planted is declared in the schema text of more than one place (core and core)');
  });

  it('comment-only schema text states nothing, and text that does not parse fails naming its module', async () => {
    expect((await run('# only a comment\n')).inventory.types.Other).toMatchObject({ schemaText: 'composition' });
    await expect(run('type Planted {')).rejects.toThrow('The schema text of the module "core" does not parse');
  });

  it('an `extend type` does not state the type', async () => {
    const owners = await run('type Planted { a: String }\nextend type Other { b: String }');
    expect(owners.inventory.types.Other).toMatchObject({ schemaText: 'composition', homeBy: 'fields' });
  });
});

describe('#8065 a type on the homeless list that is not in the schema fails', () => {
  it('names it', async () => {
    const resolvers = { Query: { a: mk() } };
    const input = (homeless: readonly string[]) => ({
      typeDefs: 'type Query { a: String }\ntype Orphan { x: String }',
      resolvers,
      manifests: [{ name: 'core', graphql: { typeDefs: '', resolvers } }],
      homeless,
    });
    expect((await collectOwners(input(['Orphan']))).inventory.types.Orphan.home).toBeNull();
    // A name that exists as an enum is no object type either.
    await expect(collectOwners({ ...input(['Orphan', 'Color']), typeDefs: 'type Query { a: String }\ntype Orphan { x: String }\nenum Color { RED }' })).rejects.toThrow('HOMELESS_TYPES lists Color');
    await expect(collectOwners(input(['Orphan', 'Gone']))).rejects.toThrow('HOMELESS_TYPES lists Gone, which is not an object or interface type of the schema: remove it from the list');
  });
});

describe('#8065 table-owners.tsv is read exactly', () => {
  it('refuses a row shorter than the header, naming its line', () => {
    expect(() => parseTableOwners('model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nApp\tapps\n')).toThrow('line 3');
  });

  it('refuses a model listed twice, and counts a blank line in the line numbers', () => {
    expect(() => parseTableOwners('model\ttable\towner\nUser\tusers\tauth\nUser\tusers\tcore\n')).toThrow('lists the model "User" twice (line 3)');
    expect(() => parseTableOwners('model\ttable\towner\nUser\tusers\tauth\n\nApp\tapps\n')).toThrow('line 4');
  });

  it('a CRLF file reads the same owners as an LF file, also when the owner is the last column', () => {
    for (const lf of ['model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nApp\tapps\tplatform\tlisted\t\n', 'model\ttable\towner\nUser\tusers\tauth\nApp\tapps\tplatform\n']) {
      const crlf = parseTableOwners(lf.replace(/\n/g, '\r\n'));
      expect(crlf).toEqual(parseTableOwners(lf));
      expect(crlf.get('App')).toBe('platform');
    }
  });
});

describe('#8065 the composition cache can be reset', () => {
  it('a reset is exported and a run after it gives the same owners', async () => {
    const { typeDefs } = await import('../../src/composition/api/graphql/schema/typeDefs.js');
    const { resolvers } = await import('../../src/composition/api/graphql/schema/resolvers.js');
    const { modules } = await import('../../src/composition/modules.js');
    const first = await collectOwners({ typeDefs, resolvers, manifests: modules });
    // The run filled both caches; a reset empties both (a reset that does nothing leaves them as they are, and the output the same).
    expect(compositionCacheSize().files).toBeGreaterThan(0);
    expect(compositionCacheSize().fields).toBeGreaterThan(0);
    resetCompositionCaches();
    expect(compositionCacheSize()).toEqual({ files: 0, fields: 0 });
    const second = await collectOwners({ typeDefs, resolvers, manifests: modules });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  }, 120_000);
});
