/**
 * amalit-server#6898, pull request 3: the rules of `typesFromBelow` and `moduleEndpoints` that today's modules do not
 * reach (no module above core states a part of the API, and auth's part has no type a deployment switch removes), pinned
 * on modules made up for the test. Each test here kills one mutant the endpoint pins let live.
 */
import { buildSchema } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineModule } from '../../../../shared/lib/moduleManifest.js';
import { moduleEndpoints } from './deploymentSchema.js';
import { typesFromBelow } from './moduleSchema.js';

afterEach(() => vi.unstubAllEnvs());

const userField = () => 'x';
const low = defineModule({
  name: 'low',
  graphql: {
    version: 'v1',
    typeDefs: 'extend type Query { lowRoot: Int }\ntype Person { id: ID! signature: SigningRequest }\ntype SigningRequest { id: ID! }',
    resolvers: { Query: { lowRoot: () => 1 }, Person: { id: userField } },
  },
});
const mid = defineModule({
  name: 'mid',
  graphql: { version: 'v1', typeDefs: 'extend type Query { person: Person }', resolvers: { Query: { person: () => null } } },
});
const high = defineModule({
  name: 'high',
  graphql: { version: 'v1', typeDefs: 'extend type Query { highRoot: Gadget }\ntype Gadget { id: ID! }\nextend type Person { gadget: Gadget }', resolvers: { Query: { highRoot: () => null } } },
});

const endpoint = (path: string) => moduleEndpoints([low, mid, high]).find((e) => e.path === path)!;

