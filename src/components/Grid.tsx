import { useVirtualizer } from '@tanstack/react-virtual';
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from 'react';

export const ROW_HEIGHT = 28;
const ROW_NUMBER_WIDTH = 52;
const NEAR_END = 60;
const MIN_COLUMN_WIDTH = 48;

export interface GridColumn {
  key: string;
  name: string;
  typeName?: string;
  width: number;
  numeric: boolean;
  sort?: 'asc' | 'desc' | null;
  sortable?: boolean;
}

export interface CellContent {
  text: string | null;
  defaultText?: string;
  edited?: boolean;
}

export interface RowModel {
  label: string;
  state: 'added' | 'deleted' | null;
  cell(col: number): CellContent;
}

interface GridProps {
  columns: GridColumn[];
  rowCount: number;
  version: number;
  row(index: number): RowModel;
  selectedRow: number | null;
  selectedCol: number | null;
  editing: { row: number; col: number } | null;
  renderEditor?: (row: number, col: number) => ReactNode;
  onSelect(row: number, col: number): void;
  onActivate?(row: number, col: number): void;
  onHeaderClick?(col: number): void;
  onResize?(col: number, width: number): void;
  onNearEnd?(): void;
  onKey?(e: KeyboardEvent<HTMLDivElement>): boolean;
  empty?: ReactNode;
  label: string;
}

