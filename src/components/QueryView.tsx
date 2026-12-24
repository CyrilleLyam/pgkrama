import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import type { CellInput, ErrorPayload, Row } from '../api/types';
import { toCsv, toTsv } from '../lib/csv';
import { isReadOnlyColumn, whyReadOnly } from '../lib/editable';
import { formatCount, formatDuration, isNumericType, plural } from '../lib/format';
import { resolveSource, toRelationRow } from '../lib/resultSource';
import { type StatementResult, useResultSet } from '../lib/results';
import { RowStore, useRowStore } from '../lib/rowStore';
import { countChanges, emptyStaging, loadedCell, rowKeyOf, rowStatus, stageCell, stageDelete, unstageDelete } from '../lib/staging';
import { copyAndTell } from '../state/clipboard';
import { type QueryTab, useApp } from '../state/store';
import { CellEditor } from './CellEditor';
import { type CopyScope, Grid, type GridColumn, type RowModel, fitColumns } from './Grid';
import { SqlEditor } from './SqlEditor';

function useElapsed(active: boolean): number {
  const [now, setNow] = useState(() => performance.now());
  const startedAt = useRef(performance.now());
  useEffect(() => {
    if (!active) return;
    startedAt.current = performance.now();
    setNow(startedAt.current);
    const timer = setInterval(() => setNow(performance.now()), 100);
    return () => clearInterval(timer);
  }, [active]);
  return active ? now - startedAt.current : 0;
}

export function txStatusText(status: string): { text: string; tone: '' | 'warn' | 'bad' } {
  switch (status) {
    case 'idle':
      return { text: 'No open transaction', tone: '' };
    case 'inTransaction':
      return { text: 'Transaction open', tone: 'warn' };
    case 'failed':
      return { text: 'Transaction aborted. Run ROLLBACK to continue', tone: 'bad' };
    default:
      return { text: '', tone: '' };
  }
}

export function ErrorBanner({ error, prefix = '' }: { error: ErrorPayload; prefix?: string }) {
  const db = error.db;
  return (
    <div className="banner" role="alert">
      <strong>{prefix}{db ? `${db.severity.charAt(0)}${db.severity.slice(1).toLowerCase()}: ${db.message}` : error.message}</strong>
      {db?.detail && <span className="detail">{db.detail}</span>}
      {db?.hint && <span className="detail">Hint: {db.hint}</span>}
      {db?.context && <span className="detail">{db.context}</span>}
      {db && <span className="muted">SQLSTATE {db.code}{db.position ? `, position ${db.position}` : ''}</span>}
    </div>
  );
}

