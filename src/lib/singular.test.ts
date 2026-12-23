import { describe, expect, it } from 'vitest';
import { singular } from './singular';

describe('singular', () => {
  it('handles the common plurals', () => {
    expect(singular('customers')).toBe('customer');
    expect(singular('orders')).toBe('order');
    expect(singular('categories')).toBe('category');
    expect(singular('addresses')).toBe('address');
    expect(singular('boxes')).toBe('box');
    expect(singular('order_items')).toBe('order item');
  });

  it('leaves names that are already singular', () => {
    for (const n of ['address', 'status', 'analysis', 'staff', 'data', 'log']) expect(singular(n)).toBe(n);
  });
});
