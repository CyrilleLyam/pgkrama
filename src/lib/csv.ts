import type { Cell, Row } from '../api/types';

function csvField(cell: Cell): string {
  if (cell === null) return '';
  if (cell === '') return '""';
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

export function toCsv(columns: string[], rows: Row[]): string {
  const lines = [columns.map((c) => csvField(c === '' ? '""' : c)).join(',')];
  for (const row of rows) lines.push(row.map(csvField).join(','));
  return lines.join('\r\n') + '\r\n';
}

export function toTsv(rows: Row[]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          if (cell === null) return '';
          return /[\t\r\n"]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
        })
        .join('\t'),
    )
    .join('\n');
}
