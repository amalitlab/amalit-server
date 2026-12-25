/** #2447 (#2413 S4): the agent guide must state the two-URL boot as merged, per procedure. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const section = (doc: string, heading: string) => {
  const start = doc.indexOf(`## ${heading}`);
  expect(start, `${heading} section exists`).toBeGreaterThanOrEqual(0);
  const next = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, next < 0 ? undefined : next);
};

/**
 * A cutover-state line: one of the runbook's steps R1..R4, as a whole token, followed within 120 characters by
 * "NOT done". The guide must not carry one (#2657). The `\b` on each side keeps R10, R12, XR1 and R1x out (#6279).
 */
const CUTOVER_STATE_LINE = /\bR[1-4]\b[\s\S]{0,120}NOT done/;

// AGENTS.md is the one agent guide (its shape: scripts/agent-guide.test.ts). The env table lives in docs/engineering/environment-variables.md.

describe('AGENTS.md', () => {
  const doc = read('AGENTS.md');
  const envDoc = read('docs/engineering/environment-variables.md');
  const dbDoc = read('docs/engineering/local-database-and-tests.md');

  it('has an env-table row for MIGRATE_DATABASE_URL that states the unset fallback and the verify exits', () => {
    const row = envDoc.split('\n').find((l) => l.startsWith('| `MIGRATE_DATABASE_URL`'));
    expect(row).toBeDefined();
    expect(row).toContain('db.runtime_role.owner_serving');
    expect(row).toContain('RUNTIME_ROLE_NAME');
    expect(row).toContain('scripts/docker-start.sh');
  });

  it('says DATABASE_URL is the serve credential and where the owner URL is used', () => {
    const row = envDoc.split('\n').find((l) => l.startsWith('| `DATABASE_URL`'))!;
    expect(row).toMatch(/serve/i);
    expect(row).toContain('MIGRATE_DATABASE_URL');
  });

  // #2657: the guide (a public file) does not carry the production recipe, the URL-per-procedure table or the cutover
  // state; they live in the ops node it links to.
  it('Production database section links the ops node and keeps the guardrails', () => {
    const prod = section(doc, 'Production database');
    expect(prod).toContain('hrn:node:hadronmemory.com:dev:ops:alpha:db-access');
    for (const kept of ['scripts/docker-start.sh', 'runtime-role.sql', 'serve-role-smoke', 'MIGRATE_DATABASE_URL']) {
      expect(prod, kept).toContain(kept);
    }
    expect(prod).toMatch(/needs its own grant/i);
    expect(prod).not.toMatch(new RegExp(['register', 'grant'].join(' '), 'i')); // #6408: the authorization register is retired
    expect(prod).toMatch(/never put the owner URL into `DATABASE_URL`/i);
    expect(prod).toMatch(/as the owner, never as the superuser/i);
  });

  it('does not carry the production access recipe or the cutover state', () => {
    for (const text of [doc, envDoc, dbDoc]) {
      expect(text).not.toContain('printenv MIGRATE_DATABASE_URL');
      expect(text).not.toMatch(/ssh root@/);
      expect(text).not.toMatch(CUTOVER_STATE_LINE);
    }
  });

  it('never shows the owner URL being placed in the serve slot', () => {
    for (const text of [doc, envDoc, dbDoc]) {
      expect(text).not.toMatch(/DATABASE_URL=["']?\$\{?MIGRATE_DATABASE_URL/);
      expect(text).not.toMatch(/(?<!MIGRATE_)DATABASE_URL=\$\(.*printenv MIGRATE_DATABASE_URL/);
    }
  });

  it('Local Postgres section says local dev stays single-role', () => {
    const local = section(doc, 'Local Postgres setup');
    expect(local).toContain('MIGRATE_DATABASE_URL');
    expect(local).toMatch(/single[- ]role/i);
  });
});

// #6279 (from #6270's blind review): the token boundary on R[1-4] is pinned both ways. Without the leading `\b`
// XR1 matches; without the trailing one R10, R12 and R1x do.
describe('the cutover-state pattern', () => {
  it.each(['R1 NOT done', 'R2: NOT done', '(R3) is NOT done', 'step R4, the window, NOT done', 'R1\nNOT done'])(
    'matches R1..R4 as a whole token: %j',
    (line) => expect(line).toMatch(CUTOVER_STATE_LINE),
  );
  it.each(['R10 NOT done', 'R12 NOT done', 'XR1 NOT done', 'R1x NOT done'])(
    'does not match a longer or other token: %j',
    (line) => expect(line).not.toMatch(CUTOVER_STATE_LINE),
  );
});

it('.env.example documents MIGRATE_DATABASE_URL as optional and commented out', () => {
  const env = read('.env.example');
  expect(env).toMatch(/^# MIGRATE_DATABASE_URL=/m);
  expect(env).not.toMatch(/^MIGRATE_DATABASE_URL=/m);
});
