import { useMemo } from 'react';
import type { Relation } from '../api/types';
import { fuzzyScore } from '../lib/fuzzy';
import { selectActiveTab, useApp } from '../state/store';

function typeLabel(column: Relation['columns'][number]): string {
  return column.isPrimaryKey ? `key, ${column.typeKind === 'enum' ? 'enum' : column.typeName}` : column.typeKind === 'enum' ? 'enum' : column.typeName;
}

function Item({ relation, active, expanded, onOpen }: { relation: Relation; active: boolean; expanded: boolean; onOpen: () => void }) {
  return (
    <>
      <button className={`nav-item${active ? ' active' : ''}`} onClick={onOpen} title={`${relation.schema}.${relation.name}`}>
        {relation.name}
      </button>
      {expanded && (
        <div className="nav-columns" aria-label={`Columns of ${relation.name}`}>
          {relation.columns.map((c) => (
            <div key={c.name}>
              <span>{c.name}</span>
              <span className={`type${c.isPrimaryKey ? ' key' : ''}`}>{typeLabel(c)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function Sidebar() {
  const active = useApp((s) => s.active);
  const sidebar = useApp((s) => s.sidebar);
  const setSidebar = useApp((s) => s.setSidebar);
  const openTable = useApp((s) => s.openTable);
  const tab = useApp(selectActiveTab);
  const catalog = active?.catalog;

  const { tables, views } = useMemo(() => {
    const inSchema = (catalog?.relations ?? []).filter((r) => r.schema === sidebar.schema && (sidebar.filter.trim() === '' || fuzzyScore(sidebar.filter, r.name) !== null));
    const isView = (r: Relation) => r.kind === 'view' || r.kind === 'materializedView';
    return { tables: inSchema.filter((r) => !isView(r)), views: inSchema.filter(isView) };
  }, [catalog, sidebar.schema, sidebar.filter]);

  if (!catalog) return null;
  const openName = tab?.kind === 'table' ? `${tab.schema}.${tab.table}` : null;
  const user = catalog.schemas.filter((s) => !s.system);
  const system = catalog.schemas.filter((s) => s.system);

  return (
    <nav className="sidebar" aria-label="Schema browser">
      <div className="controls">
        <label htmlFor="schema">Schema</label>
        <select id="schema" className="select" value={sidebar.schema} onChange={(e) => setSidebar({ schema: e.target.value, filter: '' })}>
          {user.map((s) => (
            <option key={s.name}>{s.name}</option>
          ))}
          {system.length > 0 && (
            <optgroup label="System">
              {system.map((s) => (
                <option key={s.name}>{s.name}</option>
              ))}
            </optgroup>
          )}
        </select>
        <input className="input" aria-label="Filter tables" placeholder="Filter tables" value={sidebar.filter} onChange={(e) => setSidebar({ filter: e.target.value })} />
      </div>
      <div>
        <div className="group-title">Tables</div>
        {tables.length === 0 && <div className="empty-note">{sidebar.filter ? 'No tables match.' : 'No tables in this schema.'}</div>}
        {tables.map((r) => {
          const name = `${r.schema}.${r.name}`;
          return (
            <Item
              key={r.oid}
              relation={r}
              active={openName === name}
              expanded={sidebar.expanded === name}
              onOpen={() => (openName === name ? setSidebar({ expanded: sidebar.expanded === name ? null : name }) : openTable(r.schema, r.name))}
            />
          );
        })}
      </div>
      {(views.length > 0 || sidebar.filter === '') && (
        <div>
          <div className="group-title">Views</div>
          {views.length === 0 && <div className="empty-note">No views in this schema.</div>}
          {views.map((r) => {
            const name = `${r.schema}.${r.name}`;
            return (
              <Item
                key={r.oid}
                relation={r}
                active={openName === name}
                expanded={sidebar.expanded === name}
                onOpen={() => (openName === name ? setSidebar({ expanded: sidebar.expanded === name ? null : name }) : openTable(r.schema, r.name))}
              />
            );
          })}
        </div>
      )}
    </nav>
  );
}
