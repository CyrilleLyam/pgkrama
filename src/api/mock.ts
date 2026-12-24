import { type Backend, BackendError, type EventHandler } from './backend';
import { ORDER_ROWS, TOP_CUSTOMERS, sampleCatalog, sampleConnection } from './fixtures';
import type {
  ApplyOutcome, Catalog, Cell, Change, ColumnInfo, ConnectionInput, ErrorPayload, HistoryEntry, Plan, Relation, Row,
  SavedConnection, SavedQuery, StatementSpan, TableRequest, TxStatus,
} from './types';

const PAGE = 1000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fail(message: string, extra: Partial<ErrorPayload> = {}): never {
  throw new BackendError({ kind: 'internal', message, db: null, offset: null, ...extra });
}

function dbError(code: string, message: string, position: number | null = null): ErrorPayload {
  return {
    kind: 'db',
    message,
    offset: position === null ? null : position - 1,
    db: { severity: 'ERROR', code, message, detail: null, hint: null, position, schema: null, table: null, column: null, constraint: null, context: null },
  };
}

interface Session {
  connectionId: string;
  cursor: { rows: Row[]; pos: number; index: number } | null;
  cancelled: boolean;
  running: boolean;
  tx: TxStatus;
  nextCursor: number;
}

function sqlLiteral(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

function split(sql: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i <= sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ';' || i === sql.length) {
      const text = sql.slice(start, i);
      const trimmed = text.trim();
      if (trimmed) {
        const lead = text.length - text.trimStart().length;
        out.push({ text: trimmed, start: start + lead, end: start + lead + trimmed.length });
      }
      start = i + 1;
    }
  }
  return out;
}

