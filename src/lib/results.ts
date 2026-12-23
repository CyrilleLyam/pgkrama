import { useSyncExternalStore } from 'react';
import type { ColumnInfo, ErrorPayload, Notice, QueryEvent, TxStatus } from '../api/types';
import { RowStore } from './rowStore';

export type StatementStatus = 'running' | 'done' | 'error';

export class StatementResult {
  readonly store = new RowStore();
  columns: ColumnInfo[] = [];
  status: StatementStatus = 'running';
  commandRows = 0;
  hasMore = false;
  cursorId: number | null = null;
  truncated = false;
  fetching = false;
  firstPageMs = 0;
  elapsedMs = 0;
  error: ErrorPayload | null = null;
  cursorLost = false;

  constructor(
    readonly index: number,
    public verb: string,
  ) {}

  get hasResultSet(): boolean {
    return this.columns.length > 0;
  }
}

export class ResultSet {
  statements: StatementResult[] = [];
  notices: Notice[] = [];
  txStatus: TxStatus = 'unknown';
  running = false;
  cancelRequested = false;
  failed = false;
  elapsedMs = 0;
  requestError: ErrorPayload | null = null;

  private version = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private changed(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  begin(): void {
    this.statements = [];
    this.notices = [];
    this.failed = false;
    this.requestError = null;
    this.cancelRequested = false;
    this.elapsedMs = 0;
    this.running = true;
    this.changed();
  }

  touch(): void {
    this.changed();
  }

  applySessionStatus(txStatus: TxStatus, cursorClosed: boolean): void {
    this.txStatus = txStatus;
    if (cursorClosed) {
      for (const s of this.statements) {
        if (s.hasMore) {
          s.hasMore = false;
          s.cursorId = null;
          s.cursorLost = true;
        }
      }
    }
    this.changed();
  }

  fail(error: ErrorPayload): void {
    this.running = false;
    this.failed = true;
    this.requestError = error;
    for (const s of this.statements) if (s.status === 'running') s.status = 'error';
    this.changed();
  }

  get shown(): StatementResult | undefined {
    for (let i = this.statements.length - 1; i >= 0; i--) {
      const s = this.statements[i]!;
      if (s.hasResultSet) return s;
    }
    return this.statements[this.statements.length - 1];
  }

  private statement(index: number): StatementResult | undefined {
    return this.statements.find((s) => s.index === index);
  }

  handle(event: QueryEvent): void {
    switch (event.event) {
      case 'statementStart':
        this.statements.push(new StatementResult(event.index, event.verb));
        break;
      case 'columns': {
        const s = this.statement(event.index);
        if (s) s.columns = event.columns;
        break;
      }
      case 'rows':
        this.statement(event.index)?.store.append(event.rows);
        return;
      case 'statementDone': {
        const s = this.statement(event.index);
        if (!s) break;
        s.status = 'done';
        s.verb = event.verb;
        s.commandRows = event.commandRows;
        s.hasMore = event.hasMore;
        s.cursorId = event.cursorId;
        s.truncated = event.truncated;
        s.firstPageMs = event.firstPageMs;
        s.elapsedMs = event.elapsedMs;
        this.txStatus = event.txStatus;
        break;
      }
      case 'pageDone': {
        const s = this.statement(event.index);
        if (!s) break;
        s.fetching = false;
        s.hasMore = event.hasMore;
        s.cursorId = event.cursorId;
        s.elapsedMs += event.elapsedMs;
        this.txStatus = event.txStatus;
        break;
      }
      case 'error': {
        const s = this.statement(event.index);
        if (event.error.kind === 'cursorClosed') {
          const open = s ?? [...this.statements].reverse().find((x) => x.hasMore || x.fetching);
          if (open) {
            open.fetching = false;
            open.hasMore = false;
            open.cursorId = null;
            open.cursorLost = true;
          }
          break;
        }
        if (s) {
          s.status = 'error';
          s.fetching = false;
          s.error = event.error;
        } else {
          this.requestError = event.error;
        }
        this.failed = true;
        break;
      }
      case 'notice':
        this.notices.push(event.notice);
        break;
      case 'scriptDone':
        this.running = false;
        this.failed = this.failed || event.failed;
        this.elapsedMs = event.elapsedMs;
        this.txStatus = event.txStatus;
        break;
    }
    this.changed();
  }
}

export function useResultSet(results: ResultSet): number {
  return useSyncExternalStore(results.subscribe, results.getVersion);
}
