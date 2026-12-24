import { majorVersion } from '../lib/format';
import { useResultSet } from '../lib/results';
import { countChanges } from '../lib/staging';
import { type QueryTab, type TableTab, selectActiveTab, useApp } from '../state/store';
import { EnvBadge } from './EnvBadge';

function QueryActions({ tab }: { tab: QueryTab }) {
  useResultSet(tab.results);
  const edits = countChanges(tab.staging).total;
  const setHistory = useApp((s) => s.setHistory);
  const run = useApp((s) => s.runFromEditor);
  const cancel = useApp((s) => s.cancelRun);
  return (
    <>
      {edits > 0 && <TableActions tab={tab} />}
      <button className="btn ghost" onClick={() => setHistory(!useApp.getState().historyOpen)}>
        History
      </button>
      {tab.results.running ? (
        <button className="btn danger" disabled={tab.results.cancelRequested} onClick={() => void cancel(tab.id)}>
          {tab.results.cancelRequested ? 'Cancelling…' : <>Cancel <kbd>⌘.</kbd></>}
        </button>
      ) : (
        <button className="btn primary" onClick={() => void run(tab.id, 'statement')}>
          Run statement <kbd>⌘↩</kbd>
        </button>
      )}
    </>
  );
}

function TableActions({ tab }: { tab: TableTab | QueryTab }) {
  const review = useApp((s) => s.reviewChanges);
  const discard = useApp((s) => s.discardChanges);
  const n = countChanges(tab.staging).total;
  return (
    <>
      <button className="btn ghost" disabled={n === 0} onClick={() => void discard(tab.id)}>
        Discard
      </button>
      <button className="btn primary" disabled={n === 0} onClick={() => void review(tab.id)}>
        {n === 0 ? 'Review changes' : `Review ${n} ${n === 1 ? 'change' : 'changes'}`}{tab.kind === 'table' && <> <kbd>⌘S</kbd></>}
      </button>
    </>
  );
}

export function Toolbar() {
  const active = useApp((s) => s.active);
  const tab = useApp(selectActiveTab);
  const picker = useApp((s) => s.pickerOpen);
  const setPicker = useApp((s) => s.setPicker);
  const setPalette = useApp((s) => s.setPalette);

  return (
    <header className="toolbar" data-tauri-drag-region>
      <div className="traffic-space" data-tauri-drag-region />
      {active ? (
        <>
          <button className="conn-button" aria-haspopup="dialog" aria-expanded={picker} onClick={() => setPicker(!picker)}>
            <EnvBadge environment={active.connection.environment} />
            <strong>{active.connection.name}</strong>
            <span className="muted">
              {active.connection.config.host}, Postgres {majorVersion(active.serverVersion)}
              {active.connection.config.readOnly ? ', read-only' : ''}
            </span>
          </button>
          <button className="btn" onClick={() => setPalette(true)}>
            Open anything <kbd style={{ font: 'inherit', color: 'var(--ink-4)' }}>⌘P</kbd>
          </button>
        </>
      ) : (
        <strong>pgkrama</strong>
      )}
      <div className="spacer" data-tauri-drag-region />
      {tab?.kind === 'query' && <QueryActions tab={tab} />}
      {tab?.kind === 'table' && <TableActions tab={tab} />}
    </header>
  );
}