export function Grid(props: GridProps) {
  const {
    columns, rowCount, version, row, selectedRow, selectedCol, editing, renderEditor, onSelect, onActivate,
    onHeaderClick, onResize, onNearEnd, onKey, empty, label,
  } = props;
  const scroller = useRef<HTMLDivElement>(null);

  const [available, setAvailable] = useState(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setAvailable(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const base = columns.reduce((sum, c) => sum + c.width, 0);
  const spare = Math.max(0, available - ROW_NUMBER_WIDTH - base);
  const widths = columns.map((c) => (base > 0 ? c.width + (spare * c.width) / base : c.width));
  const totalWidth = ROW_NUMBER_WIDTH + widths.reduce((sum, w) => sum + w, 0);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();
  const lastVisible = items.length > 0 ? items[items.length - 1]!.index : -1;

  useEffect(() => {
    if (rowCount > 0 && lastVisible >= rowCount - NEAR_END) onNearEnd?.();
  }, [lastVisible, rowCount, version, onNearEnd]);

  useEffect(() => {
    if (selectedRow !== null) virtualizer.scrollToIndex(selectedRow, { align: 'auto' });
  }, [selectedRow, virtualizer]);

  const locate = (target: EventTarget | null): { row: number; col: number } | null => {
    const cell = (target as HTMLElement | null)?.closest<HTMLElement>('[data-col]');
    const rowEl = cell?.closest<HTMLElement>('[data-row]');
    if (!cell || !rowEl) return null;
    return { row: Number(rowEl.dataset.row), col: Number(cell.dataset.col) };
  };

  const onMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.cell-editor')) return;
    const at = locate(e.target);
    if (at) onSelect(at.row, at.col);
  };

  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const at = locate(e.target);
    if (at) onActivate?.(at.row, at.col);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    if (e.target !== e.currentTarget && (e.target as HTMLElement).closest('.cell-editor')) return;
    const row = selectedRow ?? -1;
    const col = selectedCol ?? 0;
    const page = Math.max(1, items.length - 2);
    const move = (r: number, c: number) => {
      e.preventDefault();
      if (rowCount === 0) return;
      onSelect(Math.max(0, Math.min(rowCount - 1, r)), Math.max(0, Math.min(columns.length - 1, c)));
    };
    if (e.metaKey && e.key === 'ArrowUp') return move(0, col);
    if (e.metaKey && e.key === 'ArrowDown') return move(rowCount - 1, col);
    switch (e.key) {
      case 'ArrowUp': return move(row - 1, col);
      case 'ArrowDown': return move(row + 1, col);
      case 'ArrowLeft': return move(row, col - 1);
      case 'ArrowRight': return move(row, col + 1);
      case 'PageUp': return move(row - page, col);
      case 'PageDown': return move(row + page, col);
      case 'Home': return move(row, 0);
      case 'End': return move(row, columns.length - 1);
      case 'Enter':
        if (selectedRow !== null) {
          e.preventDefault();
          onActivate?.(selectedRow, col);
        }
        return;
      default:
        if (onKey?.(e)) e.preventDefault();
    }
  };

  const startResize = (col: number, e: PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = widths[col]!;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: globalThis.PointerEvent) => onResize?.(col, Math.max(MIN_COLUMN_WIDTH, startWidth + ev.clientX - startX));
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };

  return (
    <div
      ref={scroller}
      className="grid"
      role="grid"
      aria-label={label}
      aria-rowcount={rowCount + 1}
      aria-colcount={columns.length + 1}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === e.currentTarget && selectedRow === null && rowCount > 0) onSelect(0, 0);
      }}
    >
      <div className="grid-head" role="row" style={{ width: totalWidth }}>
        <div className="grid-hcell" role="columnheader" aria-label="Row" style={{ width: ROW_NUMBER_WIDTH, position: 'sticky', left: 0, zIndex: 4 }} />
        {columns.map((c, i) => (
          <div
            key={c.key}
            role="columnheader"
            aria-sort={c.sort === 'asc' ? 'ascending' : c.sort === 'desc' ? 'descending' : undefined}
            className={`grid-hcell${c.sortable ? ' sortable' : ''}`}
            style={{ width: widths[i], textAlign: c.numeric ? 'right' : 'left' }}
            title={c.typeName ? `${c.name} (${c.typeName})` : c.name}
            onClick={c.sortable ? () => onHeaderClick?.(i) : undefined}
          >
            {c.name}
            {c.sort === 'asc' ? ' ↑' : c.sort === 'desc' ? ' ↓' : ''}
            {onResize && <span className="resize" aria-hidden="true" onPointerDown={(e) => startResize(i, e)} onClick={(e) => e.stopPropagation()} />}
          </div>
        ))}
      </div>

      {rowCount === 0 ? (
        <div className="grid-empty">{empty}</div>
      ) : (
        <div className="grid-body" style={{ height: virtualizer.getTotalSize(), width: totalWidth }} onMouseDown={onMouseDown} onDoubleClick={onDoubleClick}>
          {items.map((item) => {
            const model = row(item.index);
            const selected = item.index === selectedRow;
            const classes = ['grid-row', selected ? 'selected' : '', model.state ?? ''].filter(Boolean).join(' ');
            return (
              <div key={item.index} role="row" aria-rowindex={item.index + 2} aria-selected={selected} className={classes} data-row={item.index} style={{ transform: `translateY(${item.start}px)`, width: totalWidth }}>
                <div className="grid-cell rn" role="rowheader" style={{ width: ROW_NUMBER_WIDTH }}>
                  {model.label}
                </div>
                {columns.map((c, ci) => {
                  const content = model.cell(ci);
                  const isEditing = editing?.row === item.index && editing.col === ci;
                  const focus = selected && selectedCol === ci && !isEditing;
                  const cls = ['grid-cell', c.numeric ? 'num' : '', content.edited ? 'edited' : '', focus ? 'focus' : '', isEditing ? 'editing' : ''].filter(Boolean).join(' ');
                  return (
                    <div key={c.key} role="gridcell" className={cls} data-col={ci} style={{ width: widths[ci] }}>
                      {isEditing && renderEditor ? (
                        renderEditor(item.index, ci)
                      ) : content.defaultText !== undefined ? (
                        <span className="default">{content.defaultText}</span>
                      ) : content.text === null ? (
                        <span className="null">NULL</span>
                      ) : (
                        content.text
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function fitColumns(names: string[], sample: (string | null)[][]): number[] {
  return names.map((name, i) => {
    let longest = name.length;
    for (const row of sample) {
      const v = row[i];
      if (v !== null && v !== undefined && v.length > longest) longest = v.length;
    }
    return Math.max(80, Math.min(420, Math.round(longest * 7.4) + 28));
  });
}
