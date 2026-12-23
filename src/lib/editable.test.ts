import { describe, expect, it } from 'vitest';
import { column, sampleCatalog, table } from '../api/fixtures';
import { isReadOnlyColumn, isWritableOnInsert, whyNotEditable, whyReadOnly } from './editable';

const catalog = sampleCatalog();
const rel = (name: string) => catalog.relations.find((r) => r.name === name)!;

describe('what can be edited', () => {
  it('locks key, computed and always-assigned columns', () => {
    const orders = rel('orders');
    expect(isReadOnlyColumn(orders.columns[0]!)).toBe(true);
    expect(isReadOnlyColumn(orders.columns[2]!)).toBe(false);
    const computed = column('total_cents', 'int4', { generated: true });
    const always = column('seq', 'int8', { identity: 'always' });
    expect(isReadOnlyColumn(computed)).toBe(true);
    expect(isReadOnlyColumn(always)).toBe(true);
    expect(whyReadOnly(orders.columns[0]!)).toMatch(/primary key/);
    expect(whyReadOnly(computed)).toMatch(/computed/);
    expect(whyReadOnly(always)).toMatch(/always assigned/);
  });

  it('lets a new row set a key column, but not a computed or always-assigned one', () => {
    expect(isWritableOnInsert(rel('orders').columns[0]!)).toBe(true);
    expect(isWritableOnInsert(column('c', 'int4', { generated: true }))).toBe(false);
    expect(isWritableOnInsert(column('s', 'int8', { identity: 'always' }))).toBe(false);
  });

  it('explains why a relation is read-only', () => {
    expect(whyNotEditable(rel('orders'), false)).toBeNull();
    expect(whyNotEditable(rel('orders'), true)).toMatch(/read-only/);
    expect(whyNotEditable(rel('daily_sales'), false)).toMatch(/Views are read-only/);
    expect(whyNotEditable(table('public', 'loose', [column('a', 'int4')]), false)).toMatch(/no primary key/);
    expect(whyNotEditable(table('public', 'remote', [column('id', 'int4')], { kind: 'foreign' }), false)).toMatch(/Foreign tables/);
  });
});
