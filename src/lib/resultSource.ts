import type { Catalog, ColumnInfo, Relation, Row } from '../api/types';
import { whyNotEditable } from './editable';

export interface ResultSource {
  relation: Relation;
  map: number[];
}

export type SourceOutcome = { source: ResultSource; reason: null } | { source: null; reason: string };

export function resolveSource(columns: ColumnInfo[], catalog: Catalog | undefined, readOnlyConnection: boolean): SourceOutcome {
  const fail = (reason: string): SourceOutcome => ({ source: null, reason });
  if (!catalog || columns.length === 0) return fail('Query results are read-only.');

  const origins = new Set(columns.map((c) => c.tableOid).filter((oid) => oid !== 0));
  if (origins.size === 0) return fail('This result is computed, so it is not tied to a table row. Select columns from a table to edit them.');
  if (origins.size > 1) return fail('This result combines several tables, so it cannot be edited. Open a table to edit its rows.');

  const [oid] = [...origins];
  const relation = catalog.relations.find((r) => r.oid === oid);
  if (!relation) return fail('The table behind this result is not in the schema list. Refresh the schema to edit it.');

  const blocked = whyNotEditable(relation, readOnlyConnection);
  if (blocked) return fail(blocked);

  const used = new Set<number>();
  const map = columns.map((c) => {
    if (c.tableOid !== oid) return -1;
    const index = relation.columns.findIndex((rc) => rc.num === c.columnId);
    if (index < 0 || used.has(index)) return -1;
    used.add(index);
    return index;
  });

  const missing = relation.primaryKey.filter((name) => !used.has(relation.columns.findIndex((c) => c.name === name)));
  if (missing.length > 0) {
    return fail(`Include the primary key (${missing.join(', ')}) in the SELECT to edit these rows. ${relation.schema}.${relation.name} needs it to find each row.`);
  }
  return { source: { relation, map }, reason: null };
}

export function toRelationRow(source: ResultSource, row: Row): Row {
  const full: Row = source.relation.columns.map(() => null);
  source.map.forEach((target, i) => {
    if (target >= 0) full[target] = row[i] ?? null;
  });
  return full;
}

export function fromRelationRow(source: ResultSource, current: Row, relationRow: Row): Row {
  return current.map((cell, i) => {
    const target = source.map[i] ?? -1;
    return target >= 0 ? (relationRow[target] ?? null) : cell;
  });
}
