/**
 * Whether one schema is a part of another (hadron-server#8065, follow-up of #8058): what `core-v1.sdl` must be of
 * `graphql.sdl`. By name, by kind, and below the name: a field's type, an argument and its type, an input field, an enum
 * value, a union member and an interface the type implements. Returns the problems, one line each; none means a part.
 *
 * One way on purpose: it asks whether everything the PART states is the whole's. A field, argument or value the whole
 * has and the part lacks is no problem (a part is smaller). Not compared: default values, directives, descriptions and
 * the root type names.
 */
import { isEnumType, isInputObjectType, isInterfaceType, isObjectType, isScalarType, isUnionType, type GraphQLNamedType, type GraphQLSchema } from 'graphql';

const kindOf = (type: GraphQLNamedType): string =>
  isObjectType(type) ? 'an object type' : isInterfaceType(type) ? 'an interface' : isInputObjectType(type) ? 'an input' : isEnumType(type) ? 'an enum' : isUnionType(type) ? 'a union' : 'a scalar';

export function notPartOf(part: GraphQLSchema, whole: GraphQLSchema): string[] {
  const problems: string[] = [];
  for (const type of Object.values(part.getTypeMap())) {
    if (type.name.startsWith('__')) continue;
    // A scalar has no fields: it is a part when the whole schema names it (the built-in ones are in every schema).
    if (isScalarType(type)) { if (!whole.getType(type.name)) problems.push(`${type.name}: not a type in the whole schema`); continue; }
    const other = whole.getType(type.name);
    if (!other) { problems.push(`${type.name}: not a type in the whole schema`); continue; }
    if (kindOf(other) !== kindOf(type)) { problems.push(`${type.name}: ${kindOf(type)}, the whole schema has ${kindOf(other)}`); continue; }
    if (isEnumType(type) && isEnumType(other)) {
      const values = new Set(other.getValues().map((v) => v.name));
      for (const value of type.getValues()) if (!values.has(value.name)) problems.push(`${type.name}.${value.name}: not a value in the whole schema`);
    } else if (isUnionType(type) && isUnionType(other)) {
      const members = new Set(other.getTypes().map((t) => t.name));
      for (const member of type.getTypes()) if (!members.has(member.name)) problems.push(`${type.name}: member ${member.name} is not a member in the whole schema`);
    } else if (isInputObjectType(type) && isInputObjectType(other)) {
      const fields = other.getFields();
      for (const [name, field] of Object.entries(type.getFields())) {
        if (!fields[name]) problems.push(`${type.name}.${name}: not a field in the whole schema`);
        else if (String(field.type) !== String(fields[name].type)) problems.push(`${type.name}.${name}: type ${field.type}, the whole schema has ${fields[name].type}`);
      }
    } else if ((isObjectType(type) && isObjectType(other)) || (isInterfaceType(type) && isInterfaceType(other))) {
      const fields = other.getFields();
      for (const [name, field] of Object.entries(type.getFields())) {
        const wholeField = fields[name];
        if (!wholeField) { problems.push(`${type.name}.${name}: not a field in the whole schema`); continue; }
        if (String(field.type) !== String(wholeField.type)) problems.push(`${type.name}.${name}: type ${field.type}, the whole schema has ${wholeField.type}`);
        for (const arg of field.args) {
          const wholeArg = wholeField.args.find((a) => a.name === arg.name);
          if (!wholeArg) problems.push(`${type.name}.${name}(${arg.name}): not an argument in the whole schema`);
          else if (String(arg.type) !== String(wholeArg.type)) problems.push(`${type.name}.${name}(${arg.name}): type ${arg.type}, the whole schema has ${wholeArg.type}`);
        }
      }
      const implemented = new Set(other.getInterfaces().map((i) => i.name));
      for (const iface of type.getInterfaces()) if (!implemented.has(iface.name)) problems.push(`${type.name}: implements ${iface.name}, which the whole schema type does not`);
    }
  }
  return problems;
}
