import { create } from 'zustand';
import { backend, toBackendError } from '../api/backend';
import type {
  ApplyOutcome,
  Catalog,
  CellInput,
  Change,
  ConnectionInput,
  ErrorPayload,
  Filter,
  HistoryEntry,
  Plan,
  Relation,
  Row,
  SavedConnection,
  SavedQuery,
  TableRequest,
} from '../api/types';
import { type ResultSource, fromRelationRow, resolveSource, toRelationRow } from '../lib/resultSource';
import { ResultSet } from '../lib/results';
import {
  type Staging,
  addInsert,
  countChanges,
  dropChange,
  emptyStaging,
  rebaseUpdate,
  removeInsert,
  revertCell,
  rowKeyOf,
  setInsertCell,
  stageCell,
  stageDelete,
  toChanges,
  unstageDelete,
} from '../lib/staging';
import { editorFor, forgetEditor } from './editorRegistry';

export interface QueryTab {
  kind: 'query';
  id: string;
  title: string;
  sql: string;
  savedQueryId: string | null;
  sessionId: string | null;
  results: ResultSet;
  runBase: number;
  dirty: boolean;
  staging: Staging;
  stagedTable: { schema: string; table: string } | null;
}

export interface TableTab {
  kind: 'table';
  id: string;
  title: string;
  schema: string;
  table: string;
  sessionId: string | null;
  results: ResultSet;
  request: TableRequest;
  staging: Staging;
  selectedRow: number | null;
  selectedCol: number;
  columnWidths: Record<string, number>;
  loadedAt: number | null;
}

export type Tab = QueryTab | TableTab;

export interface ReviewState {
  tabId: string;
  changes: Change[];
  plan: Plan | null;
  planError: ErrorPayload | null;
  saving: boolean;
  outcome: Exclude<ApplyOutcome, { status: 'saved' }> | null;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (ok: boolean) => void;
}

interface ActiveConnection {
  connection: SavedConnection;
  serverVersion: string;
  catalog: Catalog;
}

interface AppStore {
  ready: boolean;
  connections: SavedConnection[];
  active: ActiveConnection | null;
  connecting: string | null;
  connectError: ErrorPayload | null;

  tabs: Tab[];
  activeTabId: string | null;

  sidebar: { schema: string; filter: string; expanded: string | null; showSystem: boolean };
  paletteOpen: boolean;
  pickerOpen: boolean;
  historyOpen: boolean;
  detailsOpen: boolean;
  connectionDialog: { open: boolean; editing: SavedConnection | null };
  review: ReviewState | null;
  confirmRequest: ConfirmRequest | null;
  savePromptFor: string | null;
  toast: string | null;

  init(): Promise<void>;
  reloadConnections(): Promise<void>;
  saveConnection(input: ConnectionInput): Promise<SavedConnection>;
  deleteConnection(id: string): Promise<void>;
  openConnection(id: string): Promise<void>;
  closeConnection(): Promise<void>;
  refreshCatalog(): Promise<void>;
  checkForUpdates(): Promise<void>;

  newQueryTab(sql?: string, title?: string, savedQueryId?: string | null): string;
  openSavedQuery(query: SavedQuery): void;
  openTable(schema: string, table: string, filters?: Filter[]): void;
  closeTab(id: string): Promise<void>;
  selectTab(id: string): void;
  cycleTab(direction: 1 | -1): void;

  setSql(tabId: string, sql: string): void;
  runSql(tabId: string, sql: string, base: number): Promise<void>;
  runFromEditor(tabId: string, mode: 'statement' | 'all'): Promise<void>;
  cancelRun(tabId: string): Promise<void>;
  fetchMore(tabId: string): Promise<void>;
  saveQuery(tabId: string, name?: string): Promise<void>;

  loadTable(tabId: string): Promise<void>;
  setRequest(tabId: string, request: TableRequest): void;
  selectCell(tabId: string, row: number | null, col?: number): void;
  setColumnWidth(tabId: string, column: string, width: number): void;
  stageLoadedCell(tabId: string, loadedIndex: number, col: number, input: CellInput): void;
  stageResultEdit(tabId: string, schema: string, table: string, fn: (s: Staging, relation: Relation) => Staging): void;
  stageInsertedCell(tabId: string, insertId: string, col: number, input: CellInput): void;
  revertLoadedCell(tabId: string, loadedIndex: number, col: number): void;
  toggleDeleteLoadedRow(tabId: string, loadedIndex: number): void;
  addRow(tabId: string): void;
  removeInsertedRow(tabId: string, insertId: string): void;
  discardChanges(tabId: string): Promise<void>;

