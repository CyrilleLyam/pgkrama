import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import type { CatalogColumn, CellInput, Filter, FilterOp, Relation } from '../api/types';
import { toTsv } from '../lib/csv';
import { isReadOnlyColumn, isWritableOnInsert, whyNotEditable, whyReadOnly } from '../lib/editable';
import { formatCount, formatDuration, isNumericType } from '../lib/format';
import { useResultSet } from '../lib/results';
import { RowStore, useRowStore } from '../lib/rowStore';
import { countChanges, defaultLabel, insertCell, loadedCell, rowKeyOf, rowStatus } from '../lib/staging';
import { type TableTab, relationOf, useApp } from '../state/store';
import { DetailsPanel } from './DetailsPanel';
import { type CopyScope, Grid, type GridColumn, type RowModel, fitColumns } from './Grid';
import { ErrorBanner } from './QueryView';

const emptyStore = new RowStore();

interface CellEditorProps {
  column: CatalogColumn;
  initial: string | null;
  typed?: string;
  onCommit(input: CellInput, move?: 'right' | 'down'): void;
  onCancel(): void;
}

function CellEditor({ column, initial, typed, onCommit, onCancel }: CellEditorProps) {
  const options = column.typeKind === 'enum' && column.enumLabels ? column.enumLabels : column.typeName === 'bool' ? ['true', 'false'] : null;
  const seeded = options === null ? typed : undefined;
  const [value, setValue] = useState(seeded ?? initial ?? '');
  const done = useRef(false);
  const input = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    if (seeded === undefined) el.select?.();
    else el.setSelectionRange?.(seeded.length, seeded.length);
  }, []);

  const finish = (result: CellInput | null, move?: 'right' | 'down') => {
    if (done.current) return;
    done.current = true;
    if (result) onCommit(result, move);
    else onCancel();
  };

  if (options) {
    const labels = !column.notNull ? [...options, null] : options;
    return (
      <select
        ref={input}
        className="cell-editor"
        aria-label={column.name}
        value={value}
        onChange={(e) => finish(e.target.value === '\u0000' ? { type: 'null' } : { type: 'text', value: e.target.value })}
        onBlur={() => finish(null)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') finish(null);
        }}
      >
        {initial !== null && !options.includes(initial) && <option value={initial}>{initial}</option>}
        {initial === null && <option value="" disabled>NULL</option>}
        {labels.map((l) => (l === null ? <option key="null" value={'\u0000'}>NULL</option> : <option key={l} value={l}>{l}</option>))}
      </select>
    );
  }

  return (
    <input
      ref={input}
      className="cell-editor"
      aria-label={column.name}
      placeholder={initial === null ? 'NULL' : undefined}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish({ type: 'text', value })}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish({ type: 'text', value }, 'down');
        else if (e.key === 'Tab') {
          e.preventDefault();
          finish({ type: 'text', value }, 'right');
        } else if (e.key === 'Escape') finish(null);
        else if ((e.metaKey || e.ctrlKey) && e.key === 'Backspace') {
          e.preventDefault();
          finish({ type: 'null' });
        }
      }}
    />
  );
}

type Category = 'text' | 'number' | 'time';

function categoryOf(column: CatalogColumn): Category {
  if (isNumericType(column.typeName)) return 'number';
  if (/^(date|time|timetz|timestamp|timestamptz|interval)$/.test(column.typeName)) return 'time';
  return 'text';
}

const OPS: Record<Category, [FilterOp, string][]> = {
  text: [['eq', 'is'], ['ne', 'is not'], ['contains', 'contains'], ['startsWith', 'starts with'], ['isNull', 'is NULL'], ['notNull', 'is not NULL']],
  number: [['eq', '='], ['ne', '≠'], ['lt', '<'], ['le', '≤'], ['gt', '>'], ['ge', '≥'], ['isNull', 'is NULL'], ['notNull', 'is not NULL']],
  time: [['eq', 'is'], ['ne', 'is not'], ['lt', 'is before'], ['le', 'is on or before'], ['gt', 'is after'], ['ge', 'is on or after'], ['isNull', 'is NULL'], ['notNull', 'is not NULL']],
};