export function mockBackend(): Backend {
  let connections: SavedConnection[] = [
    sampleConnection(),
    sampleConnection({ id: 'conn-local', name: 'scratch', environment: 'local', hasPassword: false, config: { host: 'localhost', port: 5432, database: 'scratch', user: 'postgres', sslMode: 'disable', sslRootCert: null, readOnly: false } }),
    sampleConnection({ id: 'conn-bad', name: 'unreachable', environment: 'staging', config: { host: 'unreachable.invalid', port: 5432, database: 'x', user: 'app', sslMode: 'verify-full', sslRootCert: null, readOnly: false } }),
  ];
  const catalog: Catalog = sampleCatalog();
  const orders: Row[] = ORDER_ROWS.map((r) => [...r]);
  const sessions = new Map<string, Session>();
  const history: HistoryEntry[] = [];
  let queries: SavedQuery[] = [{ id: 'sq-1', connectionId: null, name: 'Top customers.sql', sql: 'select c.name, c.country, count(*) as orders\nfrom orders o join customers c on c.id = o.customer_id\ngroup by c.id;', updatedAt: 0 }];
  let counter = 0;
  let sessionDelay = 0;
  let runStartDelay = 0;
  let copyFails = false;
  const statusHandlers = new Set<(e: { sessionId: string; txStatus: TxStatus; cursorOpen: boolean; reason: string }) => void>();

  const session = (id: string): Session => sessions.get(id) ?? fail('This tab\'s session has ended. Reopen the tab.', { kind: 'invalid' });
  const relation = (schema: string, name: string): Relation => catalog.relations.find((r) => r.schema === schema && r.name === name) ?? fail(`${schema}.${name} is not in the catalog.`, { kind: 'invalid' });

  const synthetic = (rel: Relation, n = 3000): Row[] =>
    Array.from({ length: n }, (_, i) =>
      rel.columns.map((c): Cell => {
        if (c.name === 'id' || c.name === 'oid') return String(i + 1);
        if (c.typeName.startsWith('int') || c.typeName === 'numeric') return String(((i * 7) % 500) + 1);
        if (c.typeName === 'timestamptz') return `2026-12-${String((i % 28) + 1).padStart(2, '0')} 10:00:00+07`;
        if (c.typeName === 'date') return `2026-12-${String((i % 28) + 1).padStart(2, '0')}`;
        return i % 9 === 0 ? null : `${c.name} ${i + 1}`;
      }),
    );

  const columnsOf = (rel: Relation): ColumnInfo[] => rel.columns.map((c) => ({ name: c.name, typeName: c.typeName, typeOid: 0, tableOid: rel.oid, columnId: c.num }));

  async function stream(sessionId: string, index: number, columns: ColumnInfo[], rows: Row[], verb: string, onEvent: EventHandler, started: number) {
    const s = session(sessionId);
    onEvent({ event: 'statementStart', index, verb });
    onEvent({ event: 'columns', index, columns });
    s.cursor = null;
    const first = rows.slice(0, PAGE);
    for (let i = 0; i < first.length; i += 250) onEvent({ event: 'rows', index, rows: first.slice(i, i + 250).map((r) => [...r]) });
    const hasMore = rows.length > PAGE;
    if (hasMore) s.cursor = { rows, pos: PAGE, index };
    onEvent({
      event: 'statementDone', index, verb, commandRows: first.length, rowsReturned: first.length, hasMore, cursorId: hasMore ? ++s.nextCursor : null,
      truncated: false, firstPageMs: Math.round(performance.now() - started), elapsedMs: Math.round(performance.now() - started), txStatus: hasMore ? 'inTransaction' : s.tx,
    });
  }

  function operandIndex(rel: Relation, name: string): number {
    return rel.columns.findIndex((c) => c.name === name);
  }

  function applyRequest(rel: Relation, rows: Row[], request: TableRequest): Row[] {
    let out = rows;
    for (const f of request.filters) {
      const i = operandIndex(rel, f.column);
      const v = f.value ?? '';
      out = out.filter((r) => {
        const cell = r[i] ?? null;
        const num = Number(cell);
        switch (f.op) {
          case 'eq': return cell === v;
          case 'ne': return cell !== v;
          case 'lt': return cell !== null && (Number.isNaN(num) ? cell < v : num < Number(v));
          case 'le': return cell !== null && (Number.isNaN(num) ? cell <= v : num <= Number(v));
          case 'gt': return cell !== null && (Number.isNaN(num) ? cell > v : num > Number(v));
          case 'ge': return cell !== null && (Number.isNaN(num) ? cell >= v : num >= Number(v));
          case 'contains': return cell !== null && cell.toLowerCase().includes(v.toLowerCase());
          case 'startsWith': return cell !== null && cell.toLowerCase().startsWith(v.toLowerCase());
          case 'isNull': return cell === null;
          case 'notNull': return cell !== null;
        }
      });
    }
    const sort = request.sort[0];
    if (sort) {
      const i = operandIndex(rel, sort.column);
      out = [...out].sort((a, b) => {
        const x = a[i] ?? '';
        const y = b[i] ?? '';
        const nx = Number(x);
        const ny = Number(y);
        const cmp = !Number.isNaN(nx) && !Number.isNaN(ny) && x !== '' && y !== '' ? nx - ny : x < y ? -1 : x > y ? 1 : 0;
        return sort.descending ? -cmp : cmp;
      });
    }
    return out;
  }

  function planSql(rel: Relation, change: Change): string {
    const q = (n: string) => (/^[a-z_][a-z0-9_]*$/.test(n) ? n : `"${n}"`);
    const val = (i: { type: string; value?: string }) => (i.type === 'null' ? 'null' : i.type === 'default' ? 'default' : /^-?\d+(\.\d+)?$/.test(i.value ?? '') ? i.value! : sqlLiteral(i.value ?? ''));
    const key = (k: { column: string; value: string }[]) => k.map((x) => `${q(x.column)} = ${/^\d+$/.test(x.value) ? x.value : sqlLiteral(x.value)}`).join(' and ');
    if (change.kind === 'delete') return `delete from ${rel.schema}.${q(rel.name)} where ${key(change.key)};`;
    if (change.kind === 'insert') {
      const given = change.values.filter((v) => v.value.type !== 'default');
      return `insert into ${rel.schema}.${q(rel.name)} (${given.map((v) => q(v.column)).join(', ')})\nvalues (${given.map((v) => val(v.value)).join(', ')});`;
    }
    const sets = change.edits.map((e) => `${q(e.column)} = ${val(e.value)}`).join(', ');
    const checks = change.edits.map((e) => (e.original === null ? `${q(e.column)} is null` : `${q(e.column)}::text is not distinct from ${sqlLiteral(e.original)}`)).join(' and ');
    return `update ${rel.schema}.${q(rel.name)} set ${sets}\nwhere ${key(change.key)} and ${checks};`;
  }

  const backend: Backend = {
    async connectionsList() {
      await wait(20);
      return connections.map((c) => structuredClone(c));
    },
    async connectionSave(input: ConnectionInput) {
      if (!input.name.trim()) fail('Give the connection a name.', { kind: 'invalid' });
      const existing = connections.find((c) => c.id === input.id);
      const saved: SavedConnection = {
        id: input.id ?? `conn-${++counter}-new`,
        name: input.name.trim(),
        environment: input.environment,
        config: input.config,
        hasPassword: input.clearPassword ? false : (input.password ? true : (existing?.hasPassword ?? false)),
        sortOrder: 0,
        createdAt: existing?.createdAt ?? Date.now(),
        lastUsedAt: existing?.lastUsedAt ?? null,
      };
      connections = existing ? connections.map((c) => (c.id === saved.id ? saved : c)) : [...connections, saved];
      return saved;
    },
    async connectionDelete(id) {
      connections = connections.filter((c) => c.id !== id);
    },
    async connectionTest(input) {
      await wait(120);
      if (input.config.host.includes('invalid')) fail('could not connect: unreachable.invalid:5432: failed to lookup address information', { kind: 'connect' });
      if (input.password === 'wrong') throw new BackendError(dbError('28P01', 'password authentication failed for user "app"'));
      return { serverVersion: '17.2', latencyMs: 38, encrypted: input.config.sslMode !== 'disable', readOnly: input.config.readOnly };
    },
    async connectionOpen(id) {
      await wait(150);
      const connection = connections.find((c) => c.id === id) ?? fail('That connection no longer exists.', { kind: 'invalid' });
      if (connection.config.host.includes('invalid')) fail('could not connect: unreachable.invalid:5432: failed to lookup address information', { kind: 'connect' });
      return { connection, serverVersion: '17.2', catalog: structuredClone(catalog) };
    },
    async connectionClose() {},
    async catalogGet() {
      return structuredClone(catalog);
    },
    async catalogRefresh() {
      return structuredClone(catalog);
    },

    async sessionOpen(connectionId) {
      await wait(sessionDelay);
      const sessionId = `session-${++counter}`;
      sessions.set(sessionId, { connectionId, cursor: null, cancelled: false, running: false, tx: 'idle', nextCursor: 0 });
      return { sessionId, info: { serverVersion: '17.2', serverVersionNum: 170002, timeZone: 'Asia/Phnom_Penh', readOnly: false } };
    },
    async sessionClose(sessionId) {
      sessions.delete(sessionId);
    },

    async queryRun(sessionId, sql, onEvent) {
      const s = session(sessionId);
      await wait(runStartDelay);
      s.running = true;
      s.cancelled = false;
      s.cursor = null;
      const started = performance.now();
      const statements = split(sql);
      let failed = false;
      for (let index = 0; index < statements.length && !failed; index++) {
        const { text, start } = statements[index]!;
        const lower = text.toLowerCase();
        const verb = (/^\(?\s*([a-z]+)/.exec(lower)?.[1] ?? '').toUpperCase();
        await wait(30);
        let m: RegExpExecArray | null;
        if (/^selec\b/.test(lower)) {
          onEvent({ event: 'statementStart', index, verb });
          onEvent({ event: 'error', index, error: { ...dbError('42601', 'syntax error at or near "selec"', 1), offset: start } });
          failed = true;
        } else if ((m = /generate_series\(\s*1\s*,\s*([\d_]+)\s*\)/.exec(lower))) {
          const n = Math.min(5_000_000, Number(m[1]!.replace(/_/g, '')));
          await stream(sessionId, index, [{ name: 'g', typeName: 'int8', typeOid: 20, tableOid: 0, columnId: 0 }], Array.from({ length: n }, (_, i) => [String(i + 1)]), 'SELECT', onEvent, started);
        } else if (/pg_sleep/.test(lower)) {
          onEvent({ event: 'statementStart', index, verb });
          for (let waited = 0; waited < 60_000 && !s.cancelled; waited += 25) await wait(25);
          onEvent({ event: 'error', index, error: dbError('57014', 'canceling statement due to user request') });
          failed = true;
        } else if (/from\s+customers/.test(lower)) {
          await stream(sessionId, index, [{ name: 'name', typeName: 'text', typeOid: 25, tableOid: 0, columnId: 0 }, { name: 'country', typeName: 'text', typeOid: 25, tableOid: 0, columnId: 0 }, { name: 'orders', typeName: 'int8', typeOid: 20, tableOid: 0, columnId: 0 }, { name: 'spent', typeName: 'numeric', typeOid: 1700, tableOid: 0, columnId: 0 }], TOP_CUSTOMERS, 'SELECT', onEvent, started);
        } else if (/from\s+orders/.test(lower)) {
          await stream(sessionId, index, columnsOf(relation('public', 'orders')), orders, 'SELECT', onEvent, started);
        } else if (/^(begin|start)/.test(lower)) {
          s.tx = 'inTransaction';
          onEvent({ event: 'statementStart', index, verb });
          onEvent({ event: 'statementDone', index, verb, commandRows: 0, rowsReturned: 0, hasMore: false, cursorId: null, truncated: false, firstPageMs: 1, elapsedMs: 1, txStatus: s.tx });
        } else if (/^(commit|rollback|end|abort)/.test(lower)) {
          s.tx = 'idle';
          onEvent({ event: 'statementStart', index, verb });
          onEvent({ event: 'statementDone', index, verb, commandRows: 0, rowsReturned: 0, hasMore: false, cursorId: null, truncated: false, firstPageMs: 1, elapsedMs: 1, txStatus: s.tx });
        } else if (/^select\b/.test(lower)) {
          await stream(sessionId, index, [{ name: '?column?', typeName: 'int4', typeOid: 23, tableOid: 0, columnId: 0 }], [['1']], 'SELECT', onEvent, started);
        } else {
          onEvent({ event: 'statementStart', index, verb });
          if (/raise notice/.test(lower)) onEvent({ event: 'notice', notice: { severity: 'NOTICE', code: '00000', message: 'hello from the server' } });
          onEvent({ event: 'statementDone', index, verb, commandRows: /^(insert|update|delete)/.test(lower) ? 1 : 0, rowsReturned: 0, hasMore: false, cursorId: null, truncated: false, firstPageMs: 2, elapsedMs: 2, txStatus: s.tx });
        }
      }
      s.running = false;
      onEvent({ event: 'scriptDone', statements: statements.length, failed, elapsedMs: Math.round(performance.now() - started), txStatus: s.tx });
      history.unshift({ id: ++counter, connectionId: s.connectionId, sql, ranAt: Date.now(), durationMs: Math.round(performance.now() - started), rows: 1, error: failed ? 'failed' : null });
    },

    async queryFetchMore(sessionId, cursorId, onEvent) {
      const s = session(sessionId);
      void cursorId;
      const cursor = s.cursor;
      if (!cursor) {
        onEvent({ event: 'error', index: 0, error: { kind: 'cursorClosed', message: 'the result cursor was closed', db: null, offset: null } });
        return;
      }
      await wait(25);
      const page = cursor.rows.slice(cursor.pos, cursor.pos + PAGE);
      cursor.pos += page.length;
      for (let i = 0; i < page.length; i += 250) onEvent({ event: 'rows', index: cursor.index, rows: page.slice(i, i + 250).map((r) => [...r]) });
      const hasMore = page.length === PAGE;
      if (!hasMore) s.cursor = null;
      onEvent({ event: 'pageDone', index: cursor.index, rowsReturned: page.length, hasMore, cursorId: hasMore ? ++s.nextCursor : null, elapsedMs: 25, txStatus: hasMore ? 'inTransaction' : s.tx });
    },

    async queryCancel(sessionId) {
      const s = sessions.get(sessionId);
      if (s?.running) s.cancelled = true;
    },

    async statementAt(sql, cursor): Promise<StatementSpan | null> {
      const parts = split(sql);
      const hit = parts.find((p) => cursor >= p.start && cursor <= p.end + 1) ?? [...parts].reverse().find((p) => p.end < cursor) ?? parts[0];
      return hit ? { start: hit.start, end: hit.end, text: hit.text, info: { verb: 'SELECT', cursorEligible: true, txControl: false, copyStdio: false } } : null;
    },

    async tableOpen(sessionId, schema, table, request, onEvent) {
      const rel = relation(schema, table);
      const s = session(sessionId);
      s.running = true;
      const started = performance.now();
      await wait(40);
      const base = table === 'orders' && schema === 'public' ? orders : synthetic(rel);
      await stream(sessionId, 0, columnsOf(rel), applyRequest(rel, base, request), 'SELECT', onEvent, started);
      s.running = false;
      onEvent({ event: 'scriptDone', statements: 1, failed: false, elapsedMs: 5, txStatus: s.tx });
    },

    async changesPreview(_connectionId, schema, table, changes): Promise<Plan> {
      const rel = relation(schema, table);
      if (!rel.editable) fail(`${schema}.${table} cannot be edited.`, { kind: 'invalid' });
      return { changes: changes.map((c) => ({ id: c.id, kind: c.kind, displaySql: planSql(rel, c) })), hash: JSON.stringify(changes).length.toString(16) };
    },

    async changesApply(sessionId, schema, table, changes): Promise<ApplyOutcome> {
      session(sessionId);
      const rel = relation(schema, table);
      await wait(120);
      if (table !== 'orders') fail('The demo backend only saves edits to orders.', { kind: 'invalid' });
      const snapshot = orders.map((r) => [...r]);
      const applied: { id: string; kind: Change['kind']; key: string[]; row: Row | null }[] = [];
      for (const change of changes) {
        if (change.kind === 'insert') {
          const row: Row = rel.columns.map((c) => {
            const v = change.values.find((x) => x.column === c.name)?.value;
            if (v?.type === 'text') return v.value;
            if (v?.type === 'null') return null;
            return c.name === 'id' ? String(nextId()) : c.name === 'status' ? 'pending' : c.name === 'placed_at' ? '2026-12-23 09:00:00+07' : null;
          });
          orders.unshift(row);
          applied.push({ id: change.id, kind: 'insert', key: [row[0]!], row });
          continue;
        }
        const id = change.key[0]!.value;
        const index = orders.findIndex((r) => r[0] === id);
        const current = index === -1 ? null : orders[index]!;
        const mismatch = change.kind === 'update' && current ? change.edits.find((e) => (current[rel.columns.findIndex((c) => c.name === e.column)] ?? null) !== e.original) : undefined;
        if (!current || mismatch) {
          orders.splice(0, orders.length, ...snapshot);
          return { status: 'conflict', changeId: change.id, kind: change.kind, matched: 0, current: current ? [...current] : null, message: current ? 'The row was changed by someone else after you loaded it, or a trigger skipped the update. Nothing was saved.' : 'The row no longer exists; someone else deleted it. Nothing was saved.' };
        }
        if (change.kind === 'delete') {
          orders.splice(index, 1);
          applied.push({ id: change.id, kind: 'delete', key: [id], row: null });
        } else {
          for (const e of change.edits) current[rel.columns.findIndex((c) => c.name === e.column)] = e.value.type === 'text' ? e.value.value : null;
          applied.push({ id: change.id, kind: 'update', key: [id], row: [...current] });
        }
      }
      return { status: 'saved', changes: applied };
    },

    async historyList(connectionId, search, limit) {
      return history.filter((h) => (!connectionId || h.connectionId === connectionId) && (!search || h.sql.toLowerCase().includes(search.toLowerCase()))).slice(0, limit);
    },
    async historyClear() {
      history.length = 0;
    },
    async savedQueriesList() {
      return structuredClone(queries);
    },
    async savedQuerySave(query) {
      const saved = { ...query, id: query.id || `sq-${++counter}`, updatedAt: Date.now() };
      queries = queries.some((q) => q.id === saved.id) ? queries.map((q) => (q.id === saved.id ? saved : q)) : [...queries, saved];
      return saved;
    },
    async savedQueryDelete(id) {
      queries = queries.filter((q) => q.id !== id);
    },

    async onSessionStatus(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    async onCatalogChanged() {
      return () => undefined;
    },

    async pickFile() {
      return '/Users/me/certs/ca.pem';
    },
    async copyText(text) {
      if (copyFails) throw new Error('clipboard permission denied');
      (window as unknown as { __lastCopied?: string }).__lastCopied = text;
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
      }
    },
  };

  (window as unknown as { __mock?: unknown }).__mock = {
    setSessionDelay(ms: number) {
      sessionDelay = ms;
    },
    setRunStartDelay(ms: number) {
      runStartDelay = ms;
    },
    setCopyFails(fails: boolean) {
      copyFails = fails;
    },
    setOrderCell(id: string, column: string, value: string | null) {
      const row = orders.find((r) => r[0] === id);
      const rel = catalog.relations.find((r) => r.name === 'orders')!;
      if (row) row[rel.columns.findIndex((c) => c.name === column)] = value;
    },
  };

  let idCounter = 90413;
  function nextId(): number {
    return idCounter++;
  }
  return backend;
}
