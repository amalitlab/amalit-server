/**
 * #7902 item 7: direct tests of the helpers #7499 moved into `core/mcp` with their tools, which only tool-level tests
 * reached until now.
 *
 * - `federatedRefResult` (core/mcp/toolError.ts) against `fed`'s `federationRefusalOf`, the judge the composition's run
 *   tools still use for the same answer: the same refusal, or none, for every ref shape.
 * - `federationRefusalResult`: the federated answer for the URN library's federation refusal, and null for any other error.
 * - `mcpValidationReadCtx` (core/mcp/callContext.ts): carries what the recorder's context carries (App key id,
 *   impersonation, the request's session over the connection's).
 * - `scopeNoteLine` (core/mcp/searchScopeNote.ts): one line per scope kind, and the dropped-count suffix.
 * - `EVENT_CODE_REF_RE` / `RETIRED_ACTION_REF_RE` (core/mcp/eventCodeRef.ts): which spellings each takes.
 */
import { describe, expect, it } from 'vitest';
import { parseUrn, UrnParseError } from '../../shared/lib/urn.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { federationRefusalOf } from '../../modules/fed/lib/federationRefusal.js';
import { federatedRefResult, federationRefusalResult, urnRefusalResult } from '../../modules/core/mcp/toolError.js';
import { mcpValidationReadCtx } from '../../modules/core/mcp/callContext.js';
import { scopeNoteLine } from '../../modules/core/mcp/searchScopeNote.js';
import { EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE } from '../../modules/core/mcp/eventCodeRef.js';
import type { SearchScopeResolution } from '../../modules/core/lib/scopes.js';

const REFS: Array<[label: string, ref: string, federated: boolean]> = [
  ['a node URN at an instance', 'hrn:node:acme.example:notes:intro@other.example', true],
  ['an event code URN at an instance', 'hrn:eventcode:acme.example:agent:deploy@other.example', true],
  ['a malformed ref with an @', 'not a urn @ all', false],
  ['a plain node URN', 'hrn:node:acme.example:notes:intro', false],
  ['a plain event code URN', 'hrn:eventcode:acme.example:agent:deploy', false],
  ['a non-URN ref', 'notes:intro', false],
];

describe('#7902 item 7: federatedRefResult answers as fed\'s federationRefusalOf does', () => {
  it.each(REFS)('%s', (_label, ref, federated) => {
    const fed = federationRefusalOf(ref);
    expect(fed !== null).toBe(federated);
    const result = federatedRefResult(ref);
    expect(result).toEqual(fed ? urnRefusalResult(fed) : null);
    if (federated) expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/^\[federation_not_supported\] /) }] });
  });

  // #8164 item 6: parity with `urnRefusalResult` alone cannot notice both drifting together; the text itself is pinned once.
  it('a node URN at an instance: the full literal answer', () => {
    expect(federatedRefResult('hrn:node:acme.example:notes:intro@other.example')).toEqual({
      isError: true,
      content: [{
        type: 'text',
        text: '[federation_not_supported] The URN names an entity on another server ("<urn>@<instance>"). Federation is not supported yet; use a URN of this server, without the "@" suffix.',
      }],
    });
  });
});

describe('#7902 item 7: federationRefusalResult', () => {
  it('answers the URN library\'s federation refusal, and nothing else', () => {
    let federated: unknown;
    try { parseUrn('hrn:node:acme.example:notes:intro@other.example'); } catch (e) { federated = e; }
    expect(federated).toBeInstanceOf(UrnParseError);
    expect(federationRefusalResult(federated)).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^\[federation_not_supported\] /) }] });
    let plain: unknown;
    try { parseUrn('hrn:node:'); } catch (e) { plain = e; }
    expect(plain).toBeInstanceOf(UrnParseError);
    expect(federationRefusalResult(plain)).toBeNull();
    expect(federationRefusalResult(new Error('other'))).toBeNull();
    expect(federationRefusalResult('hrn:node:acme.example:notes:intro@other.example')).toBeNull();
  });
});