  reviewChanges(tabId: string): Promise<void>;
  dropReviewChange(changeId: string): Promise<void>;
  saveReviewed(): Promise<void>;
  rebaseConflict(): Promise<void>;
  closeReview(): void;

  setSidebar(patch: Partial<AppStore['sidebar']>): void;
  setPalette(open: boolean): void;
  setPicker(open: boolean): void;
  setHistory(open: boolean): void;
  toggleDetails(): void;
  openConnectionDialog(editing: SavedConnection | null): void;
  closeConnectionDialog(): void;
  setSavePrompt(tabId: string | null): void;
  askConfirm(request: Omit<ConfirmRequest, 'resolve'>): Promise<boolean>;
  answerConfirm(ok: boolean): void;
  showToast(message: string): void;
}

let tabCounter = 0;
let queryCounter = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let initialised = false;
const sessionPromises = new Map<string, Promise<string>>();

function newResults(): ResultSet {
  return new ResultSet();
}

export function relationOf(catalog: Catalog | undefined, schema: string, table: string): Relation | undefined {
  return catalog?.relations.find((r) => r.schema === schema && r.name === table);
}

export function hasUnsavedChanges(tab: Tab): boolean {
  return countChanges(tab.staging).total > 0;
}

export function sourceTable(tab: Tab): { schema: string; table: string } | null {
  return tab.kind === 'table' ? { schema: tab.schema, table: tab.table } : tab.stagedTable;
}

function payloadOf(e: unknown): ErrorPayload {
  return toBackendError(e).payload;
}

