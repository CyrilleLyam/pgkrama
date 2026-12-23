import { type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import type { ErrorPayload } from '../api/types';
import { toCsv, toTsv } from '../lib/csv';
import { formatCount, formatDuration, isNumericType, plural } from '../lib/format';
import { type StatementResult, useResultSet } from '../lib/results';
import { RowStore, useRowStore } from '../lib/rowStore';
import { copyAndTell } from '../state/clipboard';
import { type QueryTab, useApp } from '../state/store';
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

function ResultGrid({ statement, tabId }: { statement: StatementResult; tabId: string }) {
  useRowStore(statement.store);
  const [selected, setSelected] = useState<{ row: number; col: number } | null>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});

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

  const model = (i: number): RowModel => ({
    label: String(i + 1),
    state: null,
    cell: (c) => ({ text: statement.store.rows[i]?.[c] ?? null }),
  });

  const copyText = (scope: CopyScope): string | null => {
    if (!selected) return null;
    const row = statement.store.rows[selected.row];
    if (!row) return null;
    return scope === 'row' ? toTsv([row]) : (row[selected.col] ?? '');
  };

  const explainReadOnly = (_row: number, _col: number, typed?: string) => {
    if (typed === undefined) {
      useApp.getState().showToast('Query results are read-only. Open the table from the sidebar, or press ⌘P, to edit its rows.');
    }
  };

  return (
    <Grid
      label="Query result"
      columns={columns}
      rowCount={statement.store.length}
      version={statement.store.getVersion()}
      row={model}
      selectedRow={selected?.row ?? null}
      selectedCol={selected?.col ?? null}
      editing={null}
      onSelect={(row, col) => setSelected({ row, col })}
      onResize={(col, width) => setWidths((w) => ({ ...w, [`${col}`]: width }))}
      onNearEnd={() => void useApp.getState().fetchMore(tabId)}
      onActivate={explainReadOnly}
      copyText={copyText}
      empty={statement.status === 'running' ? 'Waiting for the first rows…' : 'This statement returned no rows.'}
    />
  );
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
        <ResultGrid statement={statement} tabId={tab.id} />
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
        {statement?.hasResultSet && <span>Results are read-only. Open a table to edit rows</span>}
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
