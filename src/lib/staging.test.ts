import { describe, expect, it } from 'vitest';
import { ORDER_ROWS, sampleCatalog } from '../api/fixtures';
import type { Relation } from '../api/types';
import {
  addInsert, countChanges, defaultLabel, deleteId, describeChange, dropChange, emptyStaging, insertCell, insertId, keyOf,
  loadedCell, rebaseUpdate, removeInsert, revertCell, rowKeyOf, rowStatus, setInsertCell, stageCell, stageDelete, toChanges, unstageDelete, updateId,
} from './staging';

const orders: Relation = sampleCatalog().relations.find((r) => r.name === 'orders')!;
const STATUS = 2;
const TOTAL = 3;
const NOTE = 5;
const row = (id: string) => ORDER_ROWS.find((r) => r[0] === id)!;
const text = (value: string) => ({ type: 'text' as const, value });

describe('row identity', () => {
  it('uses the primary key', () => {
    expect(rowKeyOf(orders, row('90410'))).toBe('["90410"]');
    expect(keyOf(orders, row('90410'))).toEqual([{ column: 'id', value: '90410' }]);
  });

  it('handles composite keys in key order', () => {
    const rel: Relation = { ...orders, primaryKey: ['status', 'id'] };
    expect(rowKeyOf(rel, row('90410'))).toBe('["shipped","90410"]');
    expect(keyOf(rel, row('90410'))).toEqual([{ column: 'status', value: 'shipped' }, { column: 'id', value: '90410' }]);
  });
});

describe('staging edits', () => {
  it('stages an edit and shows it', () => {
    const s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    const key = rowKeyOf(orders, row('90410'));
    expect(rowStatus(s, key)).toBe('edited');
    expect(loadedCell(s, key, row('90410'), STATUS)).toEqual({ value: 'refunded', edited: true, usesDefault: false });
    expect(loadedCell(s, key, row('90410'), TOTAL)).toEqual({ value: '315.20', edited: false, usesDefault: false });
    expect(countChanges(s)).toEqual({ updates: 1, deletes: 0, inserts: 0, total: 1 });
  });

  it('does not mutate the earlier state', () => {
    const before = emptyStaging();
    const after = stageCell(before, orders, row('90410'), STATUS, text('refunded'));
    expect(before.updates.size).toBe(0);
    expect(after).not.toBe(before);
  });

  it('puts the original back when the edit is undone by hand', () => {
    let s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    s = stageCell(s, orders, row('90410'), STATUS, text('shipped'));
    expect(countChanges(s).total).toBe(0);
  });

  it('treats NULL as a value, distinct from empty text', () => {
    let s = stageCell(emptyStaging(), orders, row('90410'), NOTE, { type: 'null' });
    expect(loadedCell(s, rowKeyOf(orders, row('90410')), row('90410'), NOTE).value).toBeNull();
    expect(countChanges(s).total).toBe(1);
    s = stageCell(emptyStaging(), orders, row('90412'), NOTE, { type: 'null' });
    expect(countChanges(s).total).toBe(0);
    s = stageCell(emptyStaging(), orders, row('90412'), NOTE, text(''));
    expect(countChanges(s).total).toBe(1);
  });

  it('keeps the loaded row as the original through several edits', () => {
    let s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    s = stageCell(s, orders, row('90410'), NOTE, text('Refunded'));
    s = stageCell(s, orders, row('90410'), STATUS, text('cancelled'));
    const update = s.updates.get(rowKeyOf(orders, row('90410')))!;
    expect(update.original).toBe(row('90410'));
    expect([...update.edits.keys()].sort()).toEqual([STATUS, NOTE]);
  });

  it('reverts one cell, and the row when it was the last', () => {
    const key = rowKeyOf(orders, row('90410'));
    let s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    s = stageCell(s, orders, row('90410'), NOTE, text('x'));
    s = revertCell(s, key, STATUS);
    expect(s.updates.get(key)!.edits.size).toBe(1);
    s = revertCell(s, key, NOTE);
    expect(s.updates.size).toBe(0);
    expect(revertCell(s, key, NOTE)).toBe(s);
  });

  it('uses the column default when asked', () => {
    const s = stageCell(emptyStaging(), orders, row('90410'), STATUS, { type: 'default' });
    expect(loadedCell(s, rowKeyOf(orders, row('90410')), row('90410'), STATUS)).toEqual({ value: null, edited: true, usesDefault: true });
  });
});

