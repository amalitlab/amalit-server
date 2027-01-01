/**
 * hadron-server#8028 item 1: a schema template is built from `AMALIT_TEST_EMPTY_TEMPLATE` when it is set. pgvector is not
 * a trusted extension, so the merge train's role (not a superuser) cannot create it in a copy of template0; it builds from
 * an empty template its host created with pgvector installed. Unset, the build is from template0, as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { emptyTemplate, ensureSchemaTemplate } from './schemaTemplate.js';

afterEach(() => { vi.unstubAllEnvs(); });

/** An admin connection that lists no database and stops the build at its CREATE DATABASE, recording what it was asked. */
const recordingAdmin = () => {
  const queries: string[] = [];
  const admin = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.startsWith('SELECT datname')) return { rows: [] };
      if (sql.startsWith('CREATE DATABASE')) throw new Error('stop-8028');
      return { rows: [] };
    }),
  } as unknown as Client;
  return { admin, queries };
};

describe('#8028: the empty database a schema template is built from', () => {
  it('is AMALIT_TEST_EMPTY_TEMPLATE when set', async () => {
    vi.stubEnv('AMALIT_TEST_EMPTY_TEMPLATE', 'hadron_train_empty');
    const { admin, queries } = recordingAdmin();
    await expect(ensureSchemaTemplate(admin, 'hadron_train_test', { fingerprint: 'f'.repeat(16) })).rejects.toThrow('stop-8028');
    expect(queries.filter((q) => q.startsWith('CREATE DATABASE'))).toEqual([`CREATE DATABASE "hadron_train_test_s${'f'.repeat(16)}_build" TEMPLATE "hadron_train_empty"`]);
  });

  it('is template0 when unset or empty', async () => {
    for (const value of [undefined, '']) {
      vi.stubEnv('AMALIT_TEST_EMPTY_TEMPLATE', value);
      const { admin, queries } = recordingAdmin();
      await expect(ensureSchemaTemplate(admin, 'hadron_test', { fingerprint: 'e'.repeat(16) })).rejects.toThrow('stop-8028');
      expect(queries.filter((q) => q.startsWith('CREATE DATABASE'))).toEqual([`CREATE DATABASE "hadron_test_s${'e'.repeat(16)}_build" TEMPLATE "template0"`]);
    }
  });

  it('throws on anything but a plain lower-case name, rather than falling back to template0', () => {
    for (const bad of ['Upper', 'a"b', 'x; DROP DATABASE y', 'a'.repeat(64), '1abc']) {
      expect(() => emptyTemplate({ AMALIT_TEST_EMPTY_TEMPLATE: bad }), bad).toThrow(/AMALIT_TEST_EMPTY_TEMPLATE/);
    }
    expect(emptyTemplate({ AMALIT_TEST_EMPTY_TEMPLATE: 'hadron_train_empty' })).toBe('hadron_train_empty');
  });
});
