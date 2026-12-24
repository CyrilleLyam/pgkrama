import { useEffect, useRef, useState } from 'react';
import type { CatalogColumn, CellInput } from '../api/types';

interface CellEditorProps {
  column: CatalogColumn;
  initial: string | null;
  typed?: string;
  onCommit(input: CellInput, move?: 'right' | 'down'): void;
  onCancel(): void;
}

export function CellEditor({ column, initial, typed, onCommit, onCancel }: CellEditorProps) {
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