describe('staging deletes', () => {
  it('marks a row deleted and drops its edits', () => {
    const key = rowKeyOf(orders, row('90407'));
    let s = stageCell(emptyStaging(), orders, row('90407'), NOTE, text('x'));
    s = stageDelete(s, orders, row('90407'));
    expect(rowStatus(s, key)).toBe('deleted');
    expect(s.updates.size).toBe(0);
    expect(toChanges(s, orders)).toHaveLength(1);
  });

  it('ignores edits to a deleted row, and can be undone', () => {
    const key = rowKeyOf(orders, row('90407'));
    let s = stageDelete(emptyStaging(), orders, row('90407'));
    expect(stageCell(s, orders, row('90407'), NOTE, text('x'))).toBe(s);
    s = unstageDelete(s, key);
    expect(countChanges(s).total).toBe(0);
    expect(unstageDelete(s, key)).toBe(s);
  });
});

describe('staging inserts', () => {
  it('adds rows with defaults and fills them in', () => {
    let { staging: s, id } = addInsert(emptyStaging());
    s = setInsertCell(s, id, 1, text('2291'));
    s = setInsertCell(s, id, TOTAL, text('64.00'));
    const ins = s.inserts[0]!;
    expect(insertCell(orders, ins, 1)).toEqual({ value: '2291', edited: true, usesDefault: false });
    expect(insertCell(orders, ins, 0)).toEqual({ value: null, edited: false, usesDefault: true });
    expect(insertCell(orders, ins, STATUS).usesDefault).toBe(true);
    expect(insertCell(orders, ins, NOTE)).toEqual({ value: null, edited: false, usesDefault: false });
    expect(countChanges(s).inserts).toBe(1);
  });

  it('numbers inserts uniquely and removes them', () => {
    let s = emptyStaging();
    const a = addInsert(s);
    const b = addInsert(a.staging);
    expect(a.id).not.toBe(b.id);
    s = removeInsert(b.staging, a.id);
    expect(s.inserts.map((i) => i.id)).toEqual([b.id]);
  });

  it('going back to the default clears the cell', () => {
    const { staging, id } = addInsert(emptyStaging());
    const set = setInsertCell(staging, id, 1, text('1'));
    expect(setInsertCell(set, id, 1, { type: 'default' }).inserts[0]!.values.size).toBe(0);
  });

  it('labels defaults briefly', () => {
    expect(defaultLabel(orders, 4)).toBe('now()');
    expect(defaultLabel(orders, 0)).toBe('default');
    expect(defaultLabel(orders, STATUS)).toBe('pending');
    const rel = { ...orders, columns: orders.columns.map((c, i) => (i === 1 ? { ...c, defaultExpr: "nextval('orders_customer_seq'::regclass)" } : c)) };
    expect(defaultLabel(rel, 1)).toBe('default');
    const label = (expr: string | null) => defaultLabel({ ...orders, columns: [{ ...orders.columns[0]!, defaultExpr: expr }] }, 0);
    expect(label("'it''s'::text")).toBe("it's");
    expect(label('0')).toBe('0');
    expect(label('(-1)::integer')).toBe('-1');
    expect(label('true')).toBe('true');
    expect(label('gen_random_uuid()')).toBe('gen_random_uuid()');
    expect(label('CURRENT_TIMESTAMP')).toBe('current_timestamp');
    expect(label("(now() + '1 day'::interval)")).toBe('default');
    expect(label(null)).toBe('default');
  });
});

