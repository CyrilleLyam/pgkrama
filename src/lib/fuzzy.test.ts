import { describe, expect, it } from 'vitest';
import { fuzzyFilter, fuzzyScore } from './fuzzy';

describe('fuzzy', () => {
  it('matches subsequences, case-insensitively', () => {
    expect(fuzzyScore('ord', 'orders')).not.toBeNull();
    expect(fuzzyScore('ODR', 'orders')).not.toBeNull();
    expect(fuzzyScore('xyz', 'orders')).toBeNull();
    expect(fuzzyScore('sred', 'orders')).toBeNull();
    expect(fuzzyScore('', 'anything')).toBe(0);
  });

  it('prefers prefixes, word starts and runs', () => {
    const rank = (q: string, items: string[]) => fuzzyFilter(items, q, (s) => s);
    expect(rank('ord', ['reorder_log', 'orders', 'order_items'])[0]).toBe('orders');
    expect(rank('oi', ['orders_index', 'order_items'])[0]).toBe('order_items');
    expect(rank('top', ['Stop words.sql', 'Top customers.sql'])[0]).toBe('Top customers.sql');
  });

  it('keeps the original order without a query and honours the limit', () => {
    expect(fuzzyFilter(['b', 'a', 'c'], '', (s) => s)).toEqual(['b', 'a', 'c']);
    expect(fuzzyFilter(['a1', 'a2', 'a3'], 'a', (s) => s, 2)).toHaveLength(2);
  });

  it('is fast on a thousand tables', () => {
    const names = Array.from({ length: 1000 }, (_, i) => `table_${i}_name`);
    const started = performance.now();
    for (let i = 0; i < 20; i++) fuzzyFilter(names, 'tbl9', (s) => s);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
