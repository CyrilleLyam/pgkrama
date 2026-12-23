import type { Cell, CellInput, Change, KeyValue, Relation, Row } from '../api/types';

export interface StagedUpdate {
  rowKey: string;
  key: KeyValue[];
  original: Row;
  edits: Map<number, CellInput>;
}

export interface StagedDelete {
  rowKey: string;
  key: KeyValue[];
  original: Row;
}

export interface StagedInsert {
  id: string;
  values: Map<number, CellInput>;
}

export interface Staging {
  updates: Map<string, StagedUpdate>;
  deletes: Map<string, StagedDelete>;
  inserts: StagedInsert[];
  counter: number;
}

export function emptyStaging(): Staging {
  return { updates: new Map(), deletes: new Map(), inserts: [], counter: 0 };
}

export function pkIndexes(relation: Relation): number[] {
  return relation.primaryKey.map((name) => relation.columns.findIndex((c) => c.name === name));
}

export function rowKeyOf(relation: Relation, row: Row): string {
  return JSON.stringify(pkIndexes(relation).map((i) => row[i] ?? null));
}

export function keyOf(relation: Relation, row: Row): KeyValue[] {
  const indexes = pkIndexes(relation);
  return relation.primaryKey.map((column, k) => ({ column, value: row[indexes[k]!] ?? '' }));
}

export function keyLabel(key: KeyValue[]): string {
  return key.map((k) => k.value).join(' / ');
}

function sameAsOriginal(input: CellInput, original: Cell): boolean {
  if (input.type === 'null') return original === null;
  if (input.type === 'text') return original === input.value;
  return false;
}

export function stageCell(s: Staging, relation: Relation, row: Row, column: number, input: CellInput): Staging {
  const rowKey = rowKeyOf(relation, row);
  if (s.deletes.has(rowKey)) return s;

  const existing = s.updates.get(rowKey);
  const edits = new Map(existing?.edits);
  if (sameAsOriginal(input, row[column] ?? null)) edits.delete(column);
  else edits.set(column, input);

  const updates = new Map(s.updates);
  if (edits.size === 0) updates.delete(rowKey);
  else updates.set(rowKey, { rowKey, key: keyOf(relation, row), original: existing?.original ?? row, edits });
  return { ...s, updates };
}

export function revertCell(s: Staging, rowKey: string, column: number): Staging {
  const existing = s.updates.get(rowKey);
  if (!existing?.edits.has(column)) return s;
  const edits = new Map(existing.edits);
  edits.delete(column);
  const updates = new Map(s.updates);
  if (edits.size === 0) updates.delete(rowKey);
  else updates.set(rowKey, { ...existing, edits });
  return { ...s, updates };
}

export function stageDelete(s: Staging, relation: Relation, row: Row): Staging {
  const rowKey = rowKeyOf(relation, row);
  const deletes = new Map(s.deletes);
  deletes.set(rowKey, { rowKey, key: keyOf(relation, row), original: row });
  const updates = new Map(s.updates);
  updates.delete(rowKey);
  return { ...s, deletes, updates };
}

export function unstageDelete(s: Staging, rowKey: string): Staging {
  if (!s.deletes.has(rowKey)) return s;
  const deletes = new Map(s.deletes);
  deletes.delete(rowKey);
  return { ...s, deletes };
}

export function addInsert(s: Staging): { staging: Staging; id: string } {
  const id = `new-${s.counter + 1}`;
  return { staging: { ...s, counter: s.counter + 1, inserts: [...s.inserts, { id, values: new Map() }] }, id };
}

export function setInsertCell(s: Staging, id: string, column: number, input: CellInput): Staging {
  const inserts = s.inserts.map((ins) => {
    if (ins.id !== id) return ins;
    const values = new Map(ins.values);
    if (input.type === 'default') values.delete(column);
    else values.set(column, input);
    return { ...ins, values };
  });
  return { ...s, inserts };
}

export function removeInsert(s: Staging, id: string): Staging {
  return { ...s, inserts: s.inserts.filter((i) => i.id !== id) };
}

export function rebaseUpdate(s: Staging, rowKey: string, current: Row): Staging {
  const existing = s.updates.get(rowKey);
  if (!existing) return s;
  const edits = new Map(existing.edits);
  for (const [column, input] of existing.edits) {
    const now = current[column] ?? null;
    if ((input.type === 'text' && input.value === now) || (input.type === 'null' && now === null)) edits.delete(column);
  }
  const updates = new Map(s.updates);
  if (edits.size === 0) updates.delete(rowKey);
  else updates.set(rowKey, { ...existing, original: current, edits });
  return { ...s, updates };
}

export const updateId = (rowKey: string): string => `u:${rowKey}`;
export const deleteId = (rowKey: string): string => `d:${rowKey}`;
export const insertId = (id: string): string => `i:${id}`;

export function dropChange(s: Staging, changeId: string): Staging {
  const rest = changeId.slice(2);
  switch (changeId.slice(0, 2)) {
    case 'u:': {
      const updates = new Map(s.updates);
      updates.delete(rest);
      return { ...s, updates };
    }
    case 'd:':
      return unstageDelete(s, rest);
    case 'i:':
      return removeInsert(s, rest);
    default:
      return s;
  }
}

