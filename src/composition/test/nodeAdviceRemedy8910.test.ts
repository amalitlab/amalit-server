/**
 * #8910 (QAHU = a): every node-advice code carries a remedy beside its text, from one shared list.
 *
 * The list (`core/lib/nodeAdviceRemedy.ts`) is the one place a remedy is written. This file pins four things:
 *   1. a code the emitters emit is in the list (a new code cannot ship without a decision: a remedy or a stated `none`);
 *   2. the wording of each remedy, and that it is plain text (no markup, no URN, nothing a caller wrote);
 *   3. the GraphQL carrier and the MCP renderers hand each warning its remedy, and the `task.*` warnings get none;
 *   4. the MCP line is `Remedy: <text>` directly after the warning, and a warning with a stated `none` would print no line.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NODE_ADVICE, remedyLine, remedyOf, type NodeAdviceCode } from '../../modules/core/lib/nodeAdviceRemedy.js';
import { shapeResponseWarnings, TASK_WARNING_CODES } from '../../modules/proj/api/graphql/schema/resolvers.taskWarnings.js';
import { oversizeContentWarnings, renderIncludePinWarnings } from '../../modules/core/lib/includes/plainPinWarnings.js';
import {
  REVERSE_EDGE_CODE, REVERSE_EDGE_MORE_CODE, REVERSE_EDGE_MORE_REMEDY, REVERSE_EDGE_MORE_TEXT, REVERSE_EDGE_REMEDY, REVERSE_EDGE_TEXT,
  renderReverseEdgeAdvice,
} from '../../modules/core/lib/reverseEdgeWarning.js';

const EMITTERS = [
  '../../modules/core/lib/includes/plainPinWarnings.ts',
  '../../modules/core/lib/reverseEdgeWarning.ts',
];

/** Every advice code literal an emitter source names: `code: '<x>'` or a `..._CODE = '<x>'` constant. */
function codesNamedBy(file: string): string[] {
  const src = readFileSync(new URL(file, import.meta.url), 'utf8');
  const found = new Set<string>();
  for (const m of src.matchAll(/(?:code:\s*|_CODE\s*=\s*)'([a-z]+(?:\.[a-z-]+)+)'/g)) found.add(m[1]!);
  return [...found];
}

const WORDING: Record<NodeAdviceCode, string> = {
  'include.pin.unkept': 'Approve or sign the pinned include revision, or unpin it, so it is not pruned.',
  'content.resolution.oversize': 'Edit the content down, or read it with raw: true to get the stored text.',
  'edge.create.reverse-exists': 'Keep one direction: delete this link or the existing opposite one unless both are intended.',
  'edge.create.reverse-more': 'Check the other new links in this call for the same opposite-direction duplicate.',
};

