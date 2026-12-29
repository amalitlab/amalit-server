/** #9395: the shared MCP list-page helper (#9340): the cap of 200 on a list over 200, and the singular for a total of 1. */
import { describe, expect, it } from 'vitest';
import { cutLineOf, pageOfList, pastEndLine } from '../lib/mcpListPage.js';

describe('pageOfList cap (#9395)', () => {
  const rows = Array.from({ length: 201 }, (_, i) => i);

  it('shows at most 200 rows of 201 however large a limit is asked', () => {
    const page = pageOfList(rows, 5000, 0);
    expect(page.rows).toHaveLength(200);
    expect(page.limit).toBe(200);
    expect(page.total).toBe(201);
    expect(cutLineOf(page)).toContain('[cut] Showing entries 1-200 of 201 (limit 200); send offset: 200');
  });

  it('shows the 201st row on the next page', () => {
    const page = pageOfList(rows, 5000, 200);
    expect(page.rows).toEqual([200]);
    expect(cutLineOf(page)).toContain('[end] Showing entries 201-201 of 201');
  });
});

describe('pastEndLine noun (#9395)', () => {
  it('names the singular for a total of 1, not "1 apps"', () => {
    const page = pageOfList([1], 20, 5);
    expect(pastEndLine(page, 'apps')).toBe('offset 5 is past the end of this list (1 entry); send an offset below 1.');
  });

  it('keeps the plural noun for other totals', () => {
    const page = pageOfList([1, 2], 20, 5);
    expect(pastEndLine(page, 'apps')).toContain('(2 apps)');
  });
});
