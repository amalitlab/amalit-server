/** Advisory GraphQL schema comparison. Both inputs are exported SDL files. */
import { readFileSync } from 'node:fs';
import { buildSchema, findBreakingChanges, isInterfaceType, isListType, isNonNullType, isObjectType } from 'graphql';

try {
  const [basePath, headPath] = process.argv.slice(2);
  if (!basePath || !headPath) throw new Error('Both SDL paths are required');
  const base = buildSchema(readFileSync(basePath, 'utf8'));
  const head = buildSchema(readFileSync(headPath, 'utf8'));
  const changes = findBreakingChanges(base, head);
  // GraphQL considers output nullability tightening compatible, but #579 asks
  // that these contract changes be surfaced alongside breaking changes.
  const tightened = (before, after) => {
    if (!isNonNullType(before) && isNonNullType(after)) return true;
    if (isNonNullType(before)) before = before.ofType;
    if (isNonNullType(after)) after = after.ofType;
    if (isListType(before) && isListType(after)) return tightened(before.ofType, after.ofType);
    return false;
  };
  for (const [name, oldType] of Object.entries(base.getTypeMap())) {
    if (name.startsWith('__') || !(isObjectType(oldType) || isInterfaceType(oldType))) continue;
    const newType = head.getType(name);
    if (!(isObjectType(newType) || isInterfaceType(newType))) continue;
    for (const [field, oldField] of Object.entries(oldType.getFields())) {
      const newField = newType.getFields()[field];
      if (newField && tightened(oldField.type, newField.type)) {
        changes.push({ description: `${name}.${field} output tightened from ${oldField.type} to ${newField.type}.` });
      }
    }
  }
  console.log('## GraphQL schema compatibility\n');
  if (changes.length === 0) {
    console.log('No breaking changes detected.');
  } else {
    console.log(`Breaking changes or output nullability tightenings detected (${changes.length}):\n`);
    for (const change of changes) console.log(`- ${change.description}`);
  }
  console.log('\nThis report is advisory and does not block the pull request.');
} catch (error) {
  console.error('GraphQL schema comparison failed:', error instanceof Error ? error.message : String(error));
  console.log('## GraphQL schema compatibility\n\nCould not compare the GraphQL schemas. Inspect the job logs. This report is advisory.');
}
