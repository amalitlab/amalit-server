/**
 * #9118 item 1 (follow-up to #9071, #9093): the hand-built contexts of `amalit_create_resume_claim` and `amalit_resume_session`
 * spread `mcpDelegatedPrincipal(auth)`, and name `workerCredential` after it (tsc reads the second as overwritten without the
 * first: TS2783). Both tools are registered through `offTeamTool` (#3082), so no call reaches them and the context cannot be
 * observed through an answer; what can be pinned is the handler's source. `amalit_create_memory`, which is reachable, has its
 * call-level pin in `composition/test/createMemoryImpersonation9118.test.ts`.
 *
 * Each row names the tool whose handler is read, so a spread that moves into a helper, or a handler that is renamed, fails here
 * and is pinned again where it went. When a tool is switched back on, add its call-level pin and drop its row.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('./resumeAndCastTools.ts', import.meta.url), 'utf8');

/** The `mcpCtx` literal of the handler registered under `tool`: from its `const mcpCtx` to the `satisfies Context` that closes it. */
function contextOf(tool: string): string {
  const at = SOURCE.indexOf(`'${tool}'`);
  expect(at, `${tool} is registered in resumeAndCastTools.ts`).toBeGreaterThan(-1);
  const start = SOURCE.indexOf('const mcpCtx: Context = {', at);
  const end = SOURCE.indexOf('} satisfies Context;', start);
  expect(start, `${tool} builds an mcpCtx`).toBeGreaterThan(-1);
  expect(end, `${tool}'s mcpCtx ends in satisfies Context`).toBeGreaterThan(start);
  // The next tool's registration must not sit inside this slice: the literal belongs to this handler.
  expect(SOURCE.slice(at + 1, start)).not.toMatch(/\n  off\(\n    'amalit_/);
  return SOURCE.slice(start, end);
}

describe.each(['amalit_create_resume_claim', 'amalit_resume_session'])('#9118: the context of %s', (tool) => {
  const ctx = () => contextOf(tool);

  it('spreads the delegated principal', () => {
    expect(ctx()).toMatch(/^\s*\.\.\.mcpDelegatedPrincipal\(auth\),$/m);
  });

  it('names the worker credential after the spread', () => {
    const body = ctx();
    expect(body.indexOf('workerCredential: auth.workerCredential')).toBeGreaterThan(body.indexOf('...mcpDelegatedPrincipal(auth)'));
  });

  it('spreads it after the session fields and the explicit principal fields, so the projected principal wins', () => {
    const body = ctx();
    const spread = body.indexOf('...mcpDelegatedPrincipal(auth)');
    for (const earlier of ['...mcpContextSessionFields(auth)', 'impersonation: auth.impersonation']) {
      expect(body.indexOf(earlier), earlier).toBeGreaterThan(-1);
      expect(body.indexOf(earlier), earlier).toBeLessThan(spread);
    }
  });
});