describe('the types from below (#6898)', () => {
  it('come only from the modules before it in the list: nothing of a module above reaches a lower endpoint', () => {
    const schema = buildSchema(endpoint('/mid/v1/graphql').typeDefs);
    expect(schema.getType('Person')).toBeDefined();
    expect(schema.getType('Gadget')).toBeUndefined();
    expect(Object.keys((schema.getType('Person') as { getFields(): object }).getFields())).not.toContain('gadget');
    expect(Object.keys(schema.getQueryType()!.getFields())).toEqual(['person']);
    expect(endpoint('/mid/v1/graphql').resolvers).toHaveProperty('Person.id', userField);
  });

  it('are pruned by the deployment switches as the part itself is', () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    expect(buildSchema(endpoint('/mid/v1/graphql').typeDefs).getType('SigningRequest')).toBeDefined();
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    const schema = buildSchema(endpoint('/mid/v1/graphql').typeDefs);
    expect(schema.getType('SigningRequest')).toBeUndefined();
    expect(Object.keys((schema.getType('Person') as { getFields(): object }).getFields())).toEqual(['id']);
  });

  it('refuse a part that names a type neither it nor a module below defines', () => {
    expect(() => typesFromBelow('extend type Query { thing: Nowhere }', [low.graphql!])).toThrow(/names the type Nowhere/);
  });

  it('refuse two modules below that both define one type', () => {
    const twin = defineModule({ name: 'twin', graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: {} } });
    expect(() => typesFromBelow('extend type Query { person: Person }', [low.graphql!, twin.graphql!])).toThrow(/Two modules below define the type Person/);
  });

  // Two modules below, the second extending the first's type with a resolver of its own.
  const badge = () => 'b';
  const extender = defineModule({
    name: 'extender',
    graphql: { version: 'v1', typeDefs: 'extend type Person { badge: String }', resolvers: { Person: { badge } } },
  });

  it('take the resolvers of every module below that adds fields to a type, not only of the module that defines it', () => {
    const { typeDefs, resolvers } = typesFromBelow('extend type Query { person: Person }', [low.graphql!, extender.graphql!]);
    expect(typeDefs).toMatch(/badge: String/);
    expect(resolvers).toHaveProperty('Person.id', userField);
    expect(resolvers).toHaveProperty('Person.badge', badge);
  });

  it('accept a module below that extends a type before the module that defines it, whatever the order', () => {
    const { typeDefs, resolvers } = typesFromBelow('extend type Query { person: Person }', [extender.graphql!, low.graphql!]);
    expect(Object.keys((buildSchema(`type Query { person: Person }\n${typeDefs}`).getType('Person') as { getFields(): object }).getFields()))
      .toEqual(expect.arrayContaining(['id', 'signature', 'badge']));
    expect(resolvers).toHaveProperty('Person.id', userField);
    expect(resolvers).toHaveProperty('Person.badge', badge);
  });

  it('still refuse a second definition when an extension came first', () => {
    const twin = defineModule({ name: 'twin', graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: {} } });
    expect(() => typesFromBelow('extend type Query { person: Person }', [extender.graphql!, low.graphql!, twin.graphql!]))
      .toThrow(/Two modules below define the type Person/);
  });

  it('refuse a type the modules below only extend and never define', () => {
    expect(() => typesFromBelow('extend type Query { person: Person }', [extender.graphql!])).toThrow(/names the type Person/);
  });

  // #7871: the rules the table of today's modules does not reach, on made-up modules.
  it('take the members of a union and the interface a taken type names by a field, but not the implementers of a taken interface', () => {
    const shapes = defineModule({
      name: 'shapes',
      graphql: {
        version: 'v1',
        typeDefs: 'interface Shape { id: ID! }\ntype Square implements Shape { id: ID! }\ntype Circle { id: ID! }\ntype Triangle { id: ID! }\nunion Round = Circle\ntype Holder { round: Round shape: Shape }',
        resolvers: {},
      },
    });
    const { typeDefs } = typesFromBelow('extend type Query { holder: Holder }', [shapes.graphql!]);
    expect(typeDefs).toContain('union Round = Circle');
    expect(typeDefs).toContain('interface Shape');
    expect(typeDefs).toMatch(/type Circle/);
    // Square implements the taken Shape, and nothing the part or a taken type names names Square: it stays below.
    expect(typeDefs).not.toMatch(/type Square/);
    expect(typeDefs).not.toMatch(/type Triangle/);
  });

  it('take the interface a taken type implements', () => {
    const shapes = defineModule({
      name: 'shapes',
      graphql: { version: 'v1', typeDefs: 'interface Shape { id: ID! }\ntype Square implements Shape { id: ID! }', resolvers: {} },
    });
    expect(typesFromBelow('extend type Query { square: Square }', [shapes.graphql!]).typeDefs).toContain('interface Shape');
  });

  it('take an enum a module below extends, with the extension', () => {
    const base = defineModule({
      name: 'base',
      graphql: { version: 'v1', typeDefs: 'enum Colour { RED }\ntype Pen { colour: Colour }', resolvers: {} },
    });
    const more = defineModule({ name: 'more', graphql: { version: 'v1', typeDefs: 'extend enum Colour { BLUE }', resolvers: {} } });
    const { typeDefs } = typesFromBelow('extend type Query { pen: Pen }', [base.graphql!, more.graphql!]);
    expect(typeDefs).toMatch(/enum Colour/);
    expect(typeDefs).toContain('BLUE');
    expect(typeDefs).toContain('RED');
  });

  it('do not take a directive definition as a type, and do not need one to stand', () => {
    const marked = defineModule({
      name: 'marked',
      graphql: { version: 'v1', typeDefs: 'directive @audited on FIELD_DEFINITION\ntype Person { id: ID! }', resolvers: {} },
    });
    // `@audited` is no type: naming it must not make the definer check or the queue treat it as one.
    expect(() => typesFromBelow('extend type Query { audited: Int }', [marked.graphql!])).not.toThrow();
    expect(typesFromBelow('extend type Query { audited: Int }', [marked.graphql!]).typeDefs).toBe('');
    const twin = defineModule({ name: 'twin', graphql: { version: 'v1', typeDefs: 'directive @audited on FIELD_DEFINITION', resolvers: {} } });
    expect(() => typesFromBelow('extend type Query { person: Person }', [marked.graphql!, twin.graphql!])).not.toThrow();
    // A directive that shares its name with a taken type is not that type: nothing of it is emitted, and it is no second definer.
    const same = defineModule({ name: 'same', graphql: { version: 'v1', typeDefs: 'directive @Person on FIELD_DEFINITION', resolvers: {} } });
    const { typeDefs } = typesFromBelow('extend type Query { person: Person }', [marked.graphql!, same.graphql!]);
    expect(typeDefs).toContain('type Person');
    expect(typeDefs).not.toContain('directive');
  });

  it('take the resolvers of a type a module states twice (its definition and its own extension) once, and refuse no field', () => {
    const idField = () => 'id';
    const twice = defineModule({
      name: 'twice',
      graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }\nextend type Person { handle: String }', resolvers: { Person: { id: idField } } },
    });
    const { resolvers } = typesFromBelow('extend type Query { person: Person }', [twice.graphql!]);
    expect(resolvers.Person).toBe(twice.graphql!.resolvers.Person);
  });

  it('refuse a field that two modules below both resolve', () => {
    const one = defineModule({ name: 'one', graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: { Person: { id: () => 1 } } } });
    const two = defineModule({ name: 'two', graphql: { version: 'v1', typeDefs: 'extend type Person { id2: ID }', resolvers: { Person: { id: () => 2 } } } });
    expect(() => typesFromBelow('extend type Query { person: Person }', [one.graphql!, two.graphql!])).toThrow(/Person: the field id is defined by/);
  });

  it('leave out a resolver entry that is undefined, and refuse one that is null, below and in the part itself', () => {
    const nulled = defineModule({
      name: 'nulled',
      graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: { Person: null as unknown as object } },
    });
    const filler = defineModule({ name: 'filler', graphql: { version: 'v1', typeDefs: 'extend type Person { badge: String }', resolvers: { Person: { badge: () => 'b' } } } });
    const holey = defineModule({ name: 'holey', graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: { Person: undefined as unknown as object } } });
    // Below: a null map is refused, whichever module holds it; an undefined one is no map and displaces nothing.
    expect(() => typesFromBelow('extend type Query { person: Person }', [nulled.graphql!, filler.graphql!])).toThrow(/null resolver map for the type Person/);
    expect(() => typesFromBelow('extend type Query { person: Person }', [filler.graphql!, nulled.graphql!])).toThrow(/null resolver map for the type Person/);
    const below = typesFromBelow('extend type Query { person: Person }', [holey.graphql!, filler.graphql!]);
    expect(below.resolvers.Person).toBe(filler.graphql!.resolvers.Person);
    expect(typesFromBelow('extend type Query { person: Person }', [holey.graphql!]).resolvers).not.toHaveProperty('Person');
    // The part's own map: undefined is dropped before Apollo sees it, null stops the start.
    const own = defineModule({
      name: 'own',
      graphql: { version: 'v1', typeDefs: 'extend type Query { ownRoot: Int }\ntype Thing { id: ID! }', resolvers: { Query: { ownRoot: () => 1 }, Thing: undefined as unknown as object } },
    });
    const parts = moduleEndpoints([own]).find((e) => e.path === '/own/v1/graphql')!;
    expect(Object.keys(parts.resolvers)).toEqual(expect.arrayContaining(['Query', 'DateTime']));
    expect(parts.resolvers).not.toHaveProperty('Thing');
    const ownNull = defineModule({
      name: 'ownnull',
      graphql: { version: 'v1', typeDefs: 'extend type Query { ownRoot: Int }\ntype Thing { id: ID! }', resolvers: { Query: { ownRoot: () => 1 }, Thing: null as unknown as object } },
    });
    expect(() => moduleEndpoints([ownNull])).toThrow(/null resolver map for the type Thing/);
  });
});