describe('#8910 the shared remedy list', () => {
  it('names every code the emitters emit, and nothing the emitters do not', () => {
    const emitted = [...new Set(EMITTERS.flatMap(codesNamedBy))].sort();
    expect(emitted).toEqual(['content.resolution.oversize', 'edge.create.reverse-exists', 'edge.create.reverse-more', 'include.pin.unkept']);
    expect(Object.keys(NODE_ADVICE).sort()).toEqual(emitted);
  });

  it('gives each code a remedy or an explicit none with its reason, never an empty entry', () => {
    for (const [code, entry] of Object.entries(NODE_ADVICE) as [string, { remedy?: string; none?: string }][]) {
      const text = entry.remedy ?? entry.none;
      expect(text, code).toBeTruthy();
      expect(text!.trim(), code).toBe(text);
    }
  });

  it('pins the wording of each remedy', () => {
    for (const code of Object.keys(WORDING) as NodeAdviceCode[]) {
      expect((NODE_ADVICE[code] as { remedy: string }).remedy, code).toBe(WORDING[code]);
    }
  });

  it('keeps every remedy plain text: one sentence, no markup, no URN, no placeholder for user data', () => {
    for (const [code, entry] of Object.entries(NODE_ADVICE) as [string, { remedy?: string }][]) {
      const r = entry.remedy ?? '';
      expect(r, code).not.toMatch(/[<>`*_{}[\]|\\]|hrn:|urn:|https?:|\$\{|%s|\n/i);
      expect(r, code).toMatch(/^[A-Z].*\.$/);
      expect(r.length, code).toBeLessThan(160);
    }
  });
});

describe('#8910 the emitters hand each warning its remedy', () => {
  it('the oversize warning carries the oversize remedy', () => {
    const [w] = oversizeContentWarnings('{{> t}}' + 'a'.repeat(2 * 1024 * 1024));
    expect(w).toMatchObject({ code: 'content.resolution.oversize', remedy: WORDING['content.resolution.oversize'] });
  });

  it('the reverse-link constants are the list\'s remedies', () => {
    expect(REVERSE_EDGE_CODE).toBe('edge.create.reverse-exists');
    expect(REVERSE_EDGE_REMEDY).toBe(remedyOf('edge.create.reverse-exists'));
    expect(REVERSE_EDGE_MORE_CODE).toBe('edge.create.reverse-more');
    expect(REVERSE_EDGE_MORE_REMEDY).toBe(remedyOf('edge.create.reverse-more'));
  });
});

describe('#8910 the MCP text', () => {
  it('prints `Remedy: <text>` on the line after each include-pin warning, once per code, in the order given', () => {
    const text = renderIncludePinWarnings([
      { code: 'include.pin.unkept', text: 'ignored', remedy: 'ignored' },
      { code: 'content.resolution.oversize', text: 'ignored', remedy: 'ignored' },
      { code: 'include.pin.unkept', text: 'ignored', remedy: 'ignored' },
    ]);
    expect(text.match(/Warning \[/g)).toHaveLength(2);
    expect(text.match(/\nRemedy: /g)).toHaveLength(2);
    expect(text).toContain(`\nRemedy: ${WORDING['include.pin.unkept']}`);
    expect(text).toContain(`\nRemedy: ${WORDING['content.resolution.oversize']}`);
    expect(text).not.toContain('ignored');
    // The remedy follows its own warning, not the other one's.
    expect(text.indexOf('Warning [include.pin.unkept]')).toBeLessThan(text.indexOf(`Remedy: ${WORDING['include.pin.unkept']}`));
    expect(text.indexOf(`Remedy: ${WORDING['include.pin.unkept']}`)).toBeLessThan(text.indexOf('Warning [content.resolution.oversize]'));
  });

  it('prints the remedy after the edge URN of a named reverse link, and after the more-links line', () => {
    const text = renderReverseEdgeAdvice([
      { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, remedy: REVERSE_EDGE_REMEDY, edgeUrn: 'urn:edge:example' },
      { code: REVERSE_EDGE_MORE_CODE, text: REVERSE_EDGE_MORE_TEXT, remedy: REVERSE_EDGE_MORE_REMEDY },
    ]);
    expect(text).toBe(
      `\n\nWarning [${REVERSE_EDGE_CODE}]: ${REVERSE_EDGE_TEXT}\n  urn:edge:example\nRemedy: ${WORDING['edge.create.reverse-exists']}`
      + `\n\nWarning [${REVERSE_EDGE_MORE_CODE}]: ${REVERSE_EDGE_MORE_TEXT}\nRemedy: ${WORDING['edge.create.reverse-more']}`,
    );
  });

  it('remedyLine is one line: a newline, `Remedy: `, the text', () => {
    expect(remedyLine('x.')).toBe('\nRemedy: x.');
  });
});

describe('#8910 the task family and the drift guard', () => {
  it('task.* and the other task-carrier codes, node.write.task-used-missing included, are not node advice and gain no remedy', () => {
    expect(TASK_WARNING_CODES).toContain('node.write.task-used-missing');
    for (const code of TASK_WARNING_CODES) expect(Object.keys(NODE_ADVICE), code).not.toContain(code);
    const shaped = shapeResponseWarnings(
      TASK_WARNING_CODES.map((code) => ({ path: `p-${code}`, warning: { code, text: 't' } as never })),
      new Set(),
    );
    expect(shaped.length).toBeGreaterThan(0);
    for (const w of shaped) expect(Object.keys(w), w.code).not.toContain('remedy');
  });

  it('no production file renders a `Warning [` line except the two shared node-advice renderers and the task carrier', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const allowed = new Set([
      'modules/core/lib/includes/plainPinWarnings.ts',
      'modules/core/lib/reverseEdgeWarning.ts',
      'modules/proj/api/graphql/schema/resolvers.taskWarnings.ts',
    ]);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'generated' || name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!name.endsWith('.ts') || name.endsWith('.test.ts') || full.includes('/test/')) continue;
        if (readFileSync(full, 'utf8').includes('Warning [')) hits.push(relative(root, full).split(sep).join('/'));
      }
    };
    walk(root);
    expect(hits.filter((h) => !allowed.has(h)).sort()).toEqual([]);
  });
});