export const useApp = create<AppStore>()((set, get) => {

  const tabById = (id: string): Tab | undefined => get().tabs.find((t) => t.id === id);

  const updateTab = <T extends Tab>(id: string, patch: Partial<T>): void => {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? ({ ...t, ...patch } as Tab) : t)) }));
  };

  const ensureSession = async (tabId: string): Promise<string> => {
    const tab = tabById(tabId);
    if (!tab) throw new Error('This tab was closed.');
    if (tab.sessionId) return tab.sessionId;
    const active = get().active;
    if (!active) throw new Error('No connection is open.');
    let pending = sessionPromises.get(tabId);
    if (!pending) {
      pending = backend()
        .sessionOpen(active.connection.id)
        .then(async (opened) => {
          if (!tabById(tabId)) {
            await backend().sessionClose(opened.sessionId).catch(() => undefined);
            throw new Error('This tab was closed.');
          }
          updateTab(tabId, { sessionId: opened.sessionId });
          return opened.sessionId;
        })
        .finally(() => sessionPromises.delete(tabId));
      sessionPromises.set(tabId, pending);
    }
    return pending;
  };

  const forgetSessionIf = (tabId: string, error: ErrorPayload): void => {
    if (error.kind === 'closed' || (error.kind === 'invalid' && /session has ended/i.test(error.message))) {
      updateTab(tabId, { sessionId: null });
    }
  };

  const currentRelation = (tab: Tab): Relation | undefined => {
    const source = sourceTable(tab);
    return source ? relationOf(get().active?.catalog, source.schema, source.table) : undefined;
  };

  const setStaging = (tabId: string, fn: (s: Staging, relation: Relation) => Staging): void => {
    const tab = tabById(tabId);
    if (tab?.kind !== 'table') return;
    const relation = currentRelation(tab);
    if (!relation) return;
    updateTab<TableTab>(tabId, { staging: fn(tab.staging, relation) });
  };

  const tableTab = (tabId: string): TableTab | undefined => {
    const t = tabById(tabId);
    return t?.kind === 'table' ? t : undefined;
  };

  const stagingTab = (tabId: string): Tab | undefined => {
    const t = tabById(tabId);
    return t && sourceTable(t) ? t : undefined;
  };

  const patchRowsAfterSave = (tab: Tab, relation: Relation, outcome: Extract<ApplyOutcome, { status: 'saved' }>): boolean => {
    const store = tab.results.shown?.store;
    if (!store) return false;
    let needsReload = false;
    let source: ResultSource | null = null;
    if (tab.kind === 'query') {
      const resolved = resolveSource(tab.results.shown?.columns ?? [], get().active?.catalog, false);
      if (!resolved.source || resolved.source.relation.oid !== relation.oid) return false;
      source = resolved.source;
    }
    const keyOfRow = (row: Row): string => rowKeyOf(relation, source ? toRelationRow(source, row) : row);
    const byKey = new Map<string, number>();
    store.rows.forEach((row, i) => byKey.set(keyOfRow(row), i));
    const toRemove: number[] = [];
    const inserted: Row[] = [];
    for (const applied of outcome.changes) {
      if (applied.kind === 'update') {
        const index = byKey.get(applied.id.slice(2));
        if (applied.row && index !== undefined) store.replaceAt(index, source ? fromRelationRow(source, store.rows[index]!, applied.row) : applied.row);
        else needsReload = true;
      } else if (applied.kind === 'delete') {
        const index = byKey.get(applied.id.slice(2));
        if (index !== undefined) toRemove.push(index);
      } else if (applied.row && !source) {
        inserted.push(applied.row);
      } else {
        needsReload = true;
      }
    }
    for (const index of toRemove.sort((a, b) => b - a)) store.removeAt(index);
    for (const row of inserted.reverse()) store.insertAt(0, row);
    tab.results.touch();
    return !needsReload;
  };

  return {
    ready: false,
    connections: [],
    active: null,
    connecting: null,
    connectError: null,
    tabs: [],
    activeTabId: null,
    sidebar: { schema: 'public', filter: '', expanded: null, showSystem: false },
    paletteOpen: false,
    pickerOpen: false,
    historyOpen: false,
    detailsOpen: true,
    connectionDialog: { open: false, editing: null },
    review: null,
    confirmRequest: null,
    savePromptFor: null,
    toast: null,

    async init() {
      if (initialised) return;
      initialised = true;
      const b = backend();
      await get().reloadConnections();
      await b.onSessionStatus((event) => {
        const tab = get().tabs.find((t) => t.sessionId === event.sessionId);
        tab?.results.applySessionStatus(event.txStatus, !event.cursorOpen);
      });
      await b.onCatalogChanged(async (connectionId) => {
        const active = get().active;
        if (active?.connection.id !== connectionId) return;
        try {
          const catalog = await b.catalogGet(connectionId);
          set({ active: { ...active, catalog } });
        } catch {
        }
      });
      set({ ready: true });
    },

    async reloadConnections() {
      try {
        set({ connections: await backend().connectionsList() });
      } catch (e) {
        get().showToast(payloadOf(e).message);
      }
    },

    async saveConnection(input) {
      const saved = await backend().connectionSave(input);
      await get().reloadConnections();
      return saved;
    },

    async deleteConnection(id) {
      if (get().active?.connection.id === id) await get().closeConnection();
      await backend().connectionDelete(id);
      await get().reloadConnections();
    },

    async openConnection(id) {
      set({ connecting: id, connectError: null });
      try {
        const opened = await backend().connectionOpen(id);
        const previous = get().active;
        if (previous && previous.connection.id !== id) {
          await backend().connectionClose(previous.connection.id).catch(() => undefined);
        }
        const firstSchema = opened.catalog.schemas.find((s) => !s.system)?.name ?? 'public';
        sessionPromises.clear();
        set({
          active: { connection: opened.connection, serverVersion: opened.serverVersion, catalog: opened.catalog },
          tabs: [],
          activeTabId: null,
          connecting: null,
          pickerOpen: false,
          review: null,
          sidebar: {
            schema: opened.catalog.searchPath[0] && opened.catalog.schemas.some((s) => s.name === opened.catalog.searchPath[0]) ? opened.catalog.searchPath[0] : firstSchema,
            filter: '',
            expanded: null,
            showSystem: false,
          },
        });
        get().newQueryTab();
        void get().reloadConnections();
      } catch (e) {
        set({ connecting: null, connectError: payloadOf(e) });
      }
    },

    async closeConnection() {
      const active = get().active;
      if (!active) return;
      set({ active: null, tabs: [], activeTabId: null, review: null, pickerOpen: false, historyOpen: false });
      sessionPromises.clear();
      await backend().connectionClose(active.connection.id).catch(() => undefined);
    },

    async refreshCatalog() {
      const active = get().active;
      if (!active) return;
      try {
        const catalog = await backend().catalogRefresh(active.connection.id);
        set({ active: { ...active, catalog } });
        get().showToast('Schema refreshed');
      } catch (e) {
        get().showToast(payloadOf(e).message);
      }
    },

    async checkForUpdates() {
      try {
        const { check } = await import('@tauri-apps/plugin-updater');
        const update = await check();
        if (!update) {
          get().showToast('pgkrama is up to date.');
          return;
        }
        const unsaved = get().tabs.filter(hasUnsavedChanges).length;
        const ok = await get().askConfirm({
          title: `Update to pgkrama ${update.version}?`,
          message:
            (update.body ? `${update.body}\n\n` : '') +
            (unsaved > 0 ? `${unsaved} ${unsaved === 1 ? 'tab has' : 'tabs have'} unsaved changes that will be lost when the app restarts. ` : '') +
            'The update is verified against this app\'s signing key before it is installed.',
          confirmLabel: 'Install and restart',
          danger: unsaved > 0,
        });
        if (!ok) return;
        get().showToast('Downloading the update…');
        await update.downloadAndInstall();
        const { relaunch } = await import('@tauri-apps/plugin-process');
        await relaunch();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        get().showToast(/not allowed|plugin|undefined|invoke/i.test(message) ? 'Updates are not available in this build.' : `Could not check for updates: ${message}`);
      }
    },

    newQueryTab(sql = '', title, savedQueryId = null) {
      const id = `tab-${++tabCounter}`;
      const tab: QueryTab = {
        kind: 'query',
        id,
        title: title ?? `Query ${++queryCounter}`,
        sql,
        savedQueryId,
        sessionId: null,
        results: newResults(),
        runBase: 0,
        dirty: false,
        staging: emptyStaging(),
        stagedTable: null,
      };
      set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, paletteOpen: false }));
      return id;
    },

    openSavedQuery(query) {
      const open = get().tabs.find((t) => t.kind === 'query' && t.savedQueryId === query.id);
      if (open) get().selectTab(open.id);
      else get().newQueryTab(query.sql, query.name, query.id);
    },

    openTable(schema, table, filters) {
      const existing = get().tabs.find((t): t is TableTab => t.kind === 'table' && t.schema === schema && t.table === table);
      if (existing) {
        set({ activeTabId: existing.id, paletteOpen: false });
        if (filters) get().setRequest(existing.id, { filters, sort: existing.request.sort });
      } else {
        const id = `tab-${++tabCounter}`;
        const tab: TableTab = {
          kind: 'table',
          id,
          title: table,
          schema,
          table,
          sessionId: null,
          results: newResults(),
          request: { filters: filters ?? [], sort: [] },
          staging: emptyStaging(),
          selectedRow: null,
          selectedCol: 0,
          columnWidths: {},
          loadedAt: null,
        };
        set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, paletteOpen: false }));
        void get().loadTable(id);
      }
      set((s) => ({ sidebar: { ...s.sidebar, schema, expanded: `${schema}.${table}` } }));
    },

    async closeTab(id) {
      const tab = tabById(id);
      if (!tab) return;
      if (hasUnsavedChanges(tab)) {
        const n = countChanges(tab.staging).total;
        const ok = await get().askConfirm({
          title: `Close ${tab.title}?`,
          message: `${n} unsaved ${n === 1 ? 'change' : 'changes'} will be lost.`,
          confirmLabel: 'Discard and close',
          danger: true,
        });
        if (!ok) return;
      }
      const index = get().tabs.findIndex((t) => t.id === id);
      const remaining = get().tabs.filter((t) => t.id !== id);
      const next = get().activeTabId === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : get().activeTabId;
      set({ tabs: remaining, activeTabId: next, review: get().review?.tabId === id ? null : get().review });
      forgetEditor(id);
      if (tab.sessionId) void backend().sessionClose(tab.sessionId).catch(() => undefined);
    },

    selectTab(id) {
      set({ activeTabId: id, historyOpen: false });
    },

    cycleTab(direction) {
      const { tabs, activeTabId } = get();
      if (tabs.length < 2) return;
      const index = tabs.findIndex((t) => t.id === activeTabId);
      const next = tabs[(index + direction + tabs.length) % tabs.length];
      if (next) set({ activeTabId: next.id });
    },

    setSql(tabId, sql) {
      const tab = tabById(tabId);
      if (tab?.kind !== 'query' || tab.sql === sql) return;
      updateTab<QueryTab>(tabId, { sql, dirty: true });
    },

    async runSql(tabId, sql, base) {
      const tab = tabById(tabId);
      if (tab?.kind !== 'query') return;
      if (tab.results.running) return;
      if (sql.trim() === '') {
        get().showToast('There is nothing to run.');
        return;
      }
      const pending = countChanges(tab.staging).total;
      if (pending > 0) {
        const ok = await get().askConfirm({
          title: 'Run and discard the edits?',
          message: `${pending} unsaved ${pending === 1 ? 'edit' : 'edits'} in ${tab.title} will be lost when the result is replaced.`,
          confirmLabel: 'Discard and run',
          danger: true,
        });
        if (!ok) return;
        updateTab<QueryTab>(tabId, { staging: emptyStaging(), stagedTable: null });
      }
      updateTab<QueryTab>(tabId, { runBase: base });
      editorFor(tabId)?.showError(null);
      tab.results.begin();
      try {
        const sessionId = await ensureSession(tabId);
        if (tab.results.cancelRequested) {
          tab.results.fail({ kind: 'db', message: 'canceling statement due to user request', db: null, offset: null });
          return;
        }
        await backend().queryRun(sessionId, sql, (event) => tab.results.handle(event));
      } catch (e) {
        const error = payloadOf(e);
        tab.results.fail(error);
        forgetSessionIf(tabId, error);
      }
      const failure = tab.results.statements.find((s) => s.error?.offset != null)?.error ?? (tab.results.requestError?.offset != null ? tab.results.requestError : undefined);
      if (failure?.offset != null) editorFor(tabId)?.showError(base + failure.offset);
    },

    async runFromEditor(tabId, mode) {
      const tab = tabById(tabId);
      const editor = editorFor(tabId);
      if (tab?.kind !== 'query' || !editor) return;
      const selection = editor.getSelection();
      if (selection) return get().runSql(tabId, selection.text, selection.from);
      const text = editor.getText();
      if (mode === 'all') return get().runSql(tabId, text, 0);
      try {
        const span = await backend().statementAt(text, editor.getCaret());
        if (!span) {
          get().showToast('There is no statement at the cursor.');
          return;
        }
        return get().runSql(tabId, span.text, span.start);
      } catch (e) {
        get().showToast(payloadOf(e).message);
      }
    },

    async cancelRun(tabId) {
      const tab = tabById(tabId);
      if (!tab) return;
      const busy = () => tab.results.running || (get().review?.tabId === tabId && get().review?.saving === true);
      if (!busy()) return;

      tab.results.cancelRequested = true;
      tab.results.touch();
      for (let attempt = 0; attempt < 50 && busy(); attempt++) {
        const sessionId = tabById(tabId)?.sessionId;
        if (sessionId) {
          try {
            await backend().queryCancel(sessionId);
          } catch (e) {
            get().showToast(payloadOf(e).message);
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    },

    async fetchMore(tabId) {
      const tab = tabById(tabId);
      if (!tab?.sessionId) return;
      const statement = tab.results.shown;
      if (!statement || !statement.hasMore || statement.cursorId === null || statement.fetching) return;
      statement.fetching = true;
      tab.results.touch();
      try {
        await backend().queryFetchMore(tab.sessionId, statement.cursorId, (event) => tab.results.handle(event));
      } catch (e) {
        statement.fetching = false;
        tab.results.fail(payloadOf(e));
      }
    },

    async saveQuery(tabId, name) {
      const tab = tabById(tabId);
      const active = get().active;
      if (tab?.kind !== 'query' || !active) return;
      const title = (name ?? tab.title).trim();
      try {
        const saved = await backend().savedQuerySave({
          id: tab.savedQueryId ?? '',
          connectionId: active.connection.id,
          name: title,
          sql: tab.sql,
          updatedAt: 0,
        });
        updateTab<QueryTab>(tabId, { savedQueryId: saved.id, title: saved.name, dirty: false });
        get().showToast(`Saved ${saved.name}`);
      } catch (e) {
        get().showToast(payloadOf(e).message);
      }
    },

    async loadTable(tabId) {
      const tab = tableTab(tabId);
      if (!tab) return;
      tab.results.begin();
      try {
        const sessionId = await ensureSession(tabId);
        if (tab.results.cancelRequested) {
          tab.results.fail({ kind: 'db', message: 'canceling statement due to user request', db: null, offset: null });
          return;
        }
        await backend().tableOpen(sessionId, tab.schema, tab.table, tab.request, (event) => tab.results.handle(event));
        updateTab<TableTab>(tabId, { loadedAt: Date.now(), selectedRow: null });
      } catch (e) {
        const error = payloadOf(e);
        tab.results.fail(error);
        forgetSessionIf(tabId, error);
      }
    },

    setRequest(tabId, request) {
      updateTab<TableTab>(tabId, { request });
      void get().loadTable(tabId);
    },

    selectCell(tabId, row, col) {
      const tab = tableTab(tabId);
      if (!tab) return;
      updateTab<TableTab>(tabId, { selectedRow: row, ...(col !== undefined ? { selectedCol: col } : {}) });
    },

    setColumnWidth(tabId, column, width) {
      const tab = tableTab(tabId);
      if (tab) updateTab<TableTab>(tabId, { columnWidths: { ...tab.columnWidths, [column]: width } });
    },

    stageLoadedCell(tabId, loadedIndex, col, input) {
      const tab = tableTab(tabId);
      const row = tab?.results.shown?.store.rows[loadedIndex];
      if (!row) return;
      setStaging(tabId, (s, relation) => stageCell(s, relation, row, col, input));
    },

    stageResultEdit(tabId, schema, table, fn) {
      const tab = tabById(tabId);
      const relation = relationOf(get().active?.catalog, schema, table);
      if (tab?.kind !== 'query' || !relation) return;
      if (tab.stagedTable && (tab.stagedTable.schema !== schema || tab.stagedTable.table !== table) && countChanges(tab.staging).total > 0) {
        get().showToast(`Save or discard the edits to ${tab.stagedTable.schema}.${tab.stagedTable.table} before editing another table.`);
        return;
      }
      const staging = fn(tab.staging, relation);
      updateTab<QueryTab>(tabId, { staging, stagedTable: countChanges(staging).total > 0 ? { schema, table } : null });
    },

    stageInsertedCell(tabId, insertId, col, input) {
      setStaging(tabId, (s) => setInsertCell(s, insertId, col, input));
    },

    revertLoadedCell(tabId, loadedIndex, col) {
      const tab = tableTab(tabId);
      const row = tab?.results.shown?.store.rows[loadedIndex];
      if (!row) return;
      setStaging(tabId, (s, relation) => revertCell(s, rowKeyOf(relation, row), col));
    },

    toggleDeleteLoadedRow(tabId, loadedIndex) {
      const tab = tableTab(tabId);
      const row = tab?.results.shown?.store.rows[loadedIndex];
      if (!row) return;
      setStaging(tabId, (s, relation) => (s.deletes.has(rowKeyOf(relation, row)) ? unstageDelete(s, rowKeyOf(relation, row)) : stageDelete(s, relation, row)));
    },

    addRow(tabId) {
      const tab = tableTab(tabId);
      if (!tab) return;
      const { staging } = addInsert(tab.staging);
      updateTab<TableTab>(tabId, { staging, selectedRow: 0, selectedCol: 0 });
    },

    removeInsertedRow(tabId, insertId) {
      setStaging(tabId, (s) => removeInsert(s, insertId));
    },

    async discardChanges(tabId) {
      const tab = tabById(tabId);
      if (!tab) return;
      const n = countChanges(tab.staging).total;
      if (n === 0) return;
      const ok = await get().askConfirm({
        title: 'Discard all changes?',
        message: `${n} unsaved ${n === 1 ? 'change' : 'changes'} in ${tab.title} will be lost.`,
        confirmLabel: 'Discard changes',
        danger: true,
      });
      if (ok) updateTab(tabId, { staging: emptyStaging(), ...(tab.kind === 'query' ? { stagedTable: null } : {}) });
    },

    async reviewChanges(tabId) {
      const tab = stagingTab(tabId);
      const source = tab && sourceTable(tab);
      const active = get().active;
      const relation = tab && currentRelation(tab);
      if (!tab || !source || !active || !relation) return;
      const changes = toChanges(tab.staging, relation);
      if (changes.length === 0) return;
      set({ review: { tabId, changes, plan: null, planError: null, saving: false, outcome: null } });
      try {
        const plan = await backend().changesPreview(active.connection.id, source.schema, source.table, changes);
        set((s) => (s.review?.tabId === tabId ? { review: { ...s.review, plan } } : {}));
      } catch (e) {
        set((s) => (s.review?.tabId === tabId ? { review: { ...s.review, planError: payloadOf(e) } } : {}));
      }
    },

    async dropReviewChange(changeId) {
      const review = get().review;
      const tab = review && stagingTab(review.tabId);
      if (!review || !tab) return;
      const staging = dropChange(tab.staging, changeId);
      updateTab(tab.id, { staging, ...(tab.kind === 'query' && countChanges(staging).total === 0 ? { stagedTable: null } : {}) });
      if (countChanges(staging).total === 0) {
        set({ review: null });
        return;
      }
      await get().reviewChanges(tab.id);
    },

    async saveReviewed() {
      const review = get().review;
      const tab = review && stagingTab(review.tabId);
      const source = tab && sourceTable(tab);
      const relation = tab && currentRelation(tab);
      if (!review || !review.plan || !tab || !source || !relation || review.saving) return;
      set({ review: { ...review, saving: true, outcome: null } });
      try {
        const sessionId = await ensureSession(tab.id);
        const outcome = await backend().changesApply(sessionId, source.schema, source.table, review.changes, review.plan.hash);
        if (outcome.status === 'saved') {
          const patched = patchRowsAfterSave(tab, relation, outcome);
          if (tab.kind === 'table') updateTab<TableTab>(tab.id, { staging: emptyStaging(), selectedRow: null });
          else updateTab<QueryTab>(tab.id, { staging: emptyStaging(), stagedTable: null });
          set({ review: null });
          get().showToast(`Saved ${outcome.changes.length} ${outcome.changes.length === 1 ? 'change' : 'changes'} to ${source.table}`);
          if (!patched) {
            if (tab.kind === 'table') void get().loadTable(tab.id);
            else get().showToast(`Saved ${outcome.changes.length} ${outcome.changes.length === 1 ? 'change' : 'changes'} to ${source.table}. Run the query again to see the new values.`);
          }
        } else {
          set((s) => (s.review ? { review: { ...s.review, saving: false, outcome } } : {}));
        }
      } catch (e) {
        const error = payloadOf(e);
        forgetSessionIf(tab.id, error);
        set((s) => (s.review ? { review: { ...s.review, saving: false, outcome: { status: 'failed', changeId: null, error } } } : {}));
      }
    },

    async rebaseConflict() {
      const review = get().review;
      const tab = review && stagingTab(review.tabId);
      if (!review || !tab || review.outcome?.status !== 'conflict') return;
      const { changeId, current } = review.outcome;
      if (current && changeId.startsWith('u:')) {
        updateTab(tab.id, { staging: rebaseUpdate(tab.staging, changeId.slice(2), current) });
      } else {
        updateTab(tab.id, { staging: dropChange(tab.staging, changeId) });
      }
      const fresh = stagingTab(tab.id);
      if (!fresh || countChanges(fresh.staging).total === 0) {
        set({ review: null });
        return;
      }
      await get().reviewChanges(tab.id);
    },

    closeReview() {
      set({ review: null });
    },

    setSidebar(patch) {
      set((s) => ({ sidebar: { ...s.sidebar, ...patch } }));
    },
    setPalette(open) {
      set({ paletteOpen: open, pickerOpen: false, historyOpen: false });
    },
    setPicker(open) {
      set({ pickerOpen: open, paletteOpen: false, historyOpen: false });
    },
    setHistory(open) {
      set({ historyOpen: open, paletteOpen: false, pickerOpen: false });
    },
    toggleDetails() {
      set((s) => ({ detailsOpen: !s.detailsOpen }));
    },
    openConnectionDialog(editing) {
      set({ connectionDialog: { open: true, editing }, pickerOpen: false });
    },
    closeConnectionDialog() {
      set({ connectionDialog: { open: false, editing: null } });
    },
    setSavePrompt(tabId) {
      set({ savePromptFor: tabId });
    },
    askConfirm(request) {
      return new Promise<boolean>((resolve) => {
        get().confirmRequest?.resolve(false);
        set({ confirmRequest: { ...request, resolve } });
      });
    },
    answerConfirm(ok) {
      const request = get().confirmRequest;
      set({ confirmRequest: null });
      request?.resolve(ok);
    },
    showToast(message) {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toast: message });
      toastTimer = setTimeout(() => set({ toast: null }), 3500);
    },
  };
});

export function selectActiveTab(s: Pick<AppStore, 'tabs' | 'activeTabId'>): Tab | undefined {
  return s.tabs.find((t) => t.id === s.activeTabId);
}

export type { HistoryEntry };
