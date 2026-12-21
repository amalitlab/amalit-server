/**
 * #7581 F1: git sync decrypts the stored GitHub App key through the shared tokenCrypto, so the key name is read in one place.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { decryptToken } from './tokenCrypto.js';

// A fixed ciphertext in the stored format, iv(12) | tag(16) | data, made with node:crypto alone: not by encryptToken.
const KEY = '11'.repeat(32);
const STORED = 'IiIiIiIiIiIiIiIiYyEr4QHUA/KxEOkBLaDbUWSDaDulq789gFmxTi2GyuIqq/w=';

describe('a token stored today still decrypts (#7581)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['AMALIT_ENCRYPTION_KEY', 'HADRON_ENCRYPTION_KEY'])('with only %s set', (name) => {
    vi.stubEnv('AMALIT_ENCRYPTION_KEY', undefined);
    vi.stubEnv('HADRON_ENCRYPTION_KEY', undefined);
    vi.stubEnv(name, KEY);
    expect(decryptToken(STORED)).toBe('stored before #7581');
  });
});

describe.each(['gitMirrorCheckout', 'pushMemoryToGit', 'syncGraphFromGithub'])('%s (#7581)', (file) => {
  const source = readFileSync(`src/tools/gh/integrations/github/${file}.ts`, 'utf8');

  it('decrypts through tokenCrypto and keeps no copy of its own', () => {
    expect(source).toMatch(/import \{ decryptToken \} from '\.\.\/\.\.\/\.\.\/\.\.\/shared\/lib\/tokenCrypto\.js';/);
    expect(source).toContain('decryptToken(org.githubAppPrivateKeyEncrypted)');
    expect(source).not.toMatch(/function decryptToken|createDecipheriv|ENCRYPTION_KEY/);
  });
});
