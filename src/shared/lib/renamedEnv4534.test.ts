/**
 * #4534 step 2: the server's own environment variables are AMALIT_*; the HADRON_* name is still read, second, with one
 * notice per name. The reads that decide something are pinned one by one, so a site that skips the helper goes red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRenamedEnv, resetRenamedEnvNotices } from './renamedEnv.js';
import { decryptToken, encryptToken } from './tokenCrypto.js';
import { portFilePath } from './portFile.js';
import { readLogDetail } from './telemetry/jobLine.js';
import { readSlowRequestMs } from './telemetry/requestLine.js';

describe('readRenamedEnv (#4534)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetRenamedEnvNotices();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    warn.mockRestore();
  });

  it('reads the new name, and says nothing', () => {
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: '/new' })).toBe('/new');
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to the old name, with one notice that names both and shows no value', () => {
    const env = { HADRON_PORT_FILE: '/secret-value' };
    expect(readRenamedEnv('PORT_FILE', env)).toBe('/secret-value');
    expect(readRenamedEnv('PORT_FILE', env)).toBe('/secret-value');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('HADRON_PORT_FILE');
    expect(line).toContain('AMALIT_PORT_FILE');
    expect(line).not.toContain('secret-value');
  });

  it('#7577 raises no notice for values that differ only in surrounding whitespace, and returns the value as set', () => {
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: ' pad\n', HADRON_PORT_FILE: 'pad' })).toBe(' pad\n');
    expect(warn).not.toHaveBeenCalled();
  });

  it('prefers the new name when both are set, and says so only when they differ', () => {
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: '/a', HADRON_PORT_FILE: '/a' })).toBe('/a');
    expect(warn).not.toHaveBeenCalled();
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: '/new', HADRON_PORT_FILE: '/old' })).toBe('/new');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/\/new|\/old/);
  });

  it('treats an empty or blank new name as unset, so a copied .env.example does not hide the old value', () => {
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: '', HADRON_PORT_FILE: '/old' })).toBe('/old');
    expect(readRenamedEnv('PORT_FILE', { AMALIT_PORT_FILE: '  ', HADRON_PORT_FILE: '/old' })).toBe('/old');
    expect(readRenamedEnv('PORT_FILE', {})).toBeUndefined();
  });

  it('decrypts with the new key name what was encrypted under the old one, and the reverse', () => {
    const key = randomBytes(32).toString('hex');
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', undefined);
    vi.stubEnv('HADRON_ENCRYPTION_KEY', key);
    const old = encryptToken('stored before the rename');
    vi.stubEnv('HADRON_ENCRYPTION_KEY', undefined);
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', key);
    expect(decryptToken(old)).toBe('stored before the rename');
    const fresh = encryptToken('stored after');
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', undefined);
    vi.stubEnv('HADRON_ENCRYPTION_KEY', key);
    expect(decryptToken(fresh)).toBe('stored after');
  });

  it('refuses with the new name when neither key is set', () => {
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', undefined);
    vi.stubEnv('HADRON_ENCRYPTION_KEY', undefined);
    expect(() => encryptToken('x')).toThrow('AMALIT_ENCRYPTION_KEY env var is required');
  });

  it('is what the boot reads use', () => {
    expect(portFilePath({ AMALIT_PORT_FILE: '/new', HADRON_PORT_FILE: '/old' })).toBe('/new');
    expect(readLogDetail({ AMALIT_LOG_DETAIL: 'statements' })).toBe('statements');
    expect(readLogDetail({ HADRON_LOG_DETAIL: 'statements' })).toBe('statements');
    expect(readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: '150' })).toBe(150);
    expect(readSlowRequestMs({ HADRON_SLOW_REQUEST_MS: '150' })).toBe(150);
  });

  it('refuses a malformed new key instead of using the former name', () => {
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', 'not-hex');
    vi.stubEnv('HADRON_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    expect(() => encryptToken('x')).toThrow('AMALIT_ENCRYPTION_KEY must be 64 hex characters');
  });

  // A member or bracket read (`env.X`, `deps.env.X`, `opts.env['X']`), or a destructuring pattern assigned from any `env` or
  // `<object>.env` (#7581 F2, #7692: `deps.env`, `opts.env`), whose braces may nest one level (a default such as `= {}`).
  const braced = String.raw`(?:[^{}]|\{[^{}]*\})*`;
  const direct = new RegExp(
    String.raw`\benv(?:\??\.|\[\s*['"\`])(?:AMALIT|HADRON)_[A-Z0-9_]+|` +
    String.raw`\{${braced}\b(?:AMALIT|HADRON)_[A-Z0-9_]+\b${braced}\}\s*(?::[^=;{}]+)?=\s*(?:[\w$]+\??\.)*env\b`,
  );

  it.each([
    'const { HADRON_PORT_FILE } = process.env;',
    "const {\n  PORT,\n  AMALIT_LOG_DETAIL: detail = '',\n} = process.env;",
    'const { AMALIT_PORT_FILE }: NodeJS.ProcessEnv = env;',
    'const { AMALIT_PORT_FILE } = deps.env;',
    'const { HADRON_PORT_FILE: file } = opts.env;',
    "const { AMALIT_PORT_FILE = '', HADRON_PORT_FILE: { x } = {} } = deps.env;",
    "const { PORT, AMALIT_LOG_DETAIL = { level: 'a' }.level } = process.env;",
    'const { PORT, AMALIT_X: { y } = {}, Z } = env;',
    "const v = deps.env['HADRON_PORT_FILE'];",
  ])('#7581 F2, #7692: the guard sees the destructured or member read %j', (source) => {
    expect(direct.test(source)).toBe(true);
  });

  it.each(['const { PORT } = opts.env;', "const o = { AMALIT_X: { y: 1 } };\nconst { A } = deps.env;"])(
    '#7692: the guard lets %j pass', (source) => { expect(direct.test(source)).toBe(false); },
  );

  it('#7581 F2: the guard lets an object that only sets the variables pass', () => {
    expect(direct.test("const child = { AMALIT_PORT_FILE: '/p' };\nconst { PORT } = process.env;")).toBe(false);
  });

  it('is the only way server source reads these variables', () => {
    const sources = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/(^|\/)test\//.test(f));
    expect(sources.length).toBeGreaterThan(500);
    expect(sources.filter((f) => direct.test(readFileSync(join('src', f), 'utf8')))).toEqual([]);
  });

  it('runs with every former server name blank, so a machine\'s .env cannot reach a test that unsets the new name (#7575)', () => {
    const names = new Set<string>();
    for (const f of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts') || /(^|\/)test\//.test(f)) continue;
      for (const m of readFileSync(join('src', f), 'utf8').matchAll(/readRenamedEnv\('([A-Z0-9_]+)'/g)) names.add(m[1]!);
    }
    expect(names.size).toBeGreaterThanOrEqual(9);
    expect([...names].filter((n) => process.env[`HADRON_${n}`] !== '')).toEqual([]);
  });
});