function ResultGrid({ statement, tab }: { statement: StatementResult; tab: QueryTab }) {
  useRowStore(statement.store);
  const tabId = tab.id;
  const [selected, setSelected] = useState<{ row: number; col: number } | null>(null);
  const [editing, setEditing] = useState<{ row: number; col: number; typed?: string } | null>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const wrapper = useRef<HTMLDivElement>(null);
  const catalog = useApp((s) => s.active?.catalog);
  const readOnlyConnection = useApp((s) => s.active?.connection.config.readOnly ?? false);
  const stage = useApp((s) => s.stageResultEdit);

  const outcome = useMemo(() => resolveSource(statement.columns, catalog, readOnlyConnection), [statement.columns, catalog, readOnlyConnection]);
  const source = outcome.source;
  const relation = source?.relation ?? null;
  const staging = relation && tab.stagedTable?.schema === relation.schema && tab.stagedTable.table === relation.name ? tab.staging : emptyStaging();

  const focusGrid = () =>
    requestAnimationFrame(() => {
      if (wrapper.current?.querySelector('.cell-editor')) return;
      wrapper.current?.querySelector<HTMLElement>('.grid')?.focus();
    });

  const sampled = Math.min(statement.store.length, 100);
  const fitted = useMemo(
    () => fitColumns(statement.columns.map((c) => c.name), statement.store.rows.slice(0, 100)),
    [statement, statement.columns, sampled],
  );
  const columns: GridColumn[] = statement.columns.map((c, i) => ({
    key: `${i}`,
    name: c.name,
    typeName: c.typeName,
    width: widths[`${i}`] ?? fitted[i] ?? 120,
    numeric: isNumericType(c.typeName),
  }));

  const fullRow = (index: number): Row | null => {
    const row = statement.store.rows[index];
    return row && source ? toRelationRow(source, row) : null;
  };

  const model = (i: number): RowModel => {
    const row = statement.store.rows[i];
    if (!row) return { label: String(i + 1), state: null, cell: () => ({ text: null }) };
    if (!source || !relation) return { label: String(i + 1), state: null, cell: (c) => ({ text: row[c] ?? null }) };
    const full = toRelationRow(source, row);
    const key = rowKeyOf(relation, full);
    const status = rowStatus(staging, key);
    return {
      label: status === 'deleted' ? '−' : status === 'edited' ? '•' : String(i + 1),
      state: status === 'deleted' ? 'deleted' : null,
      cell: (c) => {
        const target = source.map[c] ?? -1;
        if (target < 0) return { text: row[c] ?? null };
        const v = loadedCell(staging, key, full, target);
        return v.usesDefault ? { text: null, defaultText: 'default', edited: true } : { text: v.value, edited: v.edited };
      },
    };
  };

  const shownText = (index: number, col: number): string | null => {
    const row = statement.store.rows[index];
    if (!row) return null;
    const full = fullRow(index);
    const target = source?.map[col] ?? -1;
    if (!full || !relation || target < 0) return row[col] ?? null;
    return loadedCell(staging, rowKeyOf(relation, full), full, target).value;
  };

  const copyText = (scope: CopyScope): string | null => {
    if (!selected) return null;
    const row = statement.store.rows[selected.row];
    if (!row) return null;
    if (scope === 'row') return toTsv([row.map((_, c) => shownText(selected.row, c))]);
    return shownText(selected.row, selected.col) ?? '';
  };

  const startEdit = (row: number, col: number, typed?: string) => {
    const toast = (message: string) => {
      if (typed === undefined) useApp.getState().showToast(message);
    };
    if (!source || !relation) return toast(outcome.reason ?? 'Query results are read-only.');
    const target = source.map[col] ?? -1;
    const column = relation.columns[target];
    if (!column) return toast('This column does not come from the table, so it cannot be edited.');
    const full = fullRow(row);
    if (!full) return;
    if (rowStatus(staging, rowKeyOf(relation, full)) === 'deleted') return;
    if (isReadOnlyColumn(column)) return toast(whyReadOnly(column));
    setEditing({ row, col, typed });
  };

  const commit = (row: number, col: number, input: CellInput, move?: 'right' | 'down') => {
    const full = fullRow(row);
    const target = source?.map[col] ?? -1;
    if (relation && full && target >= 0) stage(tabId, relation.schema, relation.name, (s, rel) => stageCell(s, rel, full, target, input));
    setEditing(null);
    if (move === 'right') setSelected({ row, col: Math.min(statement.columns.length - 1, col + 1) });
    else if (move === 'down') setSelected({ row: Math.min(statement.store.length - 1, row + 1), col });
    focusGrid();
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): boolean => {
    if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.metaKey) return false;
    if (!selected || !source || !relation) return false;
    const full = fullRow(selected.row);
    if (!full) return false;
    const key = rowKeyOf(relation, full);
    stage(tabId, relation.schema, relation.name, (s, rel) => (s.deletes.has(key) ? unstageDelete(s, key) : stageDelete(s, rel, full)));
    return true;
  };

  return (
    <div ref={wrapper} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <Grid
        label="Query result"
        columns={columns}
        rowCount={statement.store.length}
        version={statement.store.getVersion() + countChanges(staging).total * 1000003}
        row={model}
        selectedRow={selected?.row ?? null}
        selectedCol={selected?.col ?? null}
        editing={editing}
        renderEditor={(row, col) => {
          const column = relation?.columns[source?.map[col] ?? -1];
          if (!column) return null;
          return (
            <CellEditor
              column={column}
              initial={shownText(row, col)}
              typed={editing?.typed}
              onCommit={(input, move) => commit(row, col, input, move)}
              onCancel={() => {
                setEditing(null);
                focusGrid();
              }}
            />
          );
        }}
        onSelect={(row, col) => {
          setEditing(null);
          setSelected({ row, col });
        }}
        onResize={(col, width) => setWidths((w) => ({ ...w, [`${col}`]: width }))}
        onNearEnd={() => void useApp.getState().fetchMore(tabId)}
        onActivate={startEdit}
        onKey={onKey}
        copyText={copyText}
        empty={statement.status === 'running' ? 'Waiting for the first rows…' : 'This statement returned no rows.'}
      />
    </div>
  );
}

function ResultEditStatus({ statement, tab }: { statement: StatementResult; tab: QueryTab }) {
  const catalog = useApp((s) => s.active?.catalog);
  const readOnlyConnection = useApp((s) => s.active?.connection.config.readOnly ?? false);
  const outcome = useMemo(() => resolveSource(statement.columns, catalog, readOnlyConnection), [statement.columns, catalog, readOnlyConnection]);
  if (outcome.source) {
    const { relation } = outcome.source;
    const n = countChanges(tab.staging).total;
    return <span>{n > 0 ? `Editing ${relation.schema}.${relation.name}: ${n} unsaved, review them in the toolbar` : `Editable: ${relation.schema}.${relation.name}. Double-click a cell to edit`}</span>;
  }
  return <span title={outcome.reason}>Read-only. {outcome.reason}</span>;
}

