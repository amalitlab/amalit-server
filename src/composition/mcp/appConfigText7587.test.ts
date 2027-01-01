/**
 * #7587: the MCP texts that point an agent at a project's Amalit config name both folders, `.amalit/` first, and
 * `.hadron/` as the one still read. server.ts has to use them, not a copy of the old path.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIST_APPS_DESCRIPTION, NO_ACTIVE_APP_HINT } from './appConfigText.js';

const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
// #46 slice 1: amalit_list_apps moved out of server.ts into selectionTools.ts; both files are scanned.
const selection = readFileSync(new URL('./selectionTools.ts', import.meta.url), 'utf8');

describe('#7587 the per-repo config folder in the MCP texts', () => {
  it.each([['the no-active-App advice', NO_ACTIVE_APP_HINT], ['the amalit_list_apps description', LIST_APPS_DESCRIPTION]])(
    '%s names .amalit/config.json first and .hadron/config.json after it',
    (_name, text) => {
      expect(text).toContain('.amalit/config.json');
      expect(text).toContain('.hadron/config.json');
      expect(text.indexOf('.amalit/config.json')).toBeLessThan(text.indexOf('.hadron/config.json'));
    },
  );

  it('server.ts serves those two texts and carries no config path of its own', () => {
    expect(server).not.toMatch(/\.(hadron|amalit)\/config\.json/);
    expect(selection).not.toMatch(/\.(hadron|amalit)\/config\.json/);
    expect(server).toMatch(/\$\{NO_ACTIVE_APP_HINT\}/);
    expect(selection).toMatch(/'amalit_list_apps',\s*LIST_APPS_DESCRIPTION,/);
  });
});
