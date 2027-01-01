import { describe, expect, it } from 'vitest';
import { triggerDetachedNoticeEmail } from './email.js';

// hadron-internal#267: the owner notice of a detach. Tenant input (organization name, trigger labels, entry URNs) is escaped.
describe('triggerDetachedNoticeEmail', () => {
  const entries = [
    { kind: 'schedule' as const, label: '<img src=x onerror=alert(1)>', entryNodeUrn: 'urn:node:acme:specs:flows:daily' },
    { kind: 'poll' as const, label: 'https://example.test/watch', entryNodeUrn: 'urn:node:acme:specs:flows:poll' },
  ];

  it('escapes every tenant-supplied string and keeps a newline out of the subject', () => {
    const { subject, html } = triggerDetachedNoticeEmail({ organizationName: 'Acme <b>&\nInc', entries });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('Acme &lt;b&gt;&amp;\nInc');
  });

  it('lists each trigger with its own entry address, and says how many were switched off', () => {
    const { html } = triggerDetachedNoticeEmail({ organizationName: 'Acme', entries });
    expect(html).toContain('2 triggers');
    expect(html).toContain('<code>urn:node:acme:specs:flows:daily</code>');
    expect(html).toContain('Web poll');
    expect(triggerDetachedNoticeEmail({ organizationName: 'Acme', entries: entries.slice(0, 1) }).html).toContain('A trigger');
  });
});
