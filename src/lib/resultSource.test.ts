import { describe, expect, it } from 'vitest';
import { column, sampleCatalog, table } from '../api/fixtures';
import type { ColumnInfo } from '../api/types';
import { fromRelationRow, resolveSource, toRelationRow } from './resultSource';

const catalog = sampleCatalog();
const orders = catalog.relations.find((r) => r.name === 'orders')!;

function info(rel: typeof orders, names: string[]): ColumnInfo[] {
  return names.map((n) => {
    const c = rel.columns.find((x) => x.name === n)!;
    return { name: n, typeName: c.typeName, typeOid: 0, tableOid: rel.oid, columnId: c.num };
  });
}

describe('resolveSource', () => {
  it('accepts a subset of one table that includes the primary key', () => {
    const outcome = resolveSource(info(orders, ['status', 'id']), catalog, false);
    expect(outcome.reason).toBeNull();
    expect(outcome.source!.map).toEqual([orders.columns.findIndex((c) => c.name === 'status'), orders.columns.findIndex((c) => c.name === 'id')]);
  });

  it('follows the column number, not the alias', () => {
    const cols = info(orders, ['id', 'status']).map((c, i) => (i === 1 ? { ...c, name: 'renamed' } : c));
    const outcome = resolveSource(cols, catalog, false);
    expect(outcome.source!.map[1]).toBe(orders.columns.findIndex((c) => c.name === 'status'));
  });

  it('refuses when the primary key is missing', () => {
    const outcome = resolveSource(info(orders, ['status']), catalog, false);
    expect(outcome.source).toBeNull();
    expect(outcome.reason).toMatch(/primary key \(id\)/);
  });

  it('refuses computed results and joins', () => {
    const computed: ColumnInfo[] = [{ name: 'n', typeName: 'int8', typeOid: 20, tableOid: 0, columnId: 0 }];
    expect(resolveSource(computed, catalog, false).reason).toMatch(/computed/);
    const other = catalog.relations.find((r) => r.name === 'customers')!;
    const joined = [...info(orders, ['id']), ...info(other, ['id'])];
    expect(resolveSource(joined, catalog, false).reason).toMatch(/several tables/);
  });

  it('refuses views, keyless tables and read-only connections', () => {
    expect(resolveSource(info(orders, ['id']), catalog, true).reason).toMatch(/read-only/);
    const keyless = table('public', 'loose', [column('a', 'text')]);
    keyless.columns.forEach((c, i) => (c.num = i + 1));
    const cat = { ...catalog, relations: [...catalog.relations, keyless] };
    expect(resolveSource(info(keyless, ['a']), cat, false).reason).toMatch(/no primary key/);
  });

  it('maps a result row to a full table row and back', () => {
    const source = resolveSource(info(orders, ['status', 'id']), catalog, false).source!;
    const full = toRelationRow(source, ['paid', '7']);
    expect(full[orders.columns.findIndex((c) => c.name === 'id')]).toBe('7');
    expect(full.filter((v) => v === null).length).toBe(orders.columns.length - 2);
    const saved = [...full];
    saved[orders.columns.findIndex((c) => c.name === 'status')] = 'shipped';
    expect(fromRelationRow(source, ['paid', '7'], saved)).toEqual(['shipped', '7']);
  });
});
