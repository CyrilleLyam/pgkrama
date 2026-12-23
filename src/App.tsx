import { useEffect } from 'react';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ConnectionDialog } from './components/ConnectionDialog';
import { CommandPalette, ConnectionPicker, HistoryPopover, SaveQueryDialog, Welcome } from './components/Overlays';
import { QueryView } from './components/QueryView';
import { ReviewDialog } from './components/ReviewDialog';
import { Sidebar } from './components/Sidebar';
import { TabStrip } from './components/TabStrip';
import { TableView } from './components/TableView';
import { Toast } from './components/Toast';
import { Toolbar } from './components/Toolbar';
import { shortcutKey } from './lib/keys';
import { selectActiveTab, useApp } from './state/store';

function useShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      const s = useApp.getState();
      if (!s.active) return;
      const tab = selectActiveTab(s);
      const handled = (): void => e.preventDefault();
      const key = shortcutKey(e);

      if (e.shiftKey && (key === '[' || key === '{')) return handled(), s.cycleTab(-1);
      if (e.shiftKey && (key === ']' || key === '}')) return handled(), s.cycleTab(1);
      if (e.shiftKey) return;

      switch (key) {
        case 'p':
          return handled(), s.setPalette(!s.paletteOpen);
        case 't':
          return handled(), void s.newQueryTab();
        case 'w':
          return handled(), void (tab && s.closeTab(tab.id));
        case 's':
          handled();
          if (tab?.kind === 'table') void s.reviewChanges(tab.id);
          else if (tab?.kind === 'query') {
            if (tab.savedQueryId) void s.saveQuery(tab.id);
            else s.setSavePrompt(tab.id);
          }
          return;
        case 'i':
          if (tab?.kind === 'table') return handled(), s.addRow(tab.id);
          return;
        case 'r':
          if (tab?.kind === 'table') return handled(), void s.loadTable(tab.id);
          return;
        case '.':
          if (tab) return handled(), void s.cancelRun(tab.id);
          return;
        default:
          if (/^[1-9]$/.test(key)) {
            const target = s.tabs[Number(key) - 1];
            if (target) return handled(), s.selectTab(target.id);
          }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

export function App() {
  const ready = useApp((s) => s.ready);
  const active = useApp((s) => s.active);
  const tab = useApp(selectActiveTab);
  useShortcuts();

  useEffect(() => {
    void useApp.getState().init();
  }, []);

  return (
    <div className="app">
      <Toolbar />
      {!ready ? null : !active ? (
        <Welcome />
      ) : (
        <div className="body">
          <Sidebar />
          <main className="main">
            <TabStrip />
            {tab?.kind === 'query' && <QueryView key={tab.id} tab={tab} />}
            {tab?.kind === 'table' && <TableView key={tab.id} tab={tab} />}
            {!tab && <div className="result-empty">Open a table from the sidebar, or press ⌘T for a new query.</div>}
          </main>
        </div>
      )}
      <ConnectionPicker />
      <HistoryPopover />
      <CommandPalette />
      <ConnectionDialog />
      <ReviewDialog />
      <SaveQueryDialog />
      <ConfirmDialog />
      <Toast />
    </div>
  );
}
