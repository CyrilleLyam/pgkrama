import { useEffect, useMemo, useRef, useState } from 'react';
import { backend } from '../api/backend';
import type { HistoryEntry, SavedConnection, SavedQuery } from '../api/types';
import { fuzzyFilter } from '../lib/fuzzy';
import { formatDuration, plural, relativeTime, sqlSummary } from '../lib/format';
import { editorFor } from '../state/editorRegistry';
import { hasUnsavedChanges, selectActiveTab, useApp } from '../state/store';
import { EnvBadge } from './EnvBadge';
import { Modal } from './Modal';

interface Item {
  id: string;
  label: string;
  where: string;
  kind: string;
  run(): void;
}

function Palette() {
  const active = useApp((s) => s.active)!;
  const setPalette = useApp((s) => s.setPalette);
  const [query, setQuery] = useState('');
  const [saved, setSaved] = useState<SavedQuery[]>([]);
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    backend().savedQueriesList(active.connection.id).then(setSaved).catch(() => undefined);
  }, [active.connection.id]);

  const items = useMemo<Item[]>(() => {
    const s = useApp.getState();
    const out: Item[] = [];
    for (const r of active.catalog.relations) {
      const system = active.catalog.schemas.find((x) => x.name === r.schema)?.system;
      if (system && !/^(pg_|information)/i.test(query)) continue;
      const isView = r.kind === 'view' || r.kind === 'materializedView';
      out.push({ id: `r${r.oid}`, label: `${r.schema}.${r.name}`, where: r.schema, kind: isView ? 'view' : 'table', run: () => s.openTable(r.schema, r.name) });
    }
    for (const q of saved) out.push({ id: `q${q.id}`, label: q.name, where: 'saved query', kind: 'query', run: () => s.openSavedQuery(q) });
    const actions: [string, () => void][] = [
      ['New query tab', () => s.newQueryTab()],
      ['Refresh the schema', () => void s.refreshCatalog()],
      ['Check for updates…', () => void s.checkForUpdates()],
      ['Show or hide the row details', () => s.toggleDetails()],
      ['New connection…', () => s.openConnectionDialog(null)],
      ['Switch connection…', () => s.setPicker(true)],
      ['Disconnect', () => void s.closeConnection()],
    ];
    actions.forEach(([label, run], i) => out.push({ id: `a${i}`, label, where: '', kind: 'action', run }));
    return out;
  }, [active.catalog, saved, query]);

  const results = useMemo(() => fuzzyFilter(items, query, (i) => i.label, 40), [items, query]);
  useEffect(() => setCursor(0), [query]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    setPalette(false);
    item.run();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPalette(false)}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Open anything">
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={results[cursor] ? `palette-${results[cursor]!.id}` : undefined}
          placeholder="Open a table, view, saved query or action"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setCursor((c) => Math.min(results.length - 1, c + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setCursor((c) => Math.max(0, c - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              choose(results[cursor]);
            } else if (e.key === 'Escape') {
              setPalette(false);
            }
          }}
        />
        {results.length === 0 ? (
          <div className="none">Nothing matches “{query}”.</div>
        ) : (
          <ul id="palette-list" role="listbox" ref={list}>
            {results.map((item, i) => (
              <li key={item.id} id={`palette-${item.id}`} role="option" aria-selected={i === cursor} className={i === cursor ? 'active' : ''} onMouseMove={() => setCursor(i)} onClick={() => choose(item)}>
                <span>{item.label}</span>
                <span className="kind">{item.kind}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const active = useApp((s) => s.active);
  return open && active ? <Palette /> : null;
}

function History() {
  const active = useApp((s) => s.active)!;
  const tab = useApp(selectActiveTab);
  const setHistory = useApp((s) => s.setHistory);
  const [search, setSearch] = useState('');
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);

  const load = (text: string) =>
    backend()
      .historyList(active.connection.id, text.trim() === '' ? null : text.trim(), 100)
      .then(setEntries)
      .catch(() => setEntries([]));
  useEffect(() => {
    const timer = setTimeout(() => void load(search), search === '' ? 0 : 150);
    return () => clearTimeout(timer);
  }, [search]);

  const use = (entry: HistoryEntry) => {
    const s = useApp.getState();
    setHistory(false);
    const editor = tab?.kind === 'query' ? editorFor(tab.id) : undefined;
    if (editor) editor.insertText(entry.sql);
    else s.newQueryTab(entry.sql);
  };

  const clear = async () => {
    const ok = await useApp.getState().askConfirm({
      title: 'Clear the query history?',
      message: `Every statement run on ${active.connection.name} is forgotten. Saved queries are kept.`,
      confirmLabel: 'Clear history',
      danger: true,
    });
    if (!ok) return;
    await backend().historyClear(active.connection.id);
    void load(search);
  };

  return (
    <>
      <div style={{ position: 'fixed', inset: 0, zIndex: 39 }} onMouseDown={() => setHistory(false)} />
      <div className="popover" role="dialog" aria-label="Query history" style={{ top: 46, right: 14 }} onKeyDown={(e) => e.key === 'Escape' && setHistory(false)}>
        <div className="popover-head">
          <input className="input" autoFocus aria-label="Search the history" placeholder="Search the history" value={search} onChange={(e) => setSearch(e.target.value)} />
          <button className="btn small" onClick={() => void clear()}>
            Clear
          </button>
        </div>
        {entries === null ? (
          <div className="empty-note" style={{ padding: 14 }}>Loading…</div>
        ) : entries.length === 0 ? (
          <div className="empty-note" style={{ padding: 14 }}>{search ? 'Nothing in the history matches.' : 'Statements you run on this connection appear here.'}</div>
        ) : (
          <ul className="popover-list">
            {entries.map((e) => (
              <li key={e.id}>
                <button onClick={() => use(e)} title={e.sql}>
                  <span className="mono" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sqlSummary(e.sql)}</span>
                  <span className="meta">
                    <span>{relativeTime(e.ranAt)}</span>
                    {e.durationMs !== null && <span>{formatDuration(e.durationMs)}</span>}
                    {e.rows !== null && e.error === null && <span>{plural(e.rows, 'row')}</span>}
                    {e.error !== null && <span className="bad">failed</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

export function HistoryPopover() {
  const open = useApp((s) => s.historyOpen);
  const active = useApp((s) => s.active);
  return open && active ? <History /> : null;
}

function Picker() {
  const connections = useApp((s) => s.connections);
  const active = useApp((s) => s.active)!;
  const setPicker = useApp((s) => s.setPicker);
  const openDialog = useApp((s) => s.openConnectionDialog);

  const switchTo = async (c: SavedConnection) => {
    const s = useApp.getState();
    if (c.id === active.connection.id) return setPicker(false);
    const dirty = s.tabs.filter(hasUnsavedChanges).length;
    if (dirty > 0) {
      const ok = await s.askConfirm({
        title: `Switch to ${c.name}?`,
        message: `${plural(dirty, 'tab')} with unsaved changes will be closed and the changes lost.`,
        confirmLabel: 'Switch and discard',
        danger: true,
      });
      if (!ok) return;
    }
    await s.openConnection(c.id);
  };

  return (
    <>
      <div style={{ position: 'fixed', inset: 0, zIndex: 39 }} onMouseDown={() => setPicker(false)} />
      <div className="popover" role="dialog" aria-label="Connections" style={{ top: 46, left: 84 }} onKeyDown={(e) => e.key === 'Escape' && setPicker(false)}>
        <ul className="popover-list">
          {connections.map((c) => (
            <li key={c.id} className="picker-row">
              <button className="pick" data-autofocus={c.id === active.connection.id ? '' : undefined} aria-current={c.id === active.connection.id} onClick={() => void switchTo(c)}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <EnvBadge environment={c.environment} />
                  <strong>{c.name}</strong>
                  {c.id === active.connection.id && <span className="muted">connected</span>}
                </span>
                <span className="meta">{c.config.host}, {c.config.database}</span>
              </button>
              <button className="btn small ghost" aria-label={`Edit ${c.name}`} onClick={() => openDialog(c)}>
                Edit
              </button>
            </li>
          ))}
        </ul>
        <div className="popover-head" style={{ borderTop: '1px solid var(--line)', borderBottom: 0 }}>
          <button className="btn small" onClick={() => openDialog(null)}>
            New connection…
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn small" onClick={() => void useApp.getState().closeConnection()}>
            Disconnect
          </button>
        </div>
      </div>
    </>
  );
}

export function ConnectionPicker() {
  const open = useApp((s) => s.pickerOpen);
  const active = useApp((s) => s.active);
  return open && active ? <Picker /> : null;
}

export function SaveQueryDialog() {
  const tabId = useApp((s) => s.savePromptFor);
  const tab = useApp((s) => s.tabs.find((t) => t.id === s.savePromptFor));
  const [name, setName] = useState('');
  useEffect(() => {
    if (tab) setName(tab.title.endsWith('.sql') ? tab.title : `${tab.title}.sql`);
  }, [tab?.id]);
  if (!tabId || tab?.kind !== 'query') return null;
  const close = () => useApp.getState().setSavePrompt(null);
  const submit = () => {
    if (name.trim() === '') return;
    close();
    void useApp.getState().saveQuery(tabId, name.trim());
  };
  return (
    <Modal label="Save query" onClose={close} className="narrow" centered>
      <div className="modal-head">
        <h2>Save this query</h2>
      </div>
      <div className="modal-body">
        <form
          style={{ padding: '14px 0' }}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            Name
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} data-autofocus spellCheck={false} />
          </label>
        </form>
      </div>
      <div className="modal-foot">
        <div className="spacer" />
        <button className="btn" onClick={close}>Cancel</button>
        <button className="btn primary" disabled={name.trim() === ''} onClick={submit}>Save</button>
      </div>
    </Modal>
  );
}

export function Welcome() {
  const connections = useApp((s) => s.connections);
  const connecting = useApp((s) => s.connecting);
  const error = useApp((s) => s.connectError);
  const open = useApp((s) => s.openConnection);
  const openDialog = useApp((s) => s.openConnectionDialog);

  return (
    <div className="welcome">
      <div className="welcome-card">
        <h1>pgkrama</h1>
        <p className="lead">
          {connections.length === 0
            ? 'Connect to a PostgreSQL database to browse it, run queries and edit rows. Edits are staged and reviewed as exact SQL before anything is saved.'
            : 'Choose a connection. Nothing connects until you do.'}
        </p>
        {error && (
          <div className="banner" role="alert" style={{ borderRadius: 8, marginBottom: 12 }}>
            <strong>Could not connect</strong>
            <span className="detail">{error.message}</span>
            {error.db?.hint && <span className="detail">Hint: {error.db.hint}</span>}
          </div>
        )}
        <ul className="conn-list">
          {connections.map((c) => (
            <li key={c.id} className="conn-card">
              <div className="info">
                <span className="name">
                  <EnvBadge environment={c.environment} />
                  {c.name}
                </span>
                <span className="where">
                  {c.config.user}@{c.config.host}:{c.config.port}/{c.config.database}
                  {c.config.readOnly ? ' · read-only' : ''}
                </span>
              </div>
              <button className="btn" aria-label={`Edit ${c.name}`} onClick={() => openDialog(c)}>
                Edit
              </button>
              <button className="btn primary" disabled={connecting !== null} onClick={() => void open(c.id)}>
                {connecting === c.id ? 'Connecting…' : 'Connect'}
              </button>
            </li>
          ))}
        </ul>
        <button className={`btn ${connections.length === 0 ? 'primary' : ''}`} onClick={() => openDialog(null)}>
          New connection…
        </button>
      </div>
    </div>
  );
}
