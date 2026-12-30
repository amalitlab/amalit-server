import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HADRON_SERVER_VERSION } from './deploymentInfo.js';
import { VERSION_IN_TEXT } from '../../../scripts/check-server-version-claim.mjs';
import { LAST_HAND_SET_MINOR, listVersionNotes, loadServerVersion, serverVersionForNoteCount, versionNotesCandidates } from './versionNotes.js';

/** #8581: the server version is derived from the note files, readable from src/ and from dist/, and never a stale fallback. */
const here = dirname(fileURLToPath(import.meta.url));
const scratch: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'vnotes8581-')); scratch.push(d); return d; };
afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });
const notesDir = (root: string, files: Record<string, string>) => {
  const d = join(root, 'version-notes');
  mkdirSync(d, { recursive: true });
  for (const [n, t] of Object.entries(files)) writeFileSync(join(d, n), t);
  return d;
};

describe('the derived number', () => {
  it('is 0.<142 + notes>.0, one minor per note', () => {
    expect([0, 1, 2, 10].map(serverVersionForNoteCount)).toEqual(['0.142.0', '0.143.0', '0.144.0', '0.152.0']);
    expect(LAST_HAND_SET_MINOR).toBe(142);
  });
  it('the served constant equals the count of the real notes, in the same string shape as before', () => {
    const notes = listVersionNotes(join(here, 'version-notes'));
    expect(notes.length).toBeGreaterThan(0);
    expect(HADRON_SERVER_VERSION).toBe(`0.${142 + notes.length}.0`);
    expect(HADRON_SERVER_VERSION).toMatch(/^0\.\d+\.0$/);
  });
  it('no real note states a version above 0.142.0 (its own number is unknown before the merge)', () => {
    for (const n of listVersionNotes(join(here, 'version-notes'))) {
      const text = readFileSync(join(here, 'version-notes', n), 'utf8');
      for (const m of text.matchAll(VERSION_IN_TEXT)) expect(Number(m[1]), `${n} names ${m[0]}`).toBeLessThanOrEqual(142);
    }
  });
});

describe('where the notes are read from', () => {
  it('next to the module (tests and tsx run from src/)', () => {
    const root = tmp();
    const d = notesDir(root, { '1.md': 'a', '2.md': 'b', 'README.md': 'r' });
    expect(loadServerVersion([d])).toBe('0.144.0');
  });
  it('from dist/: the compiled module has no notes beside it, so the same path under src/ is read', () => {
    const root = tmp();
    mkdirSync(join(root, 'dist', 'composition', 'mcp'), { recursive: true });
    notesDir(join(root, 'src', 'composition', 'mcp'), { '7.md': 'a' });
    const candidates = versionNotesCandidates(join(root, 'dist', 'composition', 'mcp'));
    expect(candidates[0]).toBe(join(root, 'dist', 'composition', 'mcp', 'version-notes'));
    expect(loadServerVersion(candidates)).toBe('0.143.0');
  });
  it('the real candidates, from the real module path and from its dist twin, both reach the real notes', () => {
    const fromSrc = versionNotesCandidates(here);
    const fromDist = versionNotesCandidates(here.replace(`${join('src', 'composition', 'mcp')}`, join('dist', 'composition', 'mcp')));
    expect(loadServerVersion(fromSrc)).toBe(HADRON_SERVER_VERSION);
    expect(loadServerVersion(fromDist)).toBe(HADRON_SERVER_VERSION);
  });
});

describe('it fails loudly and never falls back to a stale number', () => {
  it('a missing directory', () => {
    expect(() => loadServerVersion([join(tmp(), 'nope')])).toThrow(/no note file found/);
  });
  it('an empty directory, or one holding only the README', () => {
    expect(() => loadServerVersion([notesDir(tmp(), {})])).toThrow(/no note file found/);
    expect(() => loadServerVersion([notesDir(tmp(), { 'README.md': 'r' })])).toThrow(/no note file found/);
  });
  it('a dotfile (.DS_Store, a swap file) is ignored and does not stop the server (#8586 F6)', () => {
    expect(loadServerVersion([notesDir(tmp(), { '1.md': 'a', '.DS_Store': 'x', '.gitkeep': '' })])).toBe('0.143.0');
  });
  it('a directory or a symlink named like a note is refused, not counted (#8586 F1)', () => {
    const asDir = notesDir(tmp(), { '1.md': 'a' });
    mkdirSync(join(asDir, '5.md'));
    expect(() => loadServerVersion([asDir])).toThrow(/not a note/);
    const asLink = notesDir(tmp(), { '1.md': 'a' });
    symlinkSync(join(asLink, '1.md'), join(asLink, '6.md'));
    expect(() => loadServerVersion([asLink])).toThrow(/not a note/);
  });
  it('a stray file (it would make the count and the mapping disagree)', () => {
    expect(() => loadServerVersion([notesDir(tmp(), { '1.md': 'a', 'notes.txt': 'x' })])).toThrow(/not a note/);
    expect(() => loadServerVersion([notesDir(tmp(), { '1.md': 'a', 'feature.md': 'x' })])).toThrow(/not a note/);
  });
  it('an empty first candidate does not hide that the second is read', () => {
    expect(loadServerVersion([notesDir(tmp(), {}), notesDir(tmp(), { '3.md': 'a' })])).toBe('0.143.0');
  });
});
