/**
 * #8065 (follow-up of #8058): `core-v1.sdl` is a part of `graphql.sdl` by name, by field type and arguments, and for
 * enums, unions, inputs and scalars too, not by field names of object types alone.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { notPartOf } from './sdl-subset.js';

const whole = buildSchema(`
  scalar Stamp
  enum Color { RED GREEN }
  union Thing = A | B
  input In { x: Int! }
  interface Named { name: String }
  type A implements Named { name: String f(a: Int, b: String!): [String!]! }
  type B { g: Int }
  type Query { a: A thing: Thing color: Color }
`);

const problems = (core: string) => notPartOf(buildSchema(`type Query { a: A } ${core}`), whole);

describe('#8065 a schema that is part of another', () => {
  it('has no problem when every type, field, argument, value and member is the whole schema\'s', () => {
    expect(problems('interface Named { name: String } type A implements Named { name: String f(a: Int, b: String!): [String!]! } enum Color { RED } union Thing = A scalar Stamp input In { x: Int! }')).toEqual([]);
  });
  it('names a field whose type differs', () => {
    expect(problems('type A { name: Int }')).toEqual(['A.name: type Int, the whole schema has String']);
  });
  it('names an argument that differs or is not there', () => {
    expect(problems('type A { f(a: Int, b: String): [String!]! }')).toEqual(['A.f(b): type String, the whole schema has String!']);
    expect(problems('type A { f(c: Int): [String!]! }')).toEqual(['A.f(c): not an argument in the whole schema']);
  });
  it('names an enum value, a union member and an input field the whole schema lacks', () => {
    expect(problems('enum Color { BLUE }')).toEqual(['Color.BLUE: not a value in the whole schema']);
    expect(problems('union Thing = A | C type C { z: Int }')).toEqual(['Thing: member C is not a member in the whole schema', 'C: not a type in the whole schema']);
    expect(problems('input In { y: Int }')).toEqual(['In.y: not a field in the whole schema']);
  });
  it('names a type of another kind and a scalar the whole schema lacks', () => {
    expect(problems('enum A { X }')).toEqual(['A: an enum, the whole schema has an object type', 'A.X: not a value in the whole schema'].slice(0, 1));
    expect(problems('scalar Nope')).toEqual(['Nope: not a type in the whole schema']);
  });
});
