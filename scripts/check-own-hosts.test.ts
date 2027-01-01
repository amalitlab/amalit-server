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
    `const from = 'Amalit <noreply@hadronmemory.com>';`,
    `const from = process.env.EMAIL_FROM || 'Amalit <noreply@hadrongraph.io>';`,
    `const rpId = process.env.PASSKEY_RP_ID ?? 'hadronmemory.com';`,
    ` * see https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:dev:x`,
    `const u = 'HTTPS://HadronMemory.com:443/';`,
    // Joran F1 (#7153): the removed contact-form default was at the company's domain.
    `const to = process.env.CONTACT_EMAIL ?? 'info@baragaun.com';`,
    // Joran F2 / Jill F1 (#7153): a cookie domain, a host with a port or a path, a template, an escaped regex.
    `res.cookie('s', v, { domain: '.hadronmemory.com' });`,
    `const h = 'hadronmemory.com:443';`,
    `const u = 'hadronmemory.com/app';`,
    'const u = `hadronmemory.com${path}`;',
    'const u = `https://${sub}.hadronmemory.com`;',
    `const own = /^(?:.+\\.)?hadronmemory\\.com$/;`,
    `const own = new RegExp('hadronmemory\\\\.com');`,
    // Joran F4 (#7153): an exempt quoted name earlier on a comment line does not hide a host after it.
    ' * the org `hadronmemory.com` lives at https://hadronmemory.com/app',
  ])('flags %s', (line) => {
    expect(flagged(line)).toBe(true);
  });

  // #7157 item 1 (Joran F1, blind delta): on a comment line only the exact quoted domain is an organization's name;
  // a leading dot, a port or a path makes it a host.
  it.each([
    ` * the cookie domain (\`.hadronmemory.com\`) is shared`,
    ` * served on \`hadronmemory.com:443\``,
    ` * the page at \`hadronmemory.com/app\``,
    `// 'hadronmemory.com:443'`,
    `// "hadronmemory.com/docs"`,
    // #7157 item 2 (Jill N1): a trailing dot or a query after a quoted domain is still a host.
    `const h = 'hadronmemory.com.';`,
    `const u = 'hadronmemory.com?x=1';`,
    `const u = 'hadronmemory.com:8080';`,
    // Blind F1 (#7266): a port is flagged whatever follows it, unless a name continues.
    `const u = 'hadronmemory.com:443?x=1';`,
    `const u = 'hadronmemory.com:443#top';`,
    'const u = `hadronmemory.com:${port}`;',
    'const u = `hadronmemory.com:443${path}`;',
    ` * served on \`hadronmemory.com:443 \` over TLS`,
    `const u = 'hadronmemory.com:8080';`.replace("'hadronmemory.com:8080'","'hadronmemory.com:65535'"),
  ])('flags %s', (line) => {
    expect(flagged(line)).toBe(true);
  });

  it.each([
    // #7157 item 2: a digit-first slug after the colon is a memory name, not a port.
    `const memory = 'hadronmemory.com:2026-notes';`,
    `const memory = 'hadronmemory.com:2026a';`,
    `const memory = 'hadronmemory.com:7_notes';`,
    ` * the memory \`hadronmemory.com:2026-notes\``,
  ])('leaves %s alone', (line) => {
    expect(flagged(line)).toBe(false);
  });

  it.each([
    ` * hrn:node:hadronmemory.com:specs:cor:aut:040:06`,
    `const ref = 'hrn:mem:hadronmemory.com:specs';`,
    ` * slugs without a colon (\`hadronmemory.com\`, \`org-a\`)`,
    `const u = 'https://portal.example.test/app/u/hrn:node:hadronmemory.com:dev:x';`,
    `const u = 'https://hadronmemory.com.example.test/';`,
    ` * the organization's root (\`baragaun.com\`) is an identifier`,
    `const urn = 'hrn:node:baragaun.com:secureid:x';`,
    // An organization's memory slug: the colon is followed by a name, not a port.
    `const memory = 'hadronmemory.com:dev';`,
  ])('leaves %s alone', (line) => {
    expect(flagged(line)).toBe(false);
  });
});