function blankFilter(relation: Relation): Filter {
  const first = relation.columns.find((c) => categoryOf(c) === 'time') ?? relation.columns[0];
  const column = first?.name ?? '';
  const category = first ? categoryOf(first) : 'text';
  return { column, op: category === 'time' ? 'ge' : 'eq', value: '' };
}

function FilterBar({ tab, relation, canEdit }: { tab: TableTab; relation: Relation; canEdit: boolean }) {
  const setRequest = useApp((s) => s.setRequest);
  const addRow = useApp((s) => s.addRow);
  const [drafts, setDrafts] = useState<Filter[]>(() => (tab.request.filters.length > 0 ? tab.request.filters : [blankFilter(relation)]));

  useEffect(() => {
    setDrafts(tab.request.filters.length > 0 ? tab.request.filters : [blankFilter(relation)]);
  }, [tab.request.filters]);

  const apply = () => {
    const usable = drafts.filter((f) => f.op === 'isNull' || f.op === 'notNull' || (f.value ?? '') !== '');
    setRequest(tab.id, { ...tab.request, filters: usable });
  };
  const change = (i: number, patch: Partial<Filter>) => setDrafts((d) => d.map((f, k) => (k === i ? { ...f, ...patch } : f)));
  const applied = tab.request.filters.length > 0;

  return (
    <div className="filterbar" role="search" aria-label="Filter rows">
      {drafts.map((f, i) => {
        const column = relation.columns.find((c) => c.name === f.column) ?? relation.columns[0]!;
        const ops = OPS[categoryOf(column)];
        const needsValue = f.op !== 'isNull' && f.op !== 'notNull';
        return (
          <div className="filter-row" key={i}>
            <select
              className="select"
              aria-label="Filter column"
              value={f.column}
              onChange={(e) => {
                const next = relation.columns.find((c) => c.name === e.target.value)!;
                const nextOps = OPS[categoryOf(next)];
                change(i, { column: next.name, op: nextOps.some(([op]) => op === f.op) ? f.op : nextOps[0]![0] });
              }}
            >
              {relation.columns.map((c) => (
                <option key={c.name}>{c.name}</option>
              ))}
            </select>
            <select className="select" aria-label="Filter condition" value={f.op} onChange={(e) => change(i, { op: e.target.value as FilterOp })}>
              {ops.map(([op, label]) => (
                <option key={op} value={op}>{label}</option>
              ))}
            </select>
            {needsValue && (
              <input
                className="input"
                aria-label="Filter value"
                style={{ width: 150 }}
                value={f.value ?? ''}
                placeholder={categoryOf(column) === 'time' ? 'YYYY-MM-DD' : ''}
                onChange={(e) => change(i, { value: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && apply()}
              />
            )}
            {drafts.length > 1 && (
              <button className="btn small ghost" aria-label="Remove condition" onClick={() => setDrafts((d) => d.filter((_, k) => k !== i))}>
                ×
              </button>
            )}
          </div>
        );
      })}
      <button className="btn small outline-accent" onClick={apply}>
        Apply
      </button>
      <button className="btn ghost" onClick={() => setDrafts((d) => [...d, blankFilter(relation)])}>
        Add condition
      </button>
      {applied && (
        <button
          className="btn ghost"
          onClick={() => {
            setDrafts([blankFilter(relation)]);
            setRequest(tab.id, { ...tab.request, filters: [] });
          }}
        >
          Clear filters
        </button>
      )}
      <div className="spacer" />
      {canEdit && (
        <button className="btn ghost" onClick={() => addRow(tab.id)}>
          Add row <span className="muted">⌘I</span>
        </button>
      )}
    </div>
  );
}

export function TableView({ tab }: { tab: TableTab }) {
  const catalog = useApp((s) => s.active?.catalog);
  const connection = useApp((s) => s.active?.connection);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const store = useApp.getState();
  const relation = relationOf(catalog, tab.schema, tab.table);

  useResultSet(tab.results);
  const statement = tab.results.shown;
  const rows = statement?.store ?? emptyStore;
  useRowStore(rows);

  const [editing, setEditing] = useState<{ row: number; col: number; typed?: string } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const focusGrid = () =>
    requestAnimationFrame(() => {
      if (wrapper.current?.querySelector('.cell-editor')) return;
      wrapper.current?.querySelector<HTMLElement>('.grid')?.focus();
    });

  const sampled = Math.min(rows.length, 100);
  const fitted = useMemo(
    () => (relation ? fitColumns(relation.columns.map((c) => c.name), rows.rows.slice(0, 100)) : []),
    [relation, sampled],
  );

  if (!relation) {
    return (
      <div className="result-empty">
        <p>
          {tab.schema}.{tab.table} is not in the catalog. It may have been dropped or renamed.
        </p>
        <button className="btn" onClick={() => void useApp.getState().refreshCatalog()}>
          Refresh the schema
        </button>
      </div>
    );
  }

  const readOnlyConnection = connection?.config.readOnly ?? false;
  const reason = whyNotEditable(relation, readOnlyConnection);
  const columnsMatch =
    !statement || statement.columns.length === 0 || (statement.columns.length === relation.columns.length && statement.columns.every((c, i) => c.name === relation.columns[i]?.name));
  const canEdit = reason === null && columnsMatch;

  const { staging } = tab;
  const inserts = staging.inserts;
  const insertCount = inserts.length;
  const rowCount = insertCount + rows.length;
  const counts = countChanges(staging);
  const sort = tab.request.sort[0];

  const columns: GridColumn[] = relation.columns.map((c, i) => ({
    key: c.name,
    name: c.name,
    typeName: c.typeName,
    width: tab.columnWidths[c.name] ?? fitted[i] ?? 120,
    numeric: isNumericType(c.typeName),
    sortable: true,
    sort: sort?.column === c.name ? (sort.descending ? 'desc' : 'asc') : null,
  }));

  const model = (i: number): RowModel => {
    if (i < insertCount) {
      const insert = inserts[insertCount - 1 - i]!;
      return {
        label: '+',
        state: 'added',
        cell: (c) => {
          const v = insertCell(relation, insert, c);
          return v.usesDefault ? { text: null, defaultText: defaultLabel(relation, c) } : { text: v.value };
        },
      };
    }
    const index = i - insertCount;
    const row = rows.rows[index];
    if (!row) return { label: String(index + 1), state: null, cell: () => ({ text: '' }) };
    const key = rowKeyOf(relation, row);
    const status = rowStatus(staging, key);
    return {
      label: status === 'deleted' ? '−' : status === 'edited' ? '•' : String(index + 1),
      state: status === 'deleted' ? 'deleted' : null,
      cell: (c) => {
        const v = loadedCell(staging, key, row, c);
        return v.usesDefault ? { text: null, defaultText: 'default', edited: true } : { text: v.value, edited: v.edited };
      },
    };
  };

  const currentText = (i: number, c: number): string | null => {
    if (i < insertCount) return insertCell(relation, inserts[insertCount - 1 - i]!, c).value;
    const row = rows.rows[i - insertCount];
    return row ? loadedCell(staging, rowKeyOf(relation, row), row, c).value : null;
  };

  const startEdit = (row: number, col: number, typed?: string) => {
    const column = relation.columns[col]!;
    if (!canEdit) {
      if (typed === undefined) store.showToast(reason ?? 'The table changed since it was loaded. Refresh the schema to edit it.');
      return;
    }
    if (row >= insertCount && rowStatus(staging, rowKeyOf(relation, rows.rows[row - insertCount] ?? [])) === 'deleted') return;
    if (isReadOnlyColumn(column) && !(row < insertCount && isWritableOnInsert(column))) {
      if (typed === undefined) store.showToast(whyReadOnly(column));
      return;
    }
    setEditing({ row, col, typed });
  };

  const commit = (row: number, col: number, input: CellInput, move?: 'right' | 'down') => {
    if (row < insertCount) store.stageInsertedCell(tab.id, inserts[insertCount - 1 - row]!.id, col, input);
    else store.stageLoadedCell(tab.id, row - insertCount, col, input);
    setEditing(null);
    if (move === 'right') store.selectCell(tab.id, row, Math.min(relation.columns.length - 1, col + 1));
    else if (move === 'down') store.selectCell(tab.id, Math.min(rowCount - 1, row + 1), col);
    focusGrid();
  };

  const deleteSelected = () => {
    const row = tab.selectedRow;
    if (row === null || !canEdit) return;
    if (row < insertCount) store.removeInsertedRow(tab.id, inserts[insertCount - 1 - row]!.id);
    else store.toggleDeleteLoadedRow(tab.id, row - insertCount);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): boolean => {
    if (e.key === ' ' && !e.metaKey) {
      store.toggleDetails();
      return true;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey) {
      deleteSelected();
      return true;
    }
    return false;
  };

  const copyText = (scope: CopyScope): string | null => {
    const row = tab.selectedRow;
    if (row === null) return null;
    if (scope === 'row') return toTsv([relation.columns.map((_, c) => currentText(row, c))]);
    return currentText(row, tab.selectedCol ?? 0) ?? '';
  };

  const onHeaderClick = (col: number) => {
    const name = relation.columns[col]!.name;
    const next = sort?.column !== name ? [{ column: name, descending: false }] : !sort.descending ? [{ column: name, descending: true }] : [];
    store.setRequest(tab.id, { ...tab.request, sort: next });
  };

  const selectedLoaded = tab.selectedRow !== null && tab.selectedRow >= insertCount ? tab.selectedRow - insertCount : null;
  const selectedInsert = tab.selectedRow !== null && tab.selectedRow < insertCount ? inserts[insertCount - 1 - tab.selectedRow] : undefined;
  const loadError = tab.results.requestError ?? statement?.error ?? null;

  return (
    <>
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }}>
          <h1 className="sr-only">{tab.title}</h1>
          <FilterBar tab={tab} relation={relation} canEdit={canEdit} />
          {reason && <div className="banner info" role="status">{reason}</div>}
          {!columnsMatch && <div className="banner warn" role="status">This table's columns changed since the schema was loaded. Refresh the schema to edit it.</div>}
          {loadError && <ErrorBanner error={loadError} />}
          <div ref={wrapper} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            <Grid
              label={`${tab.schema}.${tab.table}`}
              columns={columns}
              rowCount={rowCount}
              version={rows.getVersion() + counts.total * 1000003 + staging.counter}
              row={model}
              selectedRow={tab.selectedRow}
              selectedCol={tab.selectedCol}
              editing={editing}
              renderEditor={(row, col) => (
                <CellEditor column={relation.columns[col]!} initial={currentText(row, col)} typed={editing?.typed} onCommit={(input, move) => commit(row, col, input, move)} onCancel={() => { setEditing(null); focusGrid(); }} />
              )}
              onSelect={(row, col) => {
                setEditing(null);
                store.selectCell(tab.id, row, col);
              }}
              onActivate={startEdit}
              onHeaderClick={onHeaderClick}
              onResize={(col, width) => store.setColumnWidth(tab.id, relation.columns[col]!.name, width)}
              onNearEnd={() => void store.fetchMore(tab.id)}
              onKey={onKey}
              copyText={copyText}
              empty={tab.results.running ? 'Loading rows…' : tab.request.filters.length > 0 ? 'No rows match these filters.' : 'This table has no rows.'}
            />
          </div>
          <div className="statusbar">
            {tab.results.running && !statement?.hasResultSet ? (
              <span>Loading…</span>
            ) : statement ? (
              <span>
                {formatCount(rows.length)} rows loaded in {formatDuration(statement.firstPageMs)}
              </span>
            ) : null}
            {statement?.hasMore && (
              <button className="btn small" disabled={statement.fetching} onClick={() => void store.fetchMore(tab.id)}>
                {statement.fetching ? 'Loading…' : 'Load more'}
              </button>
            )}
            {statement?.cursorLost && <span className="warn">Paging stopped after a minute idle. Reload to see more rows (⌘R).</span>}
            <div className="spacer" />
            {counts.inserts > 0 && <span className="add"><strong>+</strong> {counts.inserts} added</span>}
            {counts.updates > 0 && <span className="edit"><strong>•</strong> {counts.updates} edited</span>}
            {counts.deletes > 0 && <span className="del"><strong>−</strong> {counts.deletes} deleted</span>}
          </div>
        </div>
        {detailsOpen && (
          <DetailsPanel tab={tab} relation={relation} canEdit={canEdit} loadedIndex={selectedLoaded} insert={selectedInsert} />
        )}
      </div>
    </>
  );
}
