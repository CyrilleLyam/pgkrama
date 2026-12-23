import { useSyncExternalStore } from 'react';
import type { Row } from '../api/types';

type Listener = () => void;

function schedule(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else setTimeout(fn, 0);
}

export class RowStore {
  rows: Row[] = [];
  private version = 0;
  private listeners = new Set<Listener>();
  private scheduled = false;

  get length(): number {
    return this.rows.length;
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  append(batch: readonly Row[]): void {
    for (const row of batch) this.rows.push(row);
    this.touch();
  }

  clear(): void {
    this.rows = [];
    this.touch();
  }

  replaceAt(index: number, row: Row): void {
    if (index < 0 || index >= this.rows.length) return;
    this.rows[index] = row;
    this.touch();
  }

  insertAt(index: number, row: Row): void {
    this.rows.splice(Math.max(0, Math.min(index, this.rows.length)), 0, row);
    this.touch();
  }

  removeAt(index: number): void {
    if (index < 0 || index >= this.rows.length) return;
    this.rows.splice(index, 1);
    this.touch();
  }

  indexWhere(predicate: (row: Row) => boolean): number {
    return this.rows.findIndex(predicate);
  }

  flush(): void {
    this.scheduled = false;
    for (const listener of [...this.listeners]) listener();
  }

  private touch(): void {
    this.version++;
    if (this.scheduled) return;
    this.scheduled = true;
    schedule(() => {
      if (this.scheduled) this.flush();
    });
  }
}

export function useRowStore(store: RowStore): number {
  return useSyncExternalStore(store.subscribe, store.getVersion);
}
