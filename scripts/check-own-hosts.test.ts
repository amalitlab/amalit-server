/** #7110: the own-host gate, on the real tree and on the shapes it must and must not flag. */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — plain .mjs checker, no type declarations by design
import { scanSource, scanTree } from './check-own-hosts.mjs';

const flagged = (line: string): boolean => (scanSource(line) as unknown[]).length > 0;

describe('check-own-hosts (#7110)', () => {
  it('src/ names no host of our own', () => {
    expect(scanTree()).toEqual([]);
  });

  it.each([
    `const u = 'https://hadronmemory.com/docs';`,
    `const u = 'https://api.hadronmemory.com';`,
    `const h = 'mcp.hadronmemory.com';`,
    `const from = 'Hadron <noreply@hadronmemory.com>';`,
    `const from = process.env.EMAIL_FROM || 'Hadron <noreply@hadrongraph.io>';`,
    `const rpId = process.env.PASSKEY_RP_ID ?? 'hadronmemory.com';`,
    ` * see https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:dev:x`,
    `const u = 'HTTPS://HadronMemory.com:443/';`,
  ])('flags %s', (line) => {
    expect(flagged(line)).toBe(true);
  });

  it.each([
    ` * hrn:node:hadronmemory.com:specs:cor:aut:040:06`,
    `const ref = 'hrn:mem:hadronmemory.com:specs';`,
    ` * slugs without a colon (\`hadronmemory.com\`, \`org-a\`)`,
    `const u = 'https://portal.example.test/app/u/hrn:node:hadronmemory.com:dev:x';`,
    `const u = 'https://hadronmemory.com.example.test/';`,
  ])('leaves %s alone', (line) => {
    expect(flagged(line)).toBe(false);
  });
});
