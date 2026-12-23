import { countChanges } from '../lib/staging';
import { useApp } from '../state/store';

export function TabStrip() {
  const tabs = useApp((s) => s.tabs);
  const activeId = useApp((s) => s.activeTabId);
  const select = useApp((s) => s.selectTab);
  const close = useApp((s) => s.closeTab);
  const newTab = useApp((s) => s.newQueryTab);

  return (
    <div className="tabs" role="tablist" aria-label="Open tabs">
      {tabs.map((tab) => {
        const edits = tab.kind === 'table' ? countChanges(tab.staging).total : 0;
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            className={`tab${active ? ' active' : ''}`}
            onClick={() => select(tab.id)}
            onAuxClick={(e) => e.button === 1 && void close(tab.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                select(tab.id);
              }
            }}
          >
            <span>{tab.kind === 'query' && tab.dirty && tab.savedQueryId ? `${tab.title} •` : tab.title}</span>
            {edits > 0 && <span className="edits">{edits} {edits === 1 ? 'edit' : 'edits'}</span>}
            <button
              className="tab-close"
              aria-label={`Close ${tab.title}`}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                void close(tab.id);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
      <button className="tab-new" aria-label="New query tab" title="New query tab (⌘T)" onClick={() => newTab()}>
        +
      </button>
    </div>
  );
}
