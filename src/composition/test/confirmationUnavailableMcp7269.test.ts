/**
 * #7269: no MCP tool performs the five passkey-confirmed acts today, so a tool that later delegates to one of those
 * resolvers gets the refusal through `codedRefusalText`: the code, the fixed message, then `reason: <value>`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codedRefusalText } from '../mcp/server.js';
import { CONFIRMATION_UNAVAILABLE_REASONS, confirmationUnavailable } from '../../modules/auth/lib/actConfirmation/requests.js';

beforeEach(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true'); });
afterEach(() => vi.unstubAllEnvs());

describe('#7269 the MCP form of PASSKEY_CONFIRMATION_UNAVAILABLE', () => {
  it.each(CONFIRMATION_UNAVAILABLE_REASONS)('%s prints the code, the fixed message and `reason: %s`, with no request lines', (reason) => {
    const lines = codedRefusalText(confirmationUnavailable(reason)).split('\n');
    expect(lines[0]).toMatch(/^\[passkey_confirmation_unavailable\] /);
    expect(lines.slice(1)).toEqual([`reason: ${reason}`]);
    expect(lines[0]).not.toContain(reason);
    expect(lines[0]).toBe('[passkey_confirmation_unavailable] This act needs your passkey confirmation, which this kind of caller cannot give.');
  });
});
