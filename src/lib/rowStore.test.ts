import { describe, expect, it, vi } from 'vitest';
import { RowStore } from './rowStore';

describe('RowStore', () => {
  it('appends batches in order without copying', () => {
    const store = new RowStore();
    const rows = store.rows;
    store.append([['1'], ['2']]);
    store.append([['3']]);
    expect(store.rows).toBe(rows);
    expect(store.rows.map((r) => r[0])).toEqual(['1', '2', '3']);
    expect(store.length).toBe(3);
  });

  it('tells listeners once per frame, however many batches arrive', async () => {
    const store = new RowStore();
    const listener = vi.fn();
    store.subscribe(listener);
    for (let i = 0; i < 100; i++) store.append([[String(i)]]);
    expect(listener).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getVersion()).toBe(100);
  });

  it('can be flushed at once, and unsubscribed', () => {
    const store = new RowStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.append([['x']]);
    store.flush();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    store.append([['y']]);
    store.flush();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('replaces, inserts and removes rows', () => {
    const store = new RowStore();
    store.append([['a'], ['b'], ['c']]);
    store.replaceAt(1, ['B']);
    store.insertAt(0, ['z']);
    store.removeAt(3);
    expect(store.rows.map((r) => r[0])).toEqual(['z', 'a', 'B']);
    store.replaceAt(99, ['nope']);
    store.removeAt(-1);
    expect(store.length).toBe(3);
    expect(store.indexWhere((r) => r[0] === 'B')).toBe(2);
    store.clear();
    expect(store.length).toBe(0);
  });

  it('holds a million rows without trouble', () => {
    const store = new RowStore();
    const started = performance.now();
    for (let i = 0; i < 4000; i++) {
      store.append(Array.from({ length: 250 }, (_, j) => [String(i * 250 + j), 'x']));
    }
    expect(store.length).toBe(1_000_000);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
