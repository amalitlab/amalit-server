/**
 * amalit-server#9410: the reference boot prompt's core settles three rules the pilot runs found (hadron-internal#227): the `--as` rule after a deliberate
 * session end (Holger, QASI answer a, 2026-12-31), the signature URL and the scratch path. The nodes are the source; `docs/engineering/reference-boot-prompt-4228/`
 * is the copy in this repo, and this test pins the copy's text and its stated word counts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DIR = 'docs/engineering/reference-boot-prompt-4228';
const read = (f: string) => readFileSync(f, 'utf8');
const core = read(`${DIR}/core.md`);
const words = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;
const line = (starts: string) => core.split('\n').find((l) => l.startsWith(starts)) ?? '';

describe('#9410 reference boot prompt core', () => {
  it('step 1 allows --as only after the worker\'s own deliberate session end, own name and own App, and quotes the answer', () => {
    const s = line('1. ');
    expect(s).toContain('"yes, narrowly: after the worker\'s own deliberate session end, own name and own App only"');
    expect(s).toContain('--as <your own name> --app <your own App>');
    expect(s).toContain('nothing broader');
  });

  it('step 1 keeps the ban for every other lost binding and for a second bind', () => {
    const s = line('1. ');
    expect(s).toMatch(/Any other lost binding: never `--as`/);
    expect(s).toContain('with no `--as`');
    expect(s).toContain('never use `--force`');
  });

  it('step 1 says a first bind uses --as only on the coordinator\'s say (#10043), once', () => {
    const s = line('1. ');
    expect(s).toContain("A first bind uses `--as` only on your coordinator's say.");
    expect(s).not.toContain('A first bind needs');
  });

  it('the procedures table names the ask-a-human task the node names, not the retired one (#10043)', () => {
    expect(core).toContain('`ask-human-a-question`');
    expect(core).not.toContain('ask-the-human-through-the-envoy');
  });

  it('direction 7 names the variable and the literal host it falls back to, and no other host', () => {
    const s = line('7. **Sign what leaves the team.**');
    expect(s).toContain('({{worker.url}})');
    expect(s).toContain('https://amalit.baragaun.com/app/u/<worker URN>');
    expect(s).not.toContain('hadronmemory.com');
  });

  it('direction 9 names the harness scratchpad first, then the Orca path, and says the path is Orca-only', () => {
    const s = line('9. **Big scratch stays off `/tmp`.**');
    expect(s).toContain("harness's scratchpad");
    expect(s).toContain('/home/orca/scratch/<your name>/');
    expect(s).toContain('Orca hosts only');
    expect(s.indexOf("harness's scratchpad")).toBeLessThan(s.indexOf('/home/orca/scratch'));
  });

  it('the word counts the doc states are the files\' own counts', () => {
    const doc = read('docs/engineering/reference-boot-prompt-4228.md');
    const stated = (n: number) => n.toLocaleString('en-US');
    const coreWords = words(core);
    expect(doc).toContain(`The core alone is ${stated(coreWords)} words`);
    for (const [role, label] of [['server-engineer', 'server-engineer'], ['qa-engineer', 'qa-engineer'], ['coordinator', 'coordinator']] as const) {
      const total = words(`${read(`${DIR}/${role}.md`).trim()}\n\n${core.trim()}`);
      expect(doc, label).toMatch(new RegExp(`\\| ${label} \\| [\\d,]+ \\| ${stated(total)} \\|`));
    }
  });
});