describe('#7902 item 7: mcpValidationReadCtx', () => {
  const base = { roles: ['READER'], clientId: 'c' } as unknown as AuthContext;
  it('a user caller: the App key id, impersonation and the connection\'s session', () => {
    const impersonation = { actorUserId: 'admin' } as unknown as AuthContext['impersonation'];
    const ctx = mcpValidationReadCtx({ ...base, userId: 'u', appKeyId: 'k', sessionId: 's1', impersonation, requestSession: { sessionId: 's2', refused: false } } as AuthContext);
    expect(ctx).toMatchObject({ userId: 'u', appKeyId: 'k', sessionId: 's1', impersonation });
  });
  it('a pure App key: the request\'s session over the connection\'s, and its refusal', () => {
    expect(mcpValidationReadCtx({ ...base, appId: 'a', appKeyId: 'k', sessionId: 's1', requestSession: { sessionId: 's2', refused: false } } as AuthContext))
      .toMatchObject({ appKeyId: 'k', sessionId: 's2' });
    expect(mcpValidationReadCtx({ ...base, appId: 'a', appKeyId: 'k', sessionId: 's1', requestSession: { sessionId: undefined, refused: true } } as AuthContext))
      .toMatchObject({ sessionBindingRefused: true });
  });
  it('no App key and no impersonation read as absent, never null', () => {
    const ctx = mcpValidationReadCtx({ ...base, userId: 'u', appKeyId: null, impersonation: null } as unknown as AuthContext);
    expect(ctx.appKeyId).toBeUndefined();
    expect(ctx.impersonation).toBeUndefined();
  });
});

describe('#7902 item 7: scopeNoteLine', () => {
  const r = (over: Partial<SearchScopeResolution>): SearchScopeResolution =>
    ({ kind: 'scope', source: 'call', label: 'Team', ownerUrn: null, memoryIds: [], droppedCount: 0, ...over }) as SearchScopeResolution;
  it.each([
    [r({}), 'scope: scope "Team" (via call).'],
    [r({ ownerUrn: 'hrn:app:acme.example:app' }), 'scope: scope "Team" (owned by hrn:app:acme.example:app) (via call).'],
    [r({ kind: 'app', source: 'active-app', label: 'acme.example:app' }), 'scope: app hrn:app:acme.example:app — its attached memories (via active-app).'],
    [r({ kind: 'global', source: 'active-org', label: 'acme.example' }), 'scope: global — organization hrn:org:acme.example (via active-org).'],
    [r({ kind: 'user-owned', source: 'session', label: '' }), 'scope: your user-owned memories (no organization) (via session).'],
  ])('%o', (resolution, start) => {
    const line = scopeNoteLine(resolution);
    expect(line.startsWith(start)).toBe(true);
    expect(line).toContain('Pass scope: "global" for your whole organization, or a scope id / name.');
    expect(line).not.toContain('[degraded:scope_narrowed]');
  });
  it('names the dropped memories, singular and plural, with the degraded code', () => {
    expect(scopeNoteLine(r({ droppedCount: 1 }))).toMatch(/ — 1 memory in this scope is not readable by you and was dropped\. \[degraded:scope_narrowed\]$/);
    expect(scopeNoteLine(r({ droppedCount: 3 }))).toMatch(/ — 3 memories in this scope are not readable by you and were dropped\. \[degraded:scope_narrowed\]$/);
  });
});

describe('#7902 item 7: the register spellings of a node read', () => {
  it.each([
    ['hrn:eventcode:acme.example:agent:deploy', true, false],
    ['hrn:action:acme.example:agent:deploy', false, true],
    ['hrn:node:acme.example:notes:intro', false, false],
    ['eventcode:acme.example:agent:deploy', false, false],
  ])('%s', (ref, eventCode, retired) => {
    expect(EVENT_CODE_REF_RE.test(ref)).toBe(eventCode);
    expect(RETIRED_ACTION_REF_RE.test(ref)).toBe(retired);
  });
});