describe('turning staged state into a request', () => {
  const staged = () => {
    let s = stageCell(emptyStaging(), orders, row('90410'), NOTE, text('Refund issued'));
    s = stageCell(s, orders, row('90410'), STATUS, text('refunded'));
    s = stageDelete(s, orders, row('90407'));
    const added = addInsert(s);
    s = setInsertCell(added.staging, added.id, 1, text('2291'));
    s = setInsertCell(s, added.id, NOTE, text('Phone order'));
    return { s, insert: added.id };
  };

  it('lists edits, then deletes, then adds, with stable IDs', () => {
    const { s, insert } = staged();
    const changes = toChanges(s, orders);
    expect(changes.map((c) => c.kind)).toEqual(['update', 'delete', 'insert']);
    expect(changes.map((c) => c.id)).toEqual([updateId('["90410"]'), deleteId('["90407"]'), insertId(insert)]);
  });

  it('sends the loaded values as the originals, in column order', () => {
    const { s } = staged();
    const update = toChanges(s, orders)[0]!;
    expect(update).toEqual({
      kind: 'update',
      id: 'u:["90410"]',
      key: [{ column: 'id', value: '90410' }],
      edits: [
        { column: 'status', original: 'shipped', value: text('refunded') },
        { column: 'note', original: 'Arrived damaged', value: text('Refund issued') },
      ],
    });
    const insert = toChanges(s, orders)[2]!;
    expect(insert).toMatchObject({ kind: 'insert', values: [{ column: 'customer_id', value: text('2291') }, { column: 'note', value: text('Phone order') }] });
  });

  it('drops one change by its ID', () => {
    const { s } = staged();
    const ids = toChanges(s, orders).map((c) => c.id);
    let t = dropChange(s, ids[0]!);
    expect(countChanges(t)).toEqual({ updates: 0, deletes: 1, inserts: 1, total: 2 });
    t = dropChange(t, ids[1]!);
    t = dropChange(t, ids[2]!);
    expect(countChanges(t).total).toBe(0);
    expect(dropChange(t, 'x:nope')).toBe(t);
  });

  it('describes each change for the review screen', () => {
    const { s } = staged();
    const [update, del, ins] = toChanges(s, orders).map((c) => describeChange(c, s, orders));
    expect(update).toEqual({ title: 'Edit row 90410', summary: 'status: shipped to refunded, note: Arrived damaged to Refund issued' });
    expect(del!.title).toBe('Delete row 90407');
    expect(del!.summary).toBe('customer_id 1, status pending, total 0.00');
    expect(ins).toEqual({ title: 'Add a row', summary: 'customer_id 2291, note Phone order' });
  });

  it('shortens long summaries', () => {
    let s = emptyStaging();
    for (const c of [1, 2, 3, 4, 5]) s = stageCell(s, orders, ORDER_ROWS[2]!, c, text(`v${c}`));
    const summary = describeChange(toChanges(s, orders)[0]!, s, orders).summary;
    expect(summary).toContain('+2 more');
    expect(summary.split(', ')).toHaveLength(4);
  });
});

describe('resolving a conflict', () => {
  it('rebases an edit onto the row as it is now', () => {
    const key = rowKeyOf(orders, row('90410'));
    let s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    s = stageCell(s, orders, row('90410'), NOTE, text('Refund issued'));
    const now = ['90410', '873', 'cancelled', '315.20', '2026-12-22 21:44:19+07', 'Refund issued'];
    const rebased = rebaseUpdate(s, key, now);
    const update = rebased.updates.get(key)!;
    expect(update.original).toBe(now);
    expect([...update.edits.keys()]).toEqual([STATUS]);
    const [change] = toChanges(rebased, orders);
    expect(change).toMatchObject({ edits: [{ column: 'status', original: 'cancelled', value: text('refunded') }] });
  });

  it('drops the update when nothing is left to change, and ignores unknown rows', () => {
    const key = rowKeyOf(orders, row('90410'));
    const s = stageCell(emptyStaging(), orders, row('90410'), STATUS, text('refunded'));
    const now = ['90410', '873', 'refunded', '315.20', '2026-12-22 21:44:19+07', 'Arrived damaged'];
    expect(rebaseUpdate(s, key, now).updates.size).toBe(0);
    expect(rebaseUpdate(s, '["nope"]', now)).toBe(s);
  });
});