export interface ChangeCounts {
  updates: number;
  deletes: number;
  inserts: number;
  total: number;
}

export function countChanges(s: Staging): ChangeCounts {
  const updates = s.updates.size;
  const deletes = s.deletes.size;
  const inserts = s.inserts.length;
  return { updates, deletes, inserts, total: updates + deletes + inserts };
}

export function toChanges(s: Staging, relation: Relation): Change[] {
  const changes: Change[] = [];
  for (const u of s.updates.values()) {
    const edits = [...u.edits.entries()]
      .sort(([a], [b]) => a - b)
      .map(([column, value]) => ({ column: relation.columns[column]!.name, original: u.original[column] ?? null, value }));
    changes.push({ kind: 'update', id: updateId(u.rowKey), key: u.key, edits });
  }
  for (const d of s.deletes.values()) changes.push({ kind: 'delete', id: deleteId(d.rowKey), key: d.key });
  for (const ins of s.inserts) {
    const values = [...ins.values.entries()]
      .sort(([a], [b]) => a - b)
      .map(([column, value]) => ({ column: relation.columns[column]!.name, value }));
    changes.push({ kind: 'insert', id: insertId(ins.id), values });
  }
  return changes;
}

export type RowStatus = 'edited' | 'deleted' | null;

export function rowStatus(s: Staging, rowKey: string): RowStatus {
  if (s.deletes.has(rowKey)) return 'deleted';
  if (s.updates.has(rowKey)) return 'edited';
  return null;
}

export interface CellView {
  value: Cell;
  edited: boolean;
  usesDefault: boolean;
}

export function loadedCell(s: Staging, rowKey: string, row: Row, column: number): CellView {
  const input = s.updates.get(rowKey)?.edits.get(column);
  if (!input) return { value: row[column] ?? null, edited: false, usesDefault: false };
  if (input.type === 'text') return { value: input.value, edited: true, usesDefault: false };
  if (input.type === 'null') return { value: null, edited: true, usesDefault: false };
  return { value: null, edited: true, usesDefault: true };
}

export function insertCell(relation: Relation, insert: StagedInsert, column: number): CellView {
  const input = insert.values.get(column);
  if (input?.type === 'text') return { value: input.value, edited: true, usesDefault: false };
  if (input?.type === 'null') return { value: null, edited: true, usesDefault: false };
  const col = relation.columns[column]!;
  const hasDefault = col.defaultExpr !== null || col.identity !== null;
  return { value: null, edited: false, usesDefault: hasDefault };
}

export function defaultLabel(relation: Relation, column: number): string {
  const expr = relation.columns[column]?.defaultExpr?.trim();
  if (!expr) return 'default';
  const literal = /^'((?:[^']|'')*)'(?:::[\w". ]+(?:\[\])?)?$/.exec(expr);
  if (literal) return literal[1]!.replace(/''/g, "'");
  const number = /^\(?(-?\d+(?:\.\d+)?)\)?(?:::\w+)?$/.exec(expr);
  if (number) return number[1]!;
  if (/^(true|false)$/i.test(expr)) return expr.toLowerCase();
  if (/^[a-z_][\w.]*\(\)$/i.test(expr) && !/nextval/i.test(expr)) return expr;
  if (/^current_(timestamp|date|time)$/i.test(expr)) return expr.toLowerCase();
  return 'default';
}

function shorten(value: Cell, max = 40): string {
  if (value === null) return 'NULL';
  const flat = value.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function inputText(input: CellInput): string {
  return input.type === 'text' ? shorten(input.value) : input.type === 'null' ? 'NULL' : 'default';
}

export function describeChange(change: Change, s: Staging, relation: Relation): { title: string; summary: string } {
  const name = (i: number) => relation.columns[i]!.name;
  if (change.kind === 'update') {
    const staged = s.updates.get(change.id.slice(2));
    const parts: string[] = [];
    if (staged) {
      for (const [column, input] of [...staged.edits.entries()].sort(([a], [b]) => a - b)) {
        parts.push(`${name(column)}: ${shorten(staged.original[column] ?? null)} to ${inputText(input)}`);
      }
    }
    const shown = parts.slice(0, 3);
    if (parts.length > 3) shown.push(`+${parts.length - 3} more`);
    return { title: `Edit row ${keyLabel(change.key)}`, summary: shown.join(', ') };
  }
  if (change.kind === 'delete') {
    const staged = s.deletes.get(change.id.slice(2));
    const summary = staged
      ? staged.original
          .map((v, i) => ({ v, i }))
          .filter(({ v, i }) => v !== null && !relation.columns[i]!.isPrimaryKey)
          .slice(0, 3)
          .map(({ v, i }) => `${name(i)} ${shorten(v, 24)}`)
          .join(', ')
      : '';
    return { title: `Delete row ${keyLabel(change.key)}`, summary };
  }
  const insert = s.inserts.find((i) => insertId(i.id) === change.id);
  const summary = insert
    ? [...insert.values.entries()]
        .sort(([a], [b]) => a - b)
        .slice(0, 3)
        .map(([column, input]) => `${name(column)} ${inputText(input)}`)
        .join(', ')
    : '';
  return { title: 'Add a row', summary };
}
