import type { CatalogColumn, Relation } from '../api/types';

export function isReadOnlyColumn(column: CatalogColumn): boolean {
  return column.isPrimaryKey || column.generated || column.identity === 'always';
}

export function whyReadOnly(column: CatalogColumn): string {
  if (column.isPrimaryKey) return `${column.name} is part of the primary key. Editing key columns is not supported yet.`;
  if (column.generated) return `${column.name} is computed by the database.`;
  return `${column.name} is always assigned by the database.`;
}

export function whyNotEditable(relation: Relation, readOnlyConnection: boolean): string | null {
  if (readOnlyConnection) return 'This connection is read-only. Turn that off in the connection settings to edit rows.';
  if (relation.kind === 'view' || relation.kind === 'materializedView') return 'Views are read-only. Open a table to edit its rows.';
  if (relation.kind === 'foreign') return 'Foreign tables are read-only.';
  if (relation.primaryKey.length === 0) return 'This table has no primary key, so its rows cannot be told apart safely. It is read-only.';
  return null;
}

export function isWritableOnInsert(column: CatalogColumn): boolean {
  return !column.generated && column.identity !== 'always';
}