function ResultsPanel({ tab }: { tab: QueryTab }) {
  useResultSet(tab.results);
  const rs = tab.results;
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => {
    if (rs.statements.length === 0) setPicked(null);
  }, [rs.statements.length]);
  const elapsed = useElapsed(rs.running);
  const fetchMore = useApp((s) => s.fetchMore);

  const statement = (picked !== null ? rs.statements.find((s) => s.index === picked) : undefined) ?? rs.shown;
  useRowStore(statement?.store ?? emptyStore);

  if (!statement && !rs.running && !rs.requestError) {
    return (
      <div className="result-empty">
        Run a statement to see its result here. <span className="muted">⌘↩ runs the statement at the cursor, ⇧⌘↩ runs everything.</span>
      </div>
    );
  }

  const failedElsewhere = rs.statements.find((s) => s.status === 'error' && s !== statement && s.error);
  const tx = txStatusText(rs.txStatus);
  const rowsText = !statement
    ? ''
    : statement.hasResultSet
      ? `${plural(statement.store.length, 'row')} shown${statement.hasMore || statement.fetching ? ' so far' : ''}`
      : '';
  const copyCsv = () => {
    if (!statement) return;
    const csv = toCsv(statement.columns.map((c) => c.name), statement.store.rows);
    const more = statement.hasMore ? ` The ${formatCount(statement.store.length)} rows loaded so far were copied.` : '';
    copyAndTell(csv, `Copied ${plural(statement.store.length, 'row')} as CSV.${more}`);
  };

  return (
    <>
      <div className="result-head">
        <strong>Result</strong>
        {rs.statements.length > 1 && (
          <div className="chips" role="tablist" aria-label="Statements">
            {rs.statements.map((s) => (
              <button
                key={s.index}
                role="tab"
                aria-selected={s === statement}
                className={`chip${s === statement ? ' active' : ''}${s.status === 'error' ? ' failed' : ''}`}
                onClick={() => setPicked(s.index)}
              >
                {s.index + 1} {s.verb}
              </button>
            ))}
          </div>
        )}
        {statement && <span className="muted">Statement {statement.index + 1}{rowsText ? `, ${rowsText}` : ''}</span>}
        <div className="spacer" />
        {statement?.hasResultSet && (
          <button className="btn small" onClick={copyCsv}>
            Copy as CSV
          </button>
        )}
      </div>

      {rs.requestError && <ErrorBanner error={rs.requestError} />}
      {statement?.error && <ErrorBanner error={statement.error} />}
      {failedElsewhere && (
        <ErrorBanner error={failedElsewhere.error!} prefix={`Statement ${failedElsewhere.index + 1} failed, so the rest of the script did not run. `} />
      )}
      {statement?.truncated && (
        <div className="banner warn" role="status">
          This statement returned more rows than can be shown. The first {formatCount(statement.store.length)} are here; the statement itself ran to completion.
        </div>
      )}
      {statement?.cursorLost && (
        <div className="banner info" role="status">
          Paging stopped because the result sat idle for a minute (an open cursor holds back vacuum). Run the query again to load more.
        </div>
      )}
      {rs.notices.length > 0 && (
        <div className="notices" aria-label="Messages from the server">
          {rs.notices.map((n, i) => (
            <div key={i}>{n.severity}: {n.message}</div>
          ))}
        </div>
      )}

      {statement?.hasResultSet ? (
        <ResultGrid statement={statement} tab={tab} />
      ) : statement && statement.status === 'done' ? (
        <div className="command-result">
          <strong>{statement.verb || 'Statement'}</strong> finished
          {statement.commandRows > 0 || ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(statement.verb)
            ? `: ${plural(statement.commandRows, 'row')} affected`
            : ''}
          .
        </div>
      ) : (
        <div className="result-empty">{rs.running ? 'Running…' : ''}</div>
      )}

      <div className="statusbar">
        {rs.running ? (
          <span>Running… {formatDuration(elapsed)}</span>
        ) : statement ? (
          <span>
            {statement.hasResultSet ? `First page in ${formatDuration(statement.firstPageMs)}` : `Finished in ${formatDuration(statement.elapsedMs)}`}
          </span>
        ) : null}
        {tx.text && <span className={tx.tone}>{tx.text}</span>}
        {rs.statements.length > 1 && !rs.running && <span>Whole script: {formatDuration(rs.elapsedMs)}</span>}
        <div className="spacer" />
        {statement?.hasMore && (
          <button className="btn small" disabled={statement.fetching} onClick={() => void fetchMore(tab.id)}>
            {statement.fetching ? 'Loading…' : 'Load more'}
          </button>
        )}
        {statement?.hasResultSet && <ResultEditStatus statement={statement} tab={tab} />}
      </div>
    </>
  );
}

const emptyStore = new RowStore();

export function QueryView({ tab }: { tab: QueryTab }) {
  const [height, setHeight] = useState(() => Math.max(160, Math.round(window.innerHeight * 0.36)));

  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: globalThis.PointerEvent) => setHeight(Math.max(90, Math.min(window.innerHeight - 260, startHeight + ev.clientY - startY)));
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <h1 className="sr-only">{tab.title}</h1>
      <div className="editor-pane" style={{ height }}>
        <SqlEditor tab={tab} />
      </div>
      <div className="splitter" role="separator" aria-orientation="horizontal" aria-label="Resize the editor" onPointerDown={startDrag} />
      <ResultsPanel tab={tab} />
    </div>
  );
}
