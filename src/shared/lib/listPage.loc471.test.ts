/** #471: the `loc-asc-id-asc` cursor shape. A cursor minted for another shape under this order is refused, as is one without a loc. */
import { describe, expect, it } from 'vitest';
import { listPage, listPageArgs, type ListWindow } from './listPage.js';

const win = (order: ListWindow['order']): ListWindow => ({ take: 1, offset: 0, after: null, scope: 'memoryNodes:m1', order });
const mint = (order: ListWindow['order'], key: { id: string; loc?: string; createdAt?: string }) =>
  listPage([{}, {}], win(order), 2, () => key).nextCursor as string;

describe('loc-asc-id-asc cursor shape (#471)', () => {
  it('accepts a cursor carrying id and loc, and hands them back', () => {
    const w = listPageArgs({ first: 5, after: mint('loc-asc-id-asc', { id: 'a', loc: 'n.01' }) }, 'memoryNodes:m1', 'loc-asc-id-asc', 2000);
    expect(w.after).toEqual({ id: 'a', loc: 'n.01' });
  });
  it.each([
    ['no loc', { id: 'a' }],
    ['an empty loc', { id: 'a', loc: '' }],
    ['a createdAt as well', { id: 'a', loc: 'n.01', createdAt: new Date().toISOString() }],
  ])('refuses a cursor with %s', (_n, key) => {
    expect(() => listPageArgs({ first: 5, after: mint('loc-asc-id-asc', key as never) }, 'memoryNodes:m1', 'loc-asc-id-asc', 2000)).toThrow(/Invalid page cursor/);
  });
  it('refuses a loc on the other orders', () => {
    for (const order of ['id-asc', 'createdAt-desc-id-desc'] as const) {
      const key = order === 'id-asc' ? { id: 'a', loc: 'n.01' } : { id: 'a', loc: 'n.01', createdAt: new Date().toISOString() };
      expect(() => listPageArgs({ first: 5, after: mint(order, key) }, 'memoryNodes:m1', order, 100)).toThrow(/Invalid page cursor/);
    }
  });
});
