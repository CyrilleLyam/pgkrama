import { describe, expect, it } from 'vitest';
import type { ErrorPayload, QueryEvent } from '../api/types';
import { ResultSet } from './results';

const done = (over: Partial<Extract<QueryEvent, { event: 'statementDone' }>> = {}): QueryEvent => ({
  event: 'statementDone', index: 0, verb: 'SELECT', commandRows: 0, rowsReturned: 0, hasMore: false, cursorId: null,
  truncated: false, firstPageMs: 5, elapsedMs: 7, txStatus: 'idle', ...over,
});
const dbError = (message: string): ErrorPayload => ({ kind: 'db', message, db: null, offset: 3 });

function run(events: QueryEvent[]): ResultSet {
  const rs = new ResultSet();
  rs.begin();
  for (const e of events) rs.handle(e);
  return rs;
}

describe('ResultSet', () => {
  it('builds a result from the event stream', () => {
    const rs = run([
      { event: 'statementStart', index: 0, verb: 'SELECT' },
      { event: 'columns', index: 0, columns: [{ name: 'id', typeName: 'int8', typeOid: 20, tableOid: 0, columnId: 0 }] },
      { event: 'rows', index: 0, rows: [['1'], ['2']] },
      { event: 'rows', index: 0, rows: [['3']] },
      done({ commandRows: 3, rowsReturned: 3, hasMore: true, cursorId: 7 }),
      { event: 'scriptDone', statements: 1, failed: false, elapsedMs: 9, txStatus: 'inTransaction' },
    ]);
    const s = rs.shown!;
    expect(s.store.length).toBe(3);
    expect(s.hasResultSet).toBe(true);
    expect([s.status, s.hasMore, s.cursorId, s.firstPageMs]).toEqual(['done', true, 7, 5]);
    expect(rs.running).toBe(false);
    expect(rs.txStatus).toBe('inTransaction');
    expect(rs.elapsedMs).toBe(9);
  });

  it('shows the last statement that returned rows', () => {
    const rs = run([
      { event: 'statementStart', index: 0, verb: 'SELECT' },
      { event: 'columns', index: 0, columns: [{ name: 'a', typeName: 'int4', typeOid: 23, tableOid: 0, columnId: 0 }] },
      done(),
      { event: 'statementStart', index: 1, verb: 'UPDATE' },
      done({ index: 1, verb: 'UPDATE', commandRows: 3 }),
    ]);
    expect(rs.statements).toHaveLength(2);
    expect(rs.shown!.index).toBe(0);
    expect(rs.statements[1]!.commandRows).toBe(3);
  });

  it('fetches further pages into the same statement', () => {
    const rs = run([
      { event: 'statementStart', index: 0, verb: 'SELECT' },
      { event: 'columns', index: 0, columns: [{ name: 'a', typeName: 'int4', typeOid: 23, tableOid: 0, columnId: 0 }] },
      { event: 'rows', index: 0, rows: [['1']] },
      done({ hasMore: true, cursorId: 4 }),
    ]);
    const s = rs.shown!;
    s.fetching = true;
    rs.handle({ event: 'rows', index: 0, rows: [['2'], ['3']] });
    rs.handle({ event: 'pageDone', index: 0, rowsReturned: 2, hasMore: false, cursorId: null, elapsedMs: 3, txStatus: 'idle' });
    expect(s.store.length).toBe(3);
    expect([s.fetching, s.hasMore, s.cursorId, s.elapsedMs]).toEqual([false, false, null, 10]);
    expect(rs.txStatus).toBe('idle');
  });

  it('marks the failing statement and keeps its rows', () => {
    const rs = run([
      { event: 'statementStart', index: 0, verb: 'SELECT' },
      { event: 'columns', index: 0, columns: [{ name: 'a', typeName: 'int4', typeOid: 23, tableOid: 0, columnId: 0 }] },
      { event: 'rows', index: 0, rows: [['1'], ['2']] },
      { event: 'error', index: 0, error: dbError('division by zero') },
      { event: 'scriptDone', statements: 2, failed: true, elapsedMs: 4, txStatus: 'idle' },
    ]);
    const s = rs.statements[0]!;
    expect(s.status).toBe('error');
    expect(s.error?.message).toBe('division by zero');
    expect(s.store.length).toBe(2);
    expect(rs.failed).toBe(true);
  });

  it('treats a closed cursor as the end of the rows, not as a failure', () => {
    const rs = run([
      { event: 'statementStart', index: 0, verb: 'SELECT' },
      { event: 'columns', index: 0, columns: [{ name: 'a', typeName: 'int4', typeOid: 23, tableOid: 0, columnId: 0 }] },
      { event: 'rows', index: 0, rows: [['1']] },
      done({ hasMore: true, cursorId: 9 }),
    ]);
    const s = rs.shown!;
    s.fetching = true;
    rs.handle({ event: 'error', index: 0, error: { kind: 'cursorClosed', message: 'closed', db: null, offset: null } });
    expect([s.hasMore, s.cursorId, s.fetching, s.cursorLost, s.status]).toEqual([false, null, false, true, 'done']);
    expect(rs.failed).toBe(false);
  });

  it('keeps an error that belongs to no statement', () => {
    const rs = run([{ event: 'error', index: 0, error: { kind: 'invalid', message: 'COPY is not supported', db: null, offset: null } }]);
    expect(rs.requestError?.message).toBe('COPY is not supported');
    expect(rs.failed).toBe(true);
  });

  it('collects notices and resets on a new run', () => {
    const rs = run([
      { event: 'notice', notice: { severity: 'NOTICE', code: '00000', message: 'hello 42' } },
      { event: 'statementStart', index: 0, verb: 'DO' },
    ]);
    expect(rs.notices).toHaveLength(1);
    rs.begin();
    expect(rs.notices).toHaveLength(0);
    expect(rs.statements).toHaveLength(0);
    expect(rs.running).toBe(true);
  });

  it('can fail a whole run when the call itself fails', () => {
    const rs = run([{ event: 'statementStart', index: 0, verb: 'SELECT' }]);
    rs.fail({ kind: 'closed', message: 'connection lost', db: null, offset: null });
    expect(rs.running).toBe(false);
    expect(rs.statements[0]!.status).toBe('error');
    expect(rs.requestError?.kind).toBe('closed');
  });

  it('notifies subscribers', () => {
    const rs = new ResultSet();
    let calls = 0;
    rs.subscribe(() => calls++);
    rs.begin();
    rs.handle({ event: 'notice', notice: { severity: 'NOTICE', code: '', message: 'x' } });
    expect(calls).toBe(2);
    expect(rs.getVersion()).toBe(2);
  });
});
