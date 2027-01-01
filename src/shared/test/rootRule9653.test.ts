/**
 * amalit-server#9653 (cor:urn:030:01, Holger's QASW answer B): main has no fixed root rule. The root is `hadronmemory.com`
 * on every server, read as itself and emitted; `us.amalit.ai`, which released command-line clients (v2.1.0 to v2.3.0)
 * send as an address root, is read as `hadronmemory.com` and never emitted (the change manager's answer 1 on the gate).
 * One pin per input shape: org, memory, node and Agent URNs, with and without the `<scheme>:<type>:` prefix, in any
 * letter case. Only an address root is read this way: a link's host and a mail address keep `us.amalit.ai`.
 */
import { describe, expect, it } from 'vitest';
import * as scheme from '../lib/urnScheme.js';
import { inCurrentForm, rewriteFormerRootsInText } from '../lib/urnScheme.js';
import { parseUrnInput, parseUrnV2 } from '../lib/urn.js';

/** Spelled out, not imported: the pins must fail on a server with another rule for the reason they name. */
const FORMER = 'us.amalit.ai';
const ROOT = 'hadronmemory.com';

/** Each input shape a client sends, as a function of its root. */
const SHAPES: ReadonlyArray<[string, (r: string) => string]> = [
  ['org, prefixed', (r) => `hrn:org:${r}`],
  ['org, bare', (r) => r],
  ['memory, prefixed', (r) => `hrn:mem:${r}:dev`],
  ['memory, ama: scheme', (r) => `ama:mem:${r}:dev`],
  ['memory, bare', (r) => `${r}:dev`],
  ['memory, bare double-colon', (r) => `${r}::dev`],
  ['node, prefixed', (r) => `hrn:node:${r}:dev:tasks:go`],
  ['node, bare', (r) => `${r}:dev:tasks:go`],
  ['agent, prefixed', (r) => `hrn:agent:${r}:coder`],
  ['agent, bare', (r) => `${r}:coder`],
  ['installed agent, qualifier', (r) => `hrn:agent:org-a::app-x::${r}:coder`],
];

describe('#9653 the former root is read as hadronmemory.com, every input shape', () => {
  it.each(SHAPES)('%s', (_label, shape) => {
    expect(inCurrentForm(shape(FORMER))).toBe(shape(ROOT));
    expect(inCurrentForm(shape(FORMER.toUpperCase()))).toBe(shape(ROOT));
  });

  it.each(SHAPES)('%s: hadronmemory.com is read as itself', (_label, shape) => {
    expect(inCurrentForm(shape(ROOT))).toBe(shape(ROOT));
  });

  it('the parsers return hadronmemory.com for the former root, prefixed and bare', () => {
    expect(parseUrnV2(`hrn:node:${FORMER}:dev:tasks:go`)).toMatchObject({ root: ROOT });
    expect(parseUrnV2(`hrn:org:${FORMER}`)).toMatchObject({ root: ROOT });
    expect(parseUrnV2(`hrn:agent:${FORMER}:coder`)).toMatchObject({ root: ROOT });
    expect(parseUrnInput(`hrn:mem:${FORMER}:dev`).value).toBe(`${ROOT}:dev`);
    expect(parseUrnInput(`${FORMER}:dev`).value).toBe(`${ROOT}:dev`);
    expect(parseUrnV2(`hrn:node:${ROOT}:dev:tasks:go`)).toMatchObject({ root: ROOT });
  });

  it('a link host, a subdomain-like host and a mail address keep the former root', () => {
    for (const text of [`https://${FORMER}/app/u/x`, `api-${FORMER}:dev`, `a@${FORMER}`, `x.${FORMER}`]) {
      expect(inCurrentForm(text), text).toBe(text);
    }
    expect(rewriteFormerRootsInText(`https://${FORMER}/app/u/hrn:node:${FORMER}:dev:x and a@${FORMER}`).text)
      .toBe(`https://${FORMER}/app/u/hrn:node:${ROOT}:dev:x and a@${FORMER}`);
  });
});

describe('#9653 the fixed root rule is gone', () => {
  it('urnScheme.ts exports no current root, and its one map reads the former root as hadronmemory.com', () => {
    expect('CURRENT_ORG_ROOT' in scheme).toBe(false);
    expect([...scheme.FORMER_ORG_ROOTS]).toEqual([[FORMER, ROOT]]);
  });
});
