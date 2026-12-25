/**
 * #8265 — `renderTemplate` writes a value's braces as they are. The served pages cannot show this for a redirect
 * address, which arrives percent-encoded, so it is pinned on the renderer itself.
 */
import { describe, it, expect } from 'vitest';
import { CODE_PAGE_TEMPLATE, CODE_PAGE_WORDS_ADDRESS } from './code-page.template.js';
import { renderTemplate } from './oauth.js';

describe('#8265 renderTemplate and raw braces in a value', () => {
  it('substitutes once: a value naming another placeholder stays as written, whichever key comes first', () => {
    expect(renderTemplate('[{{a}}|{{b}}|{{c}}]', { a: '{{b}}{{c}}', b: '{{a}}', c: 'x' })).toBe('[{{b}}{{c}}|{{a}}|x]');
  });

  it('on the code page, braces in the shown value and the client name pull in neither the nonce nor each other', () => {
    const page = renderTemplate(CODE_PAGE_TEMPLATE, {
      ...CODE_PAGE_WORDS_ADDRESS, code: '{{nonce}}{{clientName}}', nonce: 'N0NCE', clientName: '{{code}}',
    });
    expect(page).toContain('>{{nonce}}{{clientName}}</textarea>');
    expect(page).toContain('<strong>{{code}}</strong>');
    expect(page.match(/N0NCE/g)).toHaveLength(1);
  });
});
