/**
 * #7549: the text of `MissingGrantError` for every licence answer, with no database. Only `SUBSCRIBABLE` advises
 * subscribing and only the two inactive answers say "inactive"; every other answer gives the bare refusal. So does a
 * value outside `OrgAgentLicense`, which tsc rules out and the runtime still answers as the same refusal.
 */
import { describe, expect, it } from 'vitest';
import { MissingGrantError } from './publishAgentImport.js';
import type { OrgAgentLicense } from '../../lib/auth/orgAgentInstallLicense.js';

const BASE = "You don't have an active license to bundle Agent agent-1 from Org org-1.";
const SUBSCRIBE = `${BASE} Subscribe to it first.`;
const INACTIVE = `${BASE} The organization's grant to it is inactive and is not reactivated.`;

// A `Record` over the type, so a new answer fails tsc here until its text is stated.
const TEXT: Record<OrgAgentLicense, string> = {
  SUBSCRIBABLE: SUBSCRIBE,
  SAME_ORG_INACTIVE: INACTIVE,
  FOREIGN_INACTIVE: INACTIVE,
  CONCEALED: BASE,
  GONE: BASE,
  LICENSED: BASE,
  SAME_ORG_PROVISIONABLE: BASE,
};

describe('#7549: MissingGrantError text', () => {
  it.each(Object.entries(TEXT) as [OrgAgentLicense, string][])('%s', (license, message) => {
    expect(new MissingGrantError('org-1', 'agent-1', license).message).toBe(message);
  });

  it('a value outside the type gives the bare text, still as a MissingGrantError', () => {
    const refusal = new MissingGrantError('org-1', 'agent-1', 'NOT_AN_ANSWER' as OrgAgentLicense);
    expect(refusal.name).toBe('MissingGrantError');
    expect(refusal.message).toBe(BASE);
  });
});
