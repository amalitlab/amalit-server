/**
 * hadron-server#7869 item 1 (BLIND F4 and F6 on #7853): encrypt, decrypt and `hasSealedFields` read ONE field list,
 * `SEALED_FIELDS`, so a field added to `EncryptedNodeFields` cannot reach one of them and miss another. The list is held
 * to the interface here (and by `satisfies` at compile time).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey, hasSealedFields, SEALED_FIELDS } from './nodeCrypto.js';

const SOURCE = readFileSync(join(import.meta.dirname, 'nodeCrypto.ts'), 'utf8');

/** The members of `EncryptedNodeFields`, read as syntax. */
function interfaceFields(source: string): string[] {
  const file = ts.createSourceFile('nodeCrypto.ts', source, ts.ScriptTarget.Latest, true);
  const found = file.statements.filter((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'EncryptedNodeFields');
  expect(found).toHaveLength(1);
  expect(found[0]!.heritageClauses, 'inherited fields would be missed here').toBeUndefined();
  return found[0]!.members.map((m) => (m.name as ts.Identifier).text).sort();
}

const listed = Object.keys(SEALED_FIELDS).sort();

describe('#7869 one sealed-field list', () => {
  it('covers exactly the fields of EncryptedNodeFields', () => {
    expect(listed).toEqual(interfaceFields(SOURCE));
  });

  it('would fail for a fourth field added to the interface and not to the list (the control)', () => {
    const grown = SOURCE.replace('  abstract: string | null;\n', '  abstract: string | null;\n  summary: string | null;\n');
    expect(grown).not.toBe(SOURCE);
    expect(interfaceFields(grown)).toContain('summary');
    expect(listed).not.toEqual(interfaceFields(grown));
  });

  it.each(listed)('%s: encrypt seals it, hasSealedFields sees it alone, decrypt restores it', (field) => {
    const key = generateDataKey();
    const plain = `plain ${field}`;
    const sealed = encryptNodeFieldsWithKey({ [field]: plain }, key) as Record<string, unknown>;
    expect(sealed[field]).not.toEqual(plain);
    expect(hasSealedFields(sealed, key)).toBe(true);
    expect((decryptNodeFieldsWithKey({ ...sealed }, key) as Record<string, unknown>)[field]).toEqual(plain);
  });
});
