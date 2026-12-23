import { useEffect, useState } from 'react';
import type { CatalogColumn, CellInput, Relation } from '../api/types';
import { isReadOnlyColumn, isWritableOnInsert, whyReadOnly } from '../lib/editable';
import { singular } from '../lib/singular';
import { type StagedInsert, insertCell, keyLabel, keyOf, loadedCell, rowKeyOf, rowStatus } from '../lib/staging';
import { type TableTab, useApp } from '../state/store';

interface FieldProps {
  relation: Relation;
  column: CatalogColumn;
  value: string | null;
  usesDefault: boolean;
  original: string | null | undefined;
  edited: boolean;
  editable: boolean;
  onSet(input: CellInput): void;
  onRevert?(): void;
}

const LONG_TYPES = new Set(['text', 'json', 'jsonb', 'xml']);

function Field({ relation, column, value, usesDefault, original, edited, editable, onSet, onRevert }: FieldProps) {
  const openTable = useApp((s) => s.openTable);
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);

  const label = column.isPrimaryKey ? `${column.name}, primary key` : column.name;
  const id = `field-${column.name}`;
  const readOnly = !editable || isReadOnlyColumn(column);
  const commit = () => {
    if (readOnly) return;
    if (draft !== (value ?? '') || (value === null && draft !== '')) onSet({ type: 'text', value: draft });
  };
  const options = column.typeKind === 'enum' ? column.enumLabels : column.typeName === 'bool' ? ['true', 'false'] : null;
  const fk = relation.foreignKeys.find((k) => k.columns.length === 1 && k.columns[0] === column.name);

  return (
    <div className={`field${edited ? ' edited' : ''}`}>
      <div className="label-row">
        <label htmlFor={id} title={readOnly && editable ? whyReadOnly(column) : column.typeName}>
          {label}
        </label>
        {!readOnly && !column.notNull && (
          <button className="link set-null" onClick={() => onSet({ type: 'null' })}>
            Set NULL
          </button>
        )}
      </div>
      {options ? (
        <select
          id={id}
          className="field-input"
          disabled={readOnly}
          value={value ?? (usesDefault ? '\u0001' : '\u0000')}
          onChange={(e) => onSet(e.target.value === '\u0000' ? { type: 'null' } : e.target.value === '\u0001' ? { type: 'default' } : { type: 'text', value: e.target.value })}
        >
          {value !== null && !options.includes(value) && <option value={value}>{value}</option>}
          {value === null && !usesDefault && <option value={'\u0000'}>NULL</option>}
          {usesDefault && <option value={'\u0001'}>default</option>}
          {options.map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
          {value !== null && !column.notNull && <option value={'\u0000'}>NULL</option>}
        </select>
      ) : LONG_TYPES.has(column.typeName) ? (
        <textarea
          id={id}
          className="field-input"
          rows={4}
          readOnly={readOnly}
          style={{ resize: 'vertical' }}
          placeholder={value === null ? (usesDefault ? 'default' : 'NULL') : undefined}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
        />
      ) : (
        <input
          id={id}
          className="field-input"
          readOnly={readOnly}
          placeholder={value === null ? (usesDefault ? 'default' : 'NULL') : undefined}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      )}
      {edited && original !== undefined && (
        <div className="was">
          <span>
            Was <code>{original === null ? 'NULL' : original}</code>
          </span>
          {onRevert && (
            <button className="link" onClick={onRevert}>
              Revert
            </button>
          )}
        </div>
      )}
      {fk && value !== null && (
        <button
          className="link"
          style={{ alignSelf: 'flex-start', fontSize: 12 }}
          onClick={() => openTable(fk.refSchema, fk.refTable, [{ column: fk.refColumns[0]!, op: 'eq', value }])}
        >
          Open {singular(fk.refTable)} {value}
        </button>
      )}
    </div>
  );
}

interface DetailsPanelProps {
  tab: TableTab;
  relation: Relation;
  canEdit: boolean;
  loadedIndex: number | null;
  insert: StagedInsert | undefined;
}

export function DetailsPanel({ tab, relation, canEdit, loadedIndex, insert }: DetailsPanelProps) {
  const store = useApp.getState();
  const toggleDetails = useApp((s) => s.toggleDetails);
  const row = loadedIndex !== null ? tab.results.shown?.store.rows[loadedIndex] : undefined;

  if (!row && !insert) {
    return (
      <aside className="details" aria-label="Selected row">
        <div className="head">
          <h1>{tab.table}</h1>
          <button className="link" onClick={toggleDetails}>Hide</button>
        </div>
        <p className="muted">Select a row to see all of its columns here. Space shows and hides this panel.</p>
      </aside>
    );
  }

  const key = row ? rowKeyOf(relation, row) : '';
  const status = row ? rowStatus(tab.staging, key) : null;
  const title = row ? `${tab.table} ${keyLabel(keyOf(relation, row))}` : `New row in ${tab.table}`;

  return (
    <aside className="details" aria-label="Selected row">
      <div className="head">
        <h1>{title}</h1>
        <span>Space to hide</span>
      </div>
      {status === 'deleted' && (
        <div className="note">
          This row will be deleted.{' '}
          <button className="link" onClick={() => store.toggleDeleteLoadedRow(tab.id, loadedIndex!)}>
            Undo
          </button>
        </div>
      )}
      {relation.columns.map((column, index) => {
        if (row) {
          const view = loadedCell(tab.staging, key, row, index);
          return (
            <Field
              key={column.name}
              relation={relation}
              column={column}
              value={view.value}
              usesDefault={view.usesDefault}
              original={row[index] ?? null}
              edited={view.edited}
              editable={canEdit && status !== 'deleted'}
              onSet={(input) => store.stageLoadedCell(tab.id, loadedIndex!, index, input)}
              onRevert={() => store.revertLoadedCell(tab.id, loadedIndex!, index)}
            />
          );
        }
        const view = insertCell(relation, insert!, index);
        return (
          <Field
            key={column.name}
            relation={relation}
            column={column}
            value={view.value}
            usesDefault={view.usesDefault}
            original={undefined}
            edited={view.edited}
            editable={canEdit && isWritableOnInsert(column)}
            onSet={(input) => store.stageInsertedCell(tab.id, insert!.id, index, input)}
          />
        );
      })}
    </aside>
  );
}
