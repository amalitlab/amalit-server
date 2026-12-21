/**
 * #7757: the stale-header plugin's own decisions, on documents and contexts built by hand (no server): which mutations it
 * refuses, which it leaves to their own gates, and that a context carrying an App or host key is refused like any other (a
 * skip for keys let a key's write through credited to nobody).
 */
import { describe, expect, it } from 'vitest';
import { parse } from 'graphql';
import { staleSessionHeaderPlugin } from './staleSessionHeaderPlugin.js';

type Hooks = { didResolveOperation: (a: { operation: unknown; document: unknown; contextValue: unknown }) => Promise<void> };
const hooks = async () => (await staleSessionHeaderPlugin.requestDidStart!({} as never)) as unknown as Hooks;
const run = async (source: string, contextValue: Record<string, unknown>) => {
  const document = parse(source);
  const operation = document.definitions[0];
  await (await hooks()).didResolveOperation({ operation, document, contextValue });
};
const refused = { sessionBindingRefused: true };

describe('staleSessionHeaderPlugin', () => {
  it('refuses a write under a refused session header, with SESSION_NOT_BOUND', async () => {
    await expect(run('mutation { createNode(input: {}) { id } }', refused)).rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_BOUND' } });
  });
  it('refuses a mutation that mixes an exempt field with a write', async () => {
    await expect(run('mutation { endSession(id: "x") { id } createNode(input: {}) { id } }', refused)).rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_BOUND' } });
  });
  it('leaves reads, the session-life mutations and the self-refusing doors alone', async () => {
    await run('query { __typename }', refused);
    await run('mutation { endSession(id: "x") { id } }', refused);
    await run('mutation { updateSession(id: "x", branch: "b") { id } }', refused);
    await run('mutation { recordGrantUse(grantRef: "g", values: {}, detail: "d") { grantId } }', refused);
  });
  it('does nothing when the header was not refused', async () => {
    await run('mutation { createNode(input: {}) { id } }', {});
  });
  it('refuses an App or host key\'s write too: under a header that names no session it would be credited to nobody', async () => {
    await expect(run('mutation { startChat(input: {}) { id } }', { ...refused, appKeyId: 'key-1' })).rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_BOUND' } });
    await expect(run('mutation { createNode(input: {}) { id } }', { ...refused, appKeyId: 'key-1' })).rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_BOUND' } });
  });
});
